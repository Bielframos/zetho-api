import { NotFoundException } from '@nestjs/common';
import {
  immediateTransactions,
  SafetyTablesDB,
} from '../../../test/support/safety-tables-db';
import { ModerationService } from './moderation.service';
import { ReportTargetsService } from './report-targets.service';

describe('ModerationService', () => {
  const admin = { $id: 'p-admin', userId: 'u-admin', gamertag: 'moderadora', fingerprint: 'f-admin' };
  const bia = { $id: 'p-bia', userId: 'u-bia', gamertag: 'bia', fingerprint: 'f-bia', bio: 'bio ruim' };
  const reports = [
    { $id: 'rep-1', reporterProfileId: 'p-ana', targetType: 'comment', targetId: 'c1', reason: 'spam', note: null, excerpt: 'compre já', status: 'open', $createdAt: '2026-11-10T10:00:00.000Z' },
    { $id: 'rep-2', reporterProfileId: 'p-caio', targetType: 'comment', targetId: 'c1', reason: 'spam', note: 'repetido em vários jogos', excerpt: 'compre já', status: 'open', $createdAt: '2026-11-11T10:00:00.000Z' },
    { $id: 'rep-3', reporterProfileId: 'p-ana', targetType: 'review', targetId: 'r1', reason: 'hate', note: null, excerpt: 'texto', status: 'open', $createdAt: '2026-11-12T10:00:00.000Z' },
    { $id: 'rep-4', reporterProfileId: 'p-ana', targetType: 'profile', targetId: 'p-bia', reason: 'other', note: null, excerpt: 'bio', status: 'dismissed', decidedByUserId: 'u-admin', decidedAt: '2026-11-09T10:00:00.000Z', $createdAt: '2026-11-08T10:00:00.000Z' },
  ];

  const setup = () => {
    const db = new SafetyTablesDB()
      .seed('user_profiles', [admin, bia])
      .seed('content_reports', reports)
      .seed('app_logs', [])
      .seed('games', [{ $id: 'g1', slug: 'hades' }])
      .seed('game_comments', [
        { $id: 'c1', userProfile: 'p-bia', gameId: 'g1', content: '<p>compre já</p>', slug: 'compre-ja-c1' },
      ])
      .seed('ratings', [{ $id: 'r1', ownerFingerprint: 'f-bia', gameId: 'g1', rating: 1, content: '<p>texto</p>' }]);
    const appwrite = { tablesDB: db } as any;
    const social = {
      deleteComment: jest.fn(async () => {
        await db.deleteRow({ tableId: 'game_comments', rowId: 'c1' });
        return { success: true };
      }),
      deleteListAsModerator: jest.fn(),
    };
    const ratings = { deleteRatingAsModerator: jest.fn() };
    const profiles = { updateMe: jest.fn() };
    const entrySocial = { deleteEntryComment: jest.fn() };
    const service = new ModerationService(
      appwrite,
      immediateTransactions() as any,
      new ReportTargetsService(appwrite),
      social as any,
      ratings as any,
      profiles as any,
      entrySocial as any,
    );
    return { db, service, social, ratings, profiles };
  };

  it('agrupa a fila por item, conta motivos e não identifica quem denunciou', async () => {
    const { service } = setup();
    const queue = await service.queue('open');

    expect(queue.total).toBe(2);
    expect(queue.items[0]).toEqual(
      expect.objectContaining({
        targetType: 'comment',
        targetId: 'c1',
        status: 'open',
        reportCount: 2,
        reasons: [{ reason: 'spam', count: 2 }],
        notes: ['repetido em vários jogos'],
        content: expect.objectContaining({
          exists: true,
          url: '/forum/compre-ja-c1',
          author: expect.objectContaining({ gamertag: 'bia' }),
        }),
      }),
    );
    const payload = JSON.stringify(queue);
    expect(payload).not.toContain('p-ana');
    expect(payload).not.toContain('p-caio');
    expect(payload).not.toContain('reporterProfileId');
  });

  it('mostra decisões anteriores com quem decidiu', async () => {
    const { service } = setup();
    const closed = await service.queue('closed');
    expect(closed.items).toEqual([
      expect.objectContaining({
        targetType: 'profile',
        status: 'dismissed',
        decision: {
          status: 'dismissed',
          decidedAt: '2026-11-09T10:00:00.000Z',
          decidedBy: { gamertag: 'moderadora' },
        },
      }),
    ]);
  });

  it('remover usa a rotina de exclusão existente e registra autor e data', async () => {
    const { db, service, social } = setup();
    const result = await service.decide(admin.userId, {
      targetType: 'comment',
      targetId: 'c1',
      action: 'remove',
    });

    expect(social.deleteComment).toHaveBeenCalledWith(admin.userId, 'c1', true);
    expect(result).toEqual(
      expect.objectContaining({ status: 'removed', reports: 2 }),
    );
    for (const id of ['rep-1', 'rep-2'])
      expect(db.rows('content_reports').find((r) => r.$id === id)).toEqual(
        expect.objectContaining({
          status: 'removed',
          decidedByUserId: admin.userId,
          decidedAt: result.decidedAt,
        }),
      );
    expect(db.rows('app_logs')).toEqual([
      expect.objectContaining({
        type: 'moderation_decision',
        relatedUserId: admin.userId,
      }),
    ]);
    expect(JSON.parse(db.rows('app_logs')[0].metadata)).toEqual(
      expect.objectContaining({ targetId: 'c1', action: 'remove', reports: 2 }),
    );
  });

  it('descartar não apaga o conteúdo', async () => {
    const { db, service, ratings } = setup();
    await service.decide(admin.userId, {
      targetType: 'review',
      targetId: 'r1',
      action: 'dismiss',
    });
    expect(ratings.deleteRatingAsModerator).not.toHaveBeenCalled();
    expect(db.rows('content_reports').find((r) => r.$id === 'rep-3')?.status).toBe(
      'dismissed',
    );
  });

  it('repetir a remoção depois de o conteúdo sumir só fecha as denúncias', async () => {
    const { db, service, social } = setup();
    await db.deleteRow({ tableId: 'game_comments', rowId: 'c1' });
    await service.decide(admin.userId, {
      targetType: 'comment',
      targetId: 'c1',
      action: 'remove',
    });
    expect(social.deleteComment).not.toHaveBeenCalled();
    expect(
      db.rows('content_reports').filter((r) => r.status === 'removed'),
    ).toHaveLength(2);
  });

  it('não decide sobre item sem denúncia aberta', async () => {
    const { service } = setup();
    await expect(
      service.decide(admin.userId, {
        targetType: 'profile',
        targetId: 'p-bia',
        action: 'resolve',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('se a rotina de exclusão falhar, as denúncias continuam abertas', async () => {
    const { db, service, social } = setup();
    social.deleteComment.mockRejectedValueOnce(new Error('Appwrite fora'));
    await expect(
      service.decide(admin.userId, {
        targetType: 'comment',
        targetId: 'c1',
        action: 'remove',
      }),
    ).rejects.toThrow('Appwrite fora');
    expect(
      db.rows('content_reports').filter((r) => r.status === 'open'),
    ).toHaveLength(3);
  });
});

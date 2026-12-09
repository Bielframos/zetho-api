import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { FakeTablesDB } from '../../../test/support/fake-tables-db';
import { AchievementsService } from './achievements.service';

describe('AchievementsService vitrine', () => {
  const build = (founder: { number: number } | null = null) => {
    const db = new FakeTablesDB();
    db.seed('user_profiles', {
      $id: 'p1',
      userId: 'u1',
      fingerprint: 'fp1',
      showcaseBadges: ['sessions_3', 'reviews_5'],
    });
    db.seed('user_badges', {
      $id: 'b1',
      profileId: 'p1',
      badgeId: 'reviews_5',
      $createdAt: '2026-10-01T00:00:00.000Z',
    });
    db.seed('user_badges', {
      $id: 'b2',
      profileId: 'p1',
      badgeId: 'soulslike_3',
      $createdAt: '2026-10-02T00:00:00.000Z',
    });
    const service = new AchievementsService(
      { tablesDB: db } as any,
      {} as any,
      {} as any,
      {
        forUser: jest
          .fn()
          .mockResolvedValue(
            founder
              ? { ...founder, $createdAt: '2026-01-01T00:00:00.000Z' }
              : null,
          ),
      } as any,
    );
    return { db, service };
  };

  it('mostra só insígnias conquistadas, na ordem escolhida e com nome', async () => {
    const { service } = build();
    const showcase = await service.getShowcase('p1');

    // sessions_3 está salva na vitrine mas não foi conquistada.
    expect(showcase.badges).toEqual(['reviews_5']);
    expect(showcase.items).toEqual([
      expect.objectContaining({
        id: 'reviews_5',
        name: 'Crítico Ativo',
        unlockedAt: '2026-10-01T00:00:00.000Z',
      }),
    ]);
  });

  it('o dono escolhe até três, inclusive Fundador, e a ordem é mantida', async () => {
    const { db, service } = build({ number: 7 });
    const saved = await service.setShowcase('u1', 'p1', [
      'founder',
      'soulslike_3',
      'reviews_5',
    ]);

    expect(saved.items.map((item) => item.name)).toEqual([
      'Fundador #0007',
      'Desbravador de Soulslike',
      'Crítico Ativo',
    ]);
    expect(
      db.rows('user_profiles').find((p) => p.$id === 'p1')?.showcaseBadges,
    ).toEqual(['founder', 'soulslike_3', 'reviews_5']);
  });

  it('aceita quatro insígnias na vitrine, mantendo válido quem envia até três', async () => {
    const { db, service } = build({ number: 7 });
    db.seed('user_badges', {
      $id: 'b3',
      profileId: 'p1',
      badgeId: 'sessions_3',
      $createdAt: '2026-10-03T00:00:00.000Z',
    });

    const saved = await service.setShowcase('u1', 'p1', [
      'founder',
      'soulslike_3',
      'reviews_5',
      'sessions_3',
    ]);

    expect(saved.badges).toHaveLength(4);
    expect(
      db.rows('user_profiles').find((p) => p.$id === 'p1')?.showcaseBadges,
    ).toEqual(['founder', 'soulslike_3', 'reviews_5', 'sessions_3']);
  });

  it('recusa visitante, mais de quatro, repetidas e não conquistadas', async () => {
    const { db, service } = build({ number: 7 });

    await expect(
      service.setShowcase('u2', 'p1', ['reviews_5']),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.setShowcase('u1', 'p1', [
        'founder',
        'soulslike_3',
        'reviews_5',
        'sessions_3',
        'founder',
      ]),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.setShowcase('u1', 'p1', ['reviews_5', 'reviews_5']),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.setShowcase('u1', 'p1', ['sessions_3']),
    ).rejects.toThrow('Medalha não desbloqueada');
    await expect(
      service.setShowcase('u1', 'p1', ['toString']),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(
      db.rows('user_profiles').find((p) => p.$id === 'p1')?.showcaseBadges,
    ).toEqual(['sessions_3', 'reviews_5']);
  });

  it('permite esvaziar a vitrine', async () => {
    const { service } = build();
    await expect(service.setShowcase('u1', 'p1', [])).resolves.toMatchObject({
      badges: [],
      items: [],
    });
  });
});

import { MemoryTablesDB } from '../../../test/support/memory-tables-db';
import type { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import type { UserBlocksService } from '../safety/user-blocks.service';
import { NotificationPublisher } from './notification-publisher.service';
import { SocialNotificationsService } from './social-notifications.service';

describe('SocialNotificationsService', () => {
  let db: MemoryTablesDB;
  let blocks: { isBlockedBetween: jest.Mock };
  let service: SocialNotificationsService;

  const profiles = [
    { $id: 'ana', userId: 'u-ana', gamertag: 'ana', fingerprint: 'fp-ana' },
    { $id: 'bia', userId: 'u-bia', gamertag: 'bia', fingerprint: 'fp-bia' },
    { $id: 'caio', userId: 'u-caio', gamertag: 'caio', fingerprint: 'fp-caio' },
    { $id: 'duda', userId: 'u-duda', gamertag: 'duda', fingerprint: 'fp-duda' },
  ];

  beforeEach(() => {
    db = new MemoryTablesDB();
    db.seed('user_profiles', profiles);
    db.seed('games', [{ $id: 'g1', name: 'Hollow Knight', slug: 'hollow-knight' }]);
    db.seed('z_entries', [
      { $id: 'entry-1', ownerFingerprint: 'fp-ana', gameId: 'g1' },
    ]);
    db.seed('lists', [
      { $id: 'list-1', ownerFingerprint: 'fp-ana', title: 'Metroidvanias', slug: 'metroidvanias' },
      { $id: 'list-sys', ownerFingerprint: 'system:zetho', title: 'Editorial', slug: 'editorial' },
    ]);
    db.seed('ratings', [
      { $id: 'rating-1', ownerFingerprint: 'fp-ana', gameId: 'g1' },
    ]);
    db.seed('connections', []);
    db.seed('z_entry_likes', []);
    db.seed('list_likes', []);
    db.seed('rating_votes', []);
    db.seed('notifications', []);
    db.seed('notification_receipts', []);
    blocks = { isBlockedBetween: jest.fn().mockResolvedValue(false) };
    const appwrite = { tablesDB: db } as unknown as Appwrite;
    service = new SocialNotificationsService(
      appwrite,
      new NotificationPublisher(appwrite, { kick: jest.fn() } as any),
      blocks as unknown as UserBlocksService,
    );
  });

  const follow = (from: string, to: string) =>
    db.rows('connections').push({
      $id: `${from}-${to}`,
      requesterProfileId: from,
      targetProfileId: to,
    });
  const inbox = (profileId: string) =>
    db.rows('notifications').filter((n) => n.recipientProfileId === profileId);

  it('tells the followed person who started following, linking to the follower', async () => {
    follow('bia', 'ana');
    await expect(
      service.deliver({ type: 'new_follower', actorProfileId: 'bia', entityId: 'ana' }),
    ).resolves.toBe('created');

    expect(inbox('ana')).toEqual([
      expect.objectContaining({
        senderProfileId: 'bia',
        type: 'new_follower',
        title: 'bia começou a seguir você',
        targetUrl: '/player/bia',
        read: false,
      }),
    ]);
    expect(inbox('ana')[0].actorCount).toBeUndefined();
  });

  it('groups new followers into the unread notice instead of piling up', async () => {
    follow('bia', 'ana');
    follow('caio', 'ana');
    follow('duda', 'ana');
    await service.deliver({ type: 'new_follower', actorProfileId: 'bia', entityId: 'ana' });
    await service.deliver({ type: 'new_follower', actorProfileId: 'caio', entityId: 'ana' });
    await expect(
      service.deliver({ type: 'new_follower', actorProfileId: 'duda', entityId: 'ana' }),
    ).resolves.toBe('grouped');

    expect(inbox('ana')).toHaveLength(1);
    expect(inbox('ana')[0]).toEqual(
      expect.objectContaining({
        senderProfileId: 'duda',
        actorCount: 3,
        title: 'duda e mais 2 pessoas começaram a seguir você',
        targetUrl: '/player/ana/conexoes',
      }),
    );
  });

  it('starts a new notice once the grouped one was read', async () => {
    follow('bia', 'ana');
    follow('caio', 'ana');
    await service.deliver({ type: 'new_follower', actorProfileId: 'bia', entityId: 'ana' });
    db.rows('notifications')[0].read = true;
    await service.deliver({ type: 'new_follower', actorProfileId: 'caio', entityId: 'ana' });

    expect(inbox('ana').map((n) => [n.senderProfileId, n.read])).toEqual([
      ['bia', true],
      ['caio', false],
    ]);
    expect(inbox('ana')[1].title).toBe('caio começou a seguir você');
  });

  it('never notifies the person about their own action', async () => {
    db.rows('z_entry_likes').push({ $id: 'l', entryId: 'entry-1', profileId: 'ana' });
    await expect(
      service.deliver({ type: 'entry_like', actorProfileId: 'ana', entityId: 'entry-1' }),
    ).resolves.toBe('self');
    expect(db.rows('notifications')).toEqual([]);
  });

  it('skips actions that were undone before delivery', async () => {
    await expect(
      service.deliver({ type: 'entry_like', actorProfileId: 'bia', entityId: 'entry-1' }),
    ).resolves.toBe('inactive');
    await expect(
      service.deliver({ type: 'new_follower', actorProfileId: 'bia', entityId: 'ana' }),
    ).resolves.toBe('inactive');
    expect(db.rows('notifications')).toEqual([]);
  });

  it('does not notify between blocked profiles', async () => {
    follow('bia', 'ana');
    blocks.isBlockedBetween.mockResolvedValue(true);
    await expect(
      service.deliver({ type: 'new_follower', actorProfileId: 'bia', entityId: 'ana' }),
    ).resolves.toBe('blocked');
    expect(blocks.isBlockedBetween).toHaveBeenCalledWith('bia', 'ana');
    expect(db.rows('notifications')).toEqual([]);
  });

  it('notifies each person at most once per reason, even after unlike, like and retries', async () => {
    db.rows('z_entry_likes').push({ $id: 'l', entryId: 'entry-1', profileId: 'bia' });
    const event = { type: 'entry_like' as const, actorProfileId: 'bia', entityId: 'entry-1' };
    await service.deliver(event);
    await expect(service.deliver(event)).resolves.toBe('duplicate');

    // A pessoa apagou o aviso e a curtida foi refeita: continua sem repetir.
    db.seed('notifications', []);
    await expect(service.deliver(event)).resolves.toBe('duplicate');
    expect(db.rows('notifications')).toEqual([]);
  });

  it('recovers from a failure after the notice was written without duplicating it', async () => {
    db.rows('z_entry_likes').push({ $id: 'l', entryId: 'entry-1', profileId: 'bia' });
    const createRow = db.createRow.bind(db);
    jest.spyOn(db, 'createRow').mockImplementation(async (params: any) => {
      if (params.tableId === 'notification_receipts')
        throw new Error('timeout');
      return createRow(params);
    });
    const event = { type: 'entry_like' as const, actorProfileId: 'bia', entityId: 'entry-1' };
    await expect(service.deliver(event)).rejects.toThrow('timeout');
    (db.createRow as jest.Mock).mockRestore();

    await expect(service.deliver(event)).resolves.toBe('created');
    expect(inbox('ana')).toHaveLength(1);
    expect(db.rows('notification_receipts')).toHaveLength(1);
  });

  it('links an entry like to the game and names it', async () => {
    db.rows('z_entry_likes').push({ $id: 'l', entryId: 'entry-1', profileId: 'bia' });
    await service.deliver({ type: 'entry_like', actorProfileId: 'bia', entityId: 'entry-1' });
    expect(inbox('ana')[0]).toEqual(
      expect.objectContaining({
        title: 'bia curtiu seu registro',
        body: 'Hollow Knight',
        targetUrl: '/jogo/hollow-knight',
        entityId: 'entry-1',
      }),
    );
  });

  it('links a list like to the owner list and ignores system lists', async () => {
    db.rows('list_likes').push(
      { $id: 'l1', listId: 'list-1', profileId: 'bia' },
      { $id: 'l2', listId: 'list-sys', profileId: 'bia' },
    );
    await service.deliver({ type: 'list_like', actorProfileId: 'bia', entityId: 'list-1' });
    await expect(
      service.deliver({ type: 'list_like', actorProfileId: 'bia', entityId: 'list-sys' }),
    ).resolves.toBe('unresolved');
    expect(db.rows('notifications')).toEqual([
      expect.objectContaining({
        recipientProfileId: 'ana',
        title: 'bia curtiu sua lista',
        body: 'Metroidvanias',
        targetUrl: '/player/ana/listas/metroidvanias',
      }),
    ]);
  });

  it('only counts a review vote that is still in favour', async () => {
    db.rows('rating_votes').push({ $id: 'v1', rating: 'rating-1', userId: 'u-bia', type: 'up' });
    db.rows('rating_votes').push({ $id: 'v2', rating: 'rating-1', userId: 'u-caio', type: 'down' });
    await service.deliver({ type: 'review_vote', actorProfileId: 'bia', entityId: 'rating-1' });
    await expect(
      service.deliver({ type: 'review_vote', actorProfileId: 'caio', entityId: 'rating-1' }),
    ).resolves.toBe('inactive');
    expect(inbox('ana')).toEqual([
      expect.objectContaining({
        title: 'bia votou a favor da sua review',
        body: 'Review de Hollow Knight',
        targetUrl: '/player/ana/reviews',
      }),
    ]);
  });

  it('ignores malformed events', async () => {
    await expect(
      service.deliver({ type: 'unknown', actorProfileId: 'bia', entityId: 'x' } as any),
    ).resolves.toBe('unresolved');
    await expect(
      service.deliver({ type: 'entry_like', actorProfileId: 'ghost', entityId: 'entry-1' }),
    ).resolves.toBe('unresolved');
  });
});

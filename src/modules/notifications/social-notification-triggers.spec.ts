import { MemoryTablesDB } from '../../../test/support/memory-tables-db';
import { DashboardEntrySocialService } from 'src/system/dashboard/dashboard-entry-social.service';
import { DashboardListsService } from 'src/system/dashboard/dashboard-lists.service';
import { DashboardProfilesService } from 'src/system/dashboard/dashboard-profiles.service';
import { RatingsService } from '../ratings/ratings.service';
import { SocialService } from '../social/social.service';
import { SOCIAL_NOTIFICATION_EVENT } from './social-notifications';

/**
 * Os produtores só enfileiram o aviso no outbox (entrega persistida) e só
 * para ações positivas; quem decide destinatário, bloqueio e repetição é a
 * entrega (social-notifications.service.spec.ts).
 */
describe('social notification triggers', () => {
  let db: MemoryTablesDB;
  let outbox: {
    enqueue: jest.Mock;
    enqueueImmediate: jest.Mock;
    processOutbox: jest.Mock;
  };

  const socialEvents = (mock: jest.Mock, argIndex = 0) =>
    mock.mock.calls
      .map((call) => call[argIndex])
      .filter((event) => event?.type === SOCIAL_NOTIFICATION_EVENT)
      .map((event) => event.payload);

  beforeEach(() => {
    db = new MemoryTablesDB();
    db.seed('user_profiles', [
      { $id: 'ana', userId: 'u-ana', gamertag: 'ana', fingerprint: 'fp-ana' },
      { $id: 'bia', userId: 'u-bia', gamertag: 'bia', fingerprint: 'fp-bia' },
    ]);
    outbox = {
      enqueue: jest.fn().mockResolvedValue(undefined),
      enqueueImmediate: jest.fn().mockResolvedValue(undefined),
      processOutbox: jest.fn().mockResolvedValue(undefined),
    };
  });

  it('queues "started following you" in the same transaction as the follow', async () => {
    db.seed('connections', []);
    const service = new SocialService(
      { tablesDB: db } as any,
      { runInTransaction: async (work: any) => work({ txId: 'tx-1' }) } as any,
      outbox as any,
      { invalidate: jest.fn() } as any,
      { assertCanInteract: jest.fn().mockResolvedValue(undefined) } as any,
    );

    await service.follow('u-bia', 'ana');
    expect(outbox.enqueue).toHaveBeenCalledWith('tx-1', {
      type: SOCIAL_NOTIFICATION_EVENT,
      payload: { type: 'new_follower', actorProfileId: 'bia', entityId: 'ana' },
    });

    // Seguir de novo quem já segue não gera outro evento.
    outbox.enqueue.mockClear();
    await service.follow('u-bia', 'ana');
    expect(socialEvents(outbox.enqueue, 1)).toEqual([]);
  });

  it('queues an entry like only when the like is added', async () => {
    db.seed('z_entries', [
      { $id: 'entry-1', status: 'completed', ownerFingerprint: 'fp-ana' },
    ]);
    db.seed('z_entry_likes', []);
    // Contadores atômicos do Appwrite: o teste só precisa do valor devolvido.
    Object.assign(db, {
      decrementRowColumn: async ({ tableId, rowId }: any) =>
        db.updateRow({ tableId, rowId, data: { likeCount: 0 } }),
    });
    const service = new DashboardEntrySocialService(
      { tablesDB: db } as any,
      outbox as any,
      new DashboardProfilesService({ tablesDB: db } as any),
      {} as any,
    );

    await service.toggleEntryLike('u-bia', 'entry-1');
    await service.toggleEntryLike('u-bia', 'entry-1');
    expect(socialEvents(outbox.enqueueImmediate)).toEqual([
      { type: 'entry_like', actorProfileId: 'bia', entityId: 'entry-1' },
    ]);
  });

  it('keeps the like when queueing the notice fails', async () => {
    db.seed('z_entries', [
      { $id: 'entry-1', status: 'completed', ownerFingerprint: 'fp-ana' },
    ]);
    db.seed('z_entry_likes', []);
    outbox.enqueueImmediate.mockImplementation(async (event: any) => {
      if (event.type === SOCIAL_NOTIFICATION_EVENT) throw new Error('down');
    });
    const service = new DashboardEntrySocialService(
      { tablesDB: db } as any,
      outbox as any,
      new DashboardProfilesService({ tablesDB: db } as any),
      {} as any,
    );

    await expect(service.toggleEntryLike('u-bia', 'entry-1')).resolves.toEqual(
      expect.objectContaining({ likedByMe: true }),
    );
    expect(db.rows('z_entry_likes')).toHaveLength(1);
  });

  it('queues a list like but not a list save', async () => {
    db.seed('lists', [
      {
        $id: 'list-1',
        ownerFingerprint: 'fp-ana',
        isPublic: true,
        status: 'published',
        likeCount: 0,
        saveCount: 0,
      },
    ]);
    db.seed('list_likes', []);
    db.seed('saved_lists', []);
    const service = new DashboardListsService(
      { tablesDB: db } as any,
      outbox as any,
      new DashboardProfilesService({ tablesDB: db } as any),
    );

    await service.toggleListSave('u-bia', 'list-1');
    await service.toggleListLike('u-bia', 'list-1');
    await service.toggleListLike('u-bia', 'list-1');
    expect(socialEvents(outbox.enqueueImmediate)).toEqual([
      { type: 'list_like', actorProfileId: 'bia', entityId: 'list-1' },
    ]);
  });

  it('queues a review vote only when it becomes a vote in favour', async () => {
    db.seed('ratings', [
      { $id: 'rating-1', ownerFingerprint: 'fp-ana', voteCount: 0 },
    ]);
    db.seed('rating_votes', []);
    const service = new RatingsService(
      { tablesDB: db } as any,
      {} as any,
      outbox as any,
      {} as any,
    );

    await service.voteRating('u-bia', 'rating-1', 'down');
    await service.voteRating('u-bia', 'rating-1', 'up'); // troca para a favor
    await service.voteRating('u-bia', 'rating-1', 'up'); // retira o voto
    expect(socialEvents(outbox.enqueueImmediate)).toEqual([
      { type: 'review_vote', actorProfileId: 'bia', entityId: 'rating-1' },
    ]);
  });
});

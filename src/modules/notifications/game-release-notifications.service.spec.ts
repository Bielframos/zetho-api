import { MODULE_METADATA } from '@nestjs/common/constants';
import { SCHEDULE_CRON_OPTIONS } from '@nestjs/schedule/dist/schedule.constants';
import {
  MemoryTablesDB,
  serializedTransactions,
} from '../../../test/support/memory-tables-db';
import type { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import {
  GAME_RELEASE_CRON,
  GAME_RELEASE_EVENT,
  GameReleaseNotificationsService,
} from './game-release-notifications.service';
import { NotificationPublisher } from './notification-publisher.service';
import { NotificationsModule } from './notifications.module';

const DAY = 24 * 60 * 60 * 1000;

describe('GameReleaseNotificationsService', () => {
  let db: MemoryTablesDB;
  let enqueued: Array<{ type: string; payload: any }>;
  let service: GameReleaseNotificationsService;
  let messaging: { createEmail: jest.Mock };
  const now = new Date('2026-12-03T13:00:00.000Z');

  beforeEach(() => {
    db = new MemoryTablesDB();
    enqueued = [];
    messaging = { createEmail: jest.fn() };
    db.seed('games', [
      { $id: 'released', name: 'Hollow Knight: Silksong', slug: 'silksong', releaseDate: new Date(now.getTime() - 6 * 60 * 60 * 1000).toISOString() },
      { $id: 'old', name: 'Old Game', slug: 'old', releaseDate: new Date(now.getTime() - 30 * DAY).toISOString() },
      { $id: 'future', name: 'Future Game', slug: 'future', releaseDate: new Date(now.getTime() + 10 * DAY).toISOString() },
      { $id: 'undated', name: 'Sem data', slug: 'sem-data', releaseDate: null },
    ]);
    db.seed('user_profiles', [
      { $id: 'ana', fingerprint: 'fp-ana', gamertag: 'ana' },
      { $id: 'bia', fingerprint: 'fp-bia', gamertag: 'bia' },
      { $id: 'caio', fingerprint: 'fp-caio', gamertag: 'caio' },
      { $id: 'gone', fingerprint: 'fp-gone', gamertag: 'gone', deletedAt: '2026-11-01T00:00:00.000Z' },
    ]);
    db.seed('z_entries_read', [
      { $id: 'e1', gameId: 'released', ownerFingerprint: 'fp-ana', status: 'wishlist', hyped: false },
      { $id: 'e2', gameId: 'released', ownerFingerprint: 'fp-bia', status: null, hyped: true },
      { $id: 'e3', gameId: 'released', ownerFingerprint: 'fp-caio', status: 'completed', hyped: false },
      { $id: 'e4', gameId: 'released', ownerFingerprint: 'fp-gone', status: 'wishlist', hyped: false },
      { $id: 'e5', gameId: 'future', ownerFingerprint: 'fp-ana', status: 'wishlist', hyped: true },
    ]);
    db.seed('notifications', []);
    db.seed('notification_receipts', []);
    const appwrite = { tablesDB: db, messaging } as unknown as Appwrite;
    const outbox = {
      enqueue: jest.fn(async (_tx: string, event: any) => {
        enqueued.push(event);
      }),
      enqueueImmediate: jest.fn(async (event: any) => {
        enqueued.push(event);
      }),
      processOutbox: jest.fn().mockResolvedValue(undefined),
    };
    service = new GameReleaseNotificationsService(
      appwrite,
      serializedTransactions(db) as any,
      outbox as any,
      new NotificationPublisher(appwrite, { kick: jest.fn() } as any),
    );
  });

  const releaseNotices = () =>
    db.rows('notifications').filter((n) => n.type === 'game_release');

  it('queues only games released in the recent window, once per game', async () => {
    await expect(service.queueReleasedGames(now)).resolves.toBe(1);
    expect(enqueued).toEqual([
      { type: GAME_RELEASE_EVENT, payload: { gameId: 'released' } },
    ]);

    // Rodar de novo (outro dia, outra instância) não repete o jogo.
    await expect(
      service.queueReleasedGames(new Date(now.getTime() + DAY)),
    ).resolves.toBe(0);
    expect(enqueued).toHaveLength(1);
  });

  it('tells who wished or hyped the game, linking to it, and nobody else', async () => {
    await expect(
      service.deliverRelease({ gameId: 'released' }, now),
    ).resolves.toBe(2);

    expect(
      releaseNotices().map((n) => [n.recipientProfileId, n.senderProfileId, n.title, n.body, n.targetUrl]),
    ).toEqual([
      ['ana', 'ana', 'Hollow Knight: Silksong foi lançado', 'Estava na sua lista de desejos. Já dá para jogar!', '/jogo/silksong'],
      ['bia', 'bia', 'Hollow Knight: Silksong foi lançado', 'Você deu hype neste jogo. Já dá para jogar!', '/jogo/silksong'],
    ]);
  });

  it('gives each person at most one notice per game, even after retries or deleting it', async () => {
    await service.deliverRelease({ gameId: 'released' }, now);
    await service.deliverRelease({ gameId: 'released' }, now);
    expect(releaseNotices()).toHaveLength(2);

    db.seed('notifications', []);
    await expect(
      service.deliverRelease({ gameId: 'released' }, now),
    ).resolves.toBe(0);
    expect(releaseNotices()).toHaveLength(0);
  });

  it('does nothing for a game postponed after it was queued', async () => {
    await expect(service.deliverRelease({ gameId: 'future' }, now)).resolves.toBe(0);
    await expect(service.deliverRelease({ gameId: 'missing' }, now)).resolves.toBe(0);
    expect(releaseNotices()).toEqual([]);
  });

  it('walks large audiences in batches through the outbox', async () => {
    const many = Array.from({ length: GameReleaseNotificationsService.ENTRIES_PER_BATCH + 5 }, (_, i) => ({
      $id: `p${String(i).padStart(3, '0')}`,
      fingerprint: `fp-${i}`,
      gamertag: `p${i}`,
    }));
    db.seed('user_profiles', many);
    db.seed(
      'z_entries_read',
      many.map((profile, i) => ({
        $id: `entry-${String(i).padStart(3, '0')}`,
        gameId: 'released',
        ownerFingerprint: profile.fingerprint,
        status: 'wishlist',
      })),
    );

    await service.deliverRelease({ gameId: 'released' }, now);
    expect(releaseNotices()).toHaveLength(GameReleaseNotificationsService.ENTRIES_PER_BATCH);
    const next = enqueued.at(-1)!;
    expect(next).toEqual({
      type: GAME_RELEASE_EVENT,
      payload: { gameId: 'released', cursor: 'entry-099' },
    });

    await service.deliverRelease(next.payload, now);
    expect(releaseNotices()).toHaveLength(many.length);
    expect(enqueued).toHaveLength(1);
  });

  it('never sends real email or push while delivering', async () => {
    await service.deliverRelease({ gameId: 'released' }, now);
    expect(messaging.createEmail).not.toHaveBeenCalled();
  });

  it('runs daily and is registered once in the notifications module', () => {
    expect(
      Reflect.getMetadata(
        SCHEDULE_CRON_OPTIONS,
        GameReleaseNotificationsService.prototype.scanReleases,
      ),
    ).toMatchObject({ cronTime: GAME_RELEASE_CRON, timeZone: 'America/Sao_Paulo' });

    const providers = (
      Reflect.getMetadata(MODULE_METADATA.PROVIDERS, NotificationsModule) as Array<
        (new (...args: never[]) => unknown) | { useClass?: new () => unknown }
      >
    )
      .map((provider) =>
        typeof provider === 'function' ? provider : provider.useClass,
      )
      .filter((provider): provider is new () => unknown => !!provider);
    const cronMethods = providers.flatMap((provider) =>
      Object.getOwnPropertyNames(provider.prototype).filter((name) => {
        // Descritor, não acesso: getters do protótipo não podem ser avaliados.
        const method = Object.getOwnPropertyDescriptor(
          provider.prototype,
          name,
        )?.value;
        return (
          typeof method === 'function' &&
          Reflect.getMetadata(SCHEDULE_CRON_OPTIONS, method) !== undefined
        );
      }),
    );
    // Uma rotina de cada: lançamentos (diária) e envio de push (por minuto).
    expect(cronMethods.sort()).toEqual(['dispatchPending', 'scanReleases']);
  });
});

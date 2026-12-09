import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  ProfileStatsService,
  STATS_ENTRY_LIMIT,
  STATS_RATING_LIMIT,
} from './profile-stats.service';

type Rows = Record<string, any[]>;

function memoryCache() {
  const store = new Map<string, unknown>();
  return {
    store,
    get: jest.fn(async (key: string) => store.get(key)),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
  };
}

function fixture(tables: Rows) {
  const listRows = jest.fn(async ({ tableId, queries }) => {
    const parsed = queries.map((raw: string) => JSON.parse(raw));
    let rows = [...(tables[tableId] ?? [])];
    for (const query of parsed) {
      if (query.method === 'equal')
        rows = rows.filter((row) => query.values.includes(row[query.attribute]));
    }
    const desc = parsed.find((q: any) => q.method === 'orderDesc');
    rows.sort((a, b) =>
      desc
        ? String(b[desc.attribute]).localeCompare(String(a[desc.attribute])) ||
          a.$id.localeCompare(b.$id)
        : a.$id.localeCompare(b.$id),
    );
    const total = rows.length;
    const cursor = parsed.find((q: any) => q.method === 'cursorAfter');
    if (cursor)
      rows = rows.slice(rows.findIndex((r) => r.$id === cursor.values[0]) + 1);
    const limit = parsed.find((q: any) => q.method === 'limit')?.values[0];
    return { rows: rows.slice(0, limit ?? 25), total };
  });
  const cache = memoryCache();
  const service = new ProfileStatsService(
    { tablesDB: { listRows } } as never,
    cache as never,
  );
  return { service, listRows, cache };
}

const profile = {
  $id: 'profile-ana',
  gamertag: 'Ana',
  fingerprint: 'fp-ana',
  status: 'active',
};
const game = (id: string, genres: string[] = []) => ({
  $id: id,
  name: `Jogo ${id}`,
  slug: id,
  coverUrl: null,
  genres,
});
const entry = (id: string, data: Record<string, unknown> = {}) => ({
  $id: `entry-${id}`,
  $updatedAt: '2026-06-01T00:00:00.000Z',
  ownerFingerprint: 'fp-ana',
  gameId: id,
  status: 'completed',
  ...data,
});

describe('ProfileStatsService', () => {
  it('aggregates public library rows, resolving genres by id or slug and platforms by catalog', async () => {
    const { service } = fixture({
      user_profiles: [profile],
      z_entries_read: [
        entry('a', {
          finishedAt: '2026-03-10T00:00:00.000+00:00',
          playtimeMinutes: 120,
          playedPlatformId: 'ps5',
        }),
        entry('b', { status: 'playing', playedPlatform: 'PC/Steam' }),
        entry('gone'),
        entry('other', { ownerFingerprint: 'fp-bob' }),
        // Lista de desejos não faz parte das estatísticas de jogo.
        entry('wish', { status: 'wishlist' }),
      ],
      games: [game('a', ['g1']), game('b', ['rpg']), game('other'), game('wish')],
      genres: [
        { $id: 'g1', slug: 'rpg', name: 'Role-playing (RPG)', namePt: 'RPG' },
      ],
      game_platforms: [{ $id: 'ps5', name: 'PlayStation 5' }],
      ratings: [
        { $id: 'r1', ownerFingerprint: 'fp-ana', gameId: 'a', rating: 4.5, $updatedAt: '2026-01-02' },
        { $id: 'r0', ownerFingerprint: 'fp-ana', gameId: 'a', rating: 1, $updatedAt: '2026-01-01' },
        { $id: 'r2', ownerFingerprint: 'fp-ana', gameId: 'x', rating: 9, $updatedAt: '2026-01-01' },
      ],
    });

    const stats = await service.stats('fp-ana');

    expect(stats.profile).toEqual({ id: 'profile-ana', gamertag: 'Ana' });
    // "gone" saiu do catálogo e não entra nos números.
    expect(stats.totals).toMatchObject({
      games: 2,
      completed: 1,
      playing: 1,
      playtimeMinutes: 120,
    });
    expect(stats.completedByYear).toEqual([{ year: 2026, count: 1 }]);
    expect(stats.topGenres).toEqual([
      { id: 'g1', slug: 'rpg', name: 'RPG', count: 2 },
    ]);
    expect(stats.topPlatforms.map((p) => p.name).sort()).toEqual([
      'PC/Steam',
      'PlayStation 5',
    ]);
    // Só a nota mais recente por jogo; nota fora da escala é descartada.
    expect(stats.ratings).toMatchObject({ count: 1, average: 4.5 });
    expect(stats.coverage).toEqual({
      entriesRead: 3,
      ratingsRead: 3,
      entryLimit: STATS_ENTRY_LIMIT,
      ratingLimit: STATS_RATING_LIMIT,
      partial: false,
    });
  });

  it('never reads more than the row cap and flags the result as partial', async () => {
    const many = Array.from({ length: STATS_ENTRY_LIMIT + 150 }, (_, i) =>
      entry(`g${String(i).padStart(5, '0')}`, {
        $updatedAt: `2026-01-01T00:00:00.${String(i).padStart(3, '0')}Z`,
      }),
    );
    const { service, listRows } = fixture({
      user_profiles: [profile],
      z_entries_read: many,
      games: many.map((e) => game(e.gameId)),
      ratings: [],
      genres: [],
      game_platforms: [],
    });

    const stats = await service.stats('fp-ana');

    const entryCalls = listRows.mock.calls.filter(
      ([args]) => args.tableId === 'z_entries_read',
    );
    expect(entryCalls).toHaveLength(STATS_ENTRY_LIMIT / 100);
    for (const [args] of entryCalls) {
      const limit = args.queries
        .map((q: string) => JSON.parse(q))
        .find((q: any) => q.method === 'limit');
      expect(limit.values[0]).toBeLessThanOrEqual(100);
    }
    expect(stats.coverage.entriesRead).toBe(STATS_ENTRY_LIMIT);
    expect(stats.coverage.partial).toBe(true);
    expect(stats.totals.games).toBe(STATS_ENTRY_LIMIT);
  });

  it('serves repeated requests from the shared cache', async () => {
    const { service, listRows, cache } = fixture({
      user_profiles: [profile],
      z_entries_read: [entry('a')],
      games: [game('a')],
      ratings: [],
      genres: [],
      game_platforms: [],
    });

    const first = await service.stats('fp-ana');
    const calls = listRows.mock.calls.length;
    const second = await service.stats('fp-ana');

    expect(second).toEqual(first);
    expect(listRows.mock.calls.length).toBe(calls);
    expect(cache.set).toHaveBeenCalledWith(
      'profile:stats:v1:fp-ana',
      first,
      expect.any(Number),
    );
  });

  it('computes concurrent requests for the same profile only once', async () => {
    const { service, listRows } = fixture({
      user_profiles: [profile],
      z_entries_read: [entry('a')],
      games: [game('a')],
      ratings: [],
      genres: [],
      game_platforms: [],
    });

    const [a, b] = await Promise.all([
      service.stats('fp-ana'),
      service.stats('fp-ana'),
    ]);

    expect(a).toEqual(b);
    expect(
      listRows.mock.calls.filter(([args]) => args.tableId === 'user_profiles'),
    ).toHaveLength(1);
  });

  it('rejects missing, deleted and malformed profiles before reading the library', async () => {
    const { service, listRows } = fixture({
      user_profiles: [
        { ...profile, fingerprint: 'fp-gone', status: 'pending_deletion' },
      ],
      z_entries_read: [entry('a')],
    });

    await expect(service.stats('fp-nobody')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.stats('fp-gone')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.stats('bad fingerprint!')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(
      listRows.mock.calls.some(([args]) => args.tableId === 'z_entries_read'),
    ).toBe(false);
  });

  it('degrades to unnamed genres when the genre catalog cannot be read', async () => {
    const { service, listRows } = fixture({
      user_profiles: [profile],
      z_entries_read: [entry('a')],
      games: [game('a', ['g1'])],
      ratings: [],
      game_platforms: [],
    });
    const original = listRows.getMockImplementation()!;
    listRows.mockImplementation(async (args: any) => {
      if (args.tableId === 'genres') throw new Error('offline');
      return original(args);
    });

    const stats = await service.stats('fp-ana');
    expect(stats.totals.completed).toBe(1);
    expect(stats.topGenres).toEqual([]);
  });
});

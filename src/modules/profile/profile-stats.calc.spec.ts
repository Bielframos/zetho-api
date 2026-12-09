import {
  buildProfileStats,
  completionDay,
  LibrarySnapshot,
  normalizeEntryDays,
  StatsEntry,
  StatsGame,
} from './profile-stats.calc';

const rpg = { id: 'g-rpg', slug: 'rpg', name: 'RPG' };
const action = { id: 'g-action', slug: 'acao', name: 'Ação' };
const puzzle = { id: 'g-puzzle', slug: 'puzzle', name: 'Puzzle' };

function entry(gameId: string, data: Partial<StatsEntry> = {}): StatsEntry {
  return {
    gameId,
    status: 'completed',
    startedOn: null,
    finishedOn: null,
    statusChangedOn: null,
    playtimeMinutes: null,
    replays: 0,
    platform: null,
    completionType: null,
    ...data,
  };
}

function snapshot(
  entries: StatsEntry[],
  ratings: Record<string, number> = {},
  genres: Record<string, StatsGame['genres']> = {},
): LibrarySnapshot {
  const games = new Map<string, StatsGame>();
  for (const e of entries)
    games.set(e.gameId, {
      id: e.gameId,
      name: `Jogo ${e.gameId}`,
      slug: e.gameId,
      coverUrl: null,
      genres: genres[e.gameId] ?? [],
    });
  return {
    profile: { id: 'p', gamertag: 'Ana' },
    entries,
    ratings: new Map(Object.entries(ratings)),
    games,
    coverage: {
      entriesRead: entries.length,
      ratingsRead: Object.keys(ratings).length,
      entryLimit: 2000,
      ratingLimit: 2000,
      partial: false,
    },
  };
}

describe('normalizeEntryDays', () => {
  it('reads diary dates as calendar days and status dates in São Paulo time', () => {
    expect(
      normalizeEntryDays({
        startedAt: '2026-03-01T00:00:00.000+00:00',
        finishedAt: '2026-03-10T00:00:00.000+00:00',
        // 01:30 UTC on Jan 1st is still Dec 31st in São Paulo.
        statusChangedAt: '2026-01-01T01:30:00.000Z',
      }),
    ).toEqual({
      startedOn: '2026-03-01',
      finishedOn: '2026-03-10',
      statusChangedOn: '2025-12-31',
    });
    expect(normalizeEntryDays({ finishedAt: 'garbage' })).toEqual({
      startedOn: null,
      finishedOn: null,
      statusChangedOn: null,
    });
  });

  it('falls back to the status date only for completed entries and never invents a date', () => {
    expect(
      completionDay(entry('a', { statusChangedOn: '2024-05-01' })),
    ).toBe('2024-05-01');
    expect(
      completionDay(
        entry('a', { finishedOn: '2023-02-02', statusChangedOn: '2024-05-01' }),
      ),
    ).toBe('2023-02-02');
    expect(completionDay(entry('a'))).toBeNull();
    expect(
      completionDay(
        entry('a', { status: 'dropped', finishedOn: '2023-02-02' }),
      ),
    ).toBeNull();
  });
});

describe('buildProfileStats', () => {
  it('aggregates totals, hours, years, genres, platforms, ratings and completion types', () => {
    const ps5 = { key: 'ps5', name: 'PlayStation 5' };
    const pc = { key: 'legacy:PC/Steam', name: 'PC/Steam' };
    const stats = buildProfileStats(
      snapshot(
        [
          entry('a', {
            finishedOn: '2026-02-01',
            playtimeMinutes: 600,
            platform: ps5,
            completionType: 'Campanha Principal',
            replays: 2,
          }),
          entry('b', {
            statusChangedOn: '2025-07-01',
            playtimeMinutes: 90,
            platform: ps5,
            completionType: 'Campanha Principal',
          }),
          entry('c'),
          entry('d', { status: 'playing', platform: pc, playtimeMinutes: 0 }),
          entry('e', { status: 'backlog', platform: pc }),
          entry('f', { status: 'dropped' }),
        ],
        { a: 5, b: 3.5, z: 3.5 },
        { a: [rpg, action], b: [rpg], d: [action], e: [puzzle], f: [rpg] },
      ),
      '2026-11-30T12:00:00.000Z',
    );

    expect(stats.totals).toEqual({
      games: 6,
      completed: 3,
      playing: 1,
      backlog: 1,
      dropped: 1,
      playtimeMinutes: 690,
      gamesWithPlaytime: 2,
      replays: 2,
    });
    expect(stats.completedByYear).toEqual([
      { year: 2026, count: 1 },
      { year: 2025, count: 1 },
    ]);
    expect(stats.undatedCompleted).toBe(1);
    // Backlog games are not "played": puzzle must not appear.
    expect(stats.topGenres).toEqual([
      { ...rpg, count: 3 },
      { ...action, count: 2 },
    ]);
    // Only played entries count; the backlog PC entry is ignored.
    expect(stats.topPlatforms).toEqual([
      { ...ps5, count: 2 },
      { ...pc, count: 1 },
    ]);
    expect(stats.ratings.count).toBe(3);
    expect(stats.ratings.average).toBe(4);
    expect(stats.ratings.distribution).toHaveLength(10);
    expect(
      stats.ratings.distribution.filter((bucket) => bucket.count),
    ).toEqual([
      { value: 3.5, count: 2 },
      { value: 5, count: 1 },
    ]);
    expect(stats.completionTypes).toEqual([
      { type: 'Campanha Principal', count: 2 },
    ]);
  });

  it('returns a complete, empty shape for an empty library', () => {
    const stats = buildProfileStats(snapshot([]), 'now');
    expect(stats.totals.games).toBe(0);
    expect(stats.ratings.average).toBeNull();
    expect(stats.ratings.distribution.every((b) => b.count === 0)).toBe(true);
    expect(stats.completedByYear).toEqual([]);
    expect(stats.topGenres).toEqual([]);
  });

  it('is deterministic: ties are broken by name, never by input order', () => {
    const entries = [
      entry('a', { status: 'playing' }),
      entry('b', { status: 'playing' }),
    ];
    const genres = { a: [puzzle], b: [action] };
    const forward = buildProfileStats(snapshot(entries, {}, genres), 'now');
    const backward = buildProfileStats(
      snapshot([...entries].reverse(), {}, genres),
      'now',
    );
    expect(forward.topGenres.map((g) => g.name)).toEqual(['Ação', 'Puzzle']);
    expect(backward.topGenres).toEqual(forward.topGenres);
  });
});

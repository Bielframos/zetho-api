import { diaryDay, diaryToday } from 'src/common/utils/entry-diary-date';
import type {
  ProfileStatsResponse,
  StatsCoverage,
  StatsEntryStatus,
  StatsGenre,
  StatsPlatform,
} from './profile-stats.types';

/** Registro já normalizado: só os campos que alimentam as estatísticas. */
export interface StatsEntry {
  gameId: string;
  status: StatsEntryStatus;
  /** Dia civil informado (AAAA-MM-DD), sem conversão de fuso. */
  startedOn: string | null;
  finishedOn: string | null;
  /** Dia civil, em São Paulo, da última mudança de status (instante gravado). */
  statusChangedOn: string | null;
  playtimeMinutes: number | null;
  replays: number;
  platform: { key: string; name: string } | null;
  completionType: string | null;
}

export interface StatsGame {
  id: string;
  name: string;
  slug: string;
  coverUrl: string | null;
  genres: { id: string; slug: string; name: string }[];
}

export interface LibrarySnapshot {
  profile: { id: string; gamertag: string };
  /** Somente registros cujo jogo ainda existe no catálogo. */
  entries: StatsEntry[];
  /** Nota mais recente por jogo (0,5 a 5). */
  ratings: Map<string, number>;
  games: Map<string, StatsGame>;
  coverage: StatsCoverage;
}

const PLAYED: ReadonlySet<StatsEntryStatus> = new Set([
  'completed',
  'playing',
  'dropped',
]);
const RATING_VALUES = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5];
const names = new Intl.Collator('pt-BR', { sensitivity: 'base', numeric: true });
const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const STATS_TOP_GENRES = 8;
export const STATS_TOP_PLATFORMS = 6;

/** Dia civil (São Paulo) de um instante gravado; `null` se inválido. */
export function statusDay(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? diaryToday(new Date(time)) : null;
}

/**
 * Dia em que o jogo foi zerado: a data de conclusão do diário e, para
 * registros antigos sem ela, o dia em que o status virou "zerado". Sem
 * nenhuma das duas, o registro fica fora dos recortes por data.
 */
export function completionDay(entry: StatsEntry): string | null {
  if (entry.status !== 'completed') return null;
  return entry.finishedOn ?? entry.statusChangedOn;
}

export function normalizeEntryDays(row: Record<string, unknown>) {
  return {
    startedOn: diaryDay(row.startedAt),
    finishedOn: diaryDay(row.finishedAt),
    statusChangedOn: statusDay(row.statusChangedAt),
  };
}

function validMinutes(value: number | null): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : 0;
}

function rankGenres(
  games: Iterable<StatsGame>,
  limit: number,
): StatsGenre[] {
  const counts = new Map<string, StatsGenre>();
  for (const game of games)
    for (const genre of game.genres) {
      const current = counts.get(genre.id);
      if (current) current.count++;
      else counts.set(genre.id, { ...genre, count: 1 });
    }
  return [...counts.values()]
    .sort(
      (a, b) =>
        b.count - a.count || names.compare(a.name, b.name) || byId(a.id, b.id),
    )
    .slice(0, limit);
}

function rankPlatforms(
  entries: Iterable<StatsEntry>,
  limit: number,
): StatsPlatform[] {
  const counts = new Map<string, StatsPlatform>();
  for (const entry of entries) {
    if (!entry.platform) continue;
    const current = counts.get(entry.platform.key);
    if (current) current.count++;
    else counts.set(entry.platform.key, { ...entry.platform, count: 1 });
  }
  return [...counts.values()]
    .sort(
      (a, b) =>
        b.count - a.count ||
        names.compare(a.name, b.name) ||
        byId(a.key, b.key),
    )
    .slice(0, limit);
}

export function buildProfileStats(
  snapshot: LibrarySnapshot,
  generatedAt: string,
): ProfileStatsResponse {
  const totals = {
    games: 0,
    completed: 0,
    playing: 0,
    backlog: 0,
    dropped: 0,
    playtimeMinutes: 0,
    gamesWithPlaytime: 0,
    replays: 0,
  };
  const years = new Map<number, number>();
  const completionTypes = new Map<string, number>();
  const played: StatsEntry[] = [];
  let undatedCompleted = 0;

  for (const entry of snapshot.entries) {
    totals.games++;
    totals[entry.status]++;
    const minutes = validMinutes(entry.playtimeMinutes);
    if (minutes) {
      totals.playtimeMinutes += minutes;
      totals.gamesWithPlaytime++;
    }
    totals.replays += entry.replays;
    if (PLAYED.has(entry.status)) played.push(entry);
    if (entry.status !== 'completed') continue;
    const day = completionDay(entry);
    if (day) {
      const year = Number(day.slice(0, 4));
      years.set(year, (years.get(year) ?? 0) + 1);
    } else undatedCompleted++;
    if (entry.completionType)
      completionTypes.set(
        entry.completionType,
        (completionTypes.get(entry.completionType) ?? 0) + 1,
      );
  }

  const distribution = RATING_VALUES.map((value) => ({ value, count: 0 }));
  let ratingSum = 0;
  for (const rating of snapshot.ratings.values()) {
    ratingSum += rating;
    const bucket = distribution.find((item) => item.value === rating);
    if (bucket) bucket.count++;
  }
  const ratingCount = snapshot.ratings.size;

  return {
    profile: snapshot.profile,
    generatedAt,
    coverage: snapshot.coverage,
    totals,
    completedByYear: [...years.entries()]
      .map(([year, count]) => ({ year, count }))
      .sort((a, b) => b.year - a.year),
    undatedCompleted,
    topGenres: rankGenres(
      played.flatMap((entry) => snapshot.games.get(entry.gameId) ?? []),
      STATS_TOP_GENRES,
    ),
    topPlatforms: rankPlatforms(played, STATS_TOP_PLATFORMS),
    ratings: {
      count: ratingCount,
      average: ratingCount
        ? Math.round((ratingSum / ratingCount) * 100) / 100
        : null,
      distribution,
    },
    completionTypes: [...completionTypes.entries()]
      .map(([type, count]) => ({ type, count }))
      .sort((a, b) => b.count - a.count || names.compare(a.type, b.type)),
  };
}

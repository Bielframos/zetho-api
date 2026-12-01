import { CACHE_MANAGER } from '@nestjs/cache-manager';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Cache } from 'cache-manager';
import { Models, Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import {
  buildProfileStats,
  LibrarySnapshot,
  normalizeEntryDays,
  StatsEntry,
  StatsGame,
} from './profile-stats.calc';
import type {
  ProfileStatsResponse,
  StatsEntryStatus,
} from './profile-stats.types';

type Row = Models.Row & Record<string, any>;

const DB = 'app';
const PAGE = 100;
/**
 * Teto de leitura por consulta. Acima dele a resposta sai com
 * `coverage.partial = true`, calculada sobre os registros atualizados mais
 * recentemente (e as avaliações mais recentes).
 */
export const STATS_ENTRY_LIMIT = 2000;
export const STATS_RATING_LIMIT = 2000;
/** Catálogos auxiliares (gêneros e plataformas) são pequenos; teto defensivo. */
const CATALOG_LIMIT = 500;
const GAME_BATCHES_IN_FLIGHT = 4;

export const STATS_CACHE_TTL_MS = 5 * 60 * 1000;
const CATALOG_CACHE_TTL_MS = 60 * 60 * 1000;
const STATS_ENTRY_STATUSES: StatsEntryStatus[] = [
  'completed',
  'playing',
  'backlog',
  'dropped',
];
const FINGERPRINT = /^[\w-]{1,96}$/;

type GenreCatalog = Record<string, { id: string; slug: string; name: string }>;
type PlatformCatalog = Record<string, string>;

/**
 * Estatísticas pessoais de um perfil público.
 * Lê só tabelas públicas (registros atuais, avaliações e catálogo) com teto
 * de linhas, agrega no servidor e guarda o resultado no cache compartilhado.
 */
@Injectable()
export class ProfileStatsService {
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(
    private readonly appwrite: Appwrite,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  async stats(fingerprint: string): Promise<ProfileStatsResponse> {
    this.assertFingerprint(fingerprint);
    return this.cached(`profile:stats:v1:${fingerprint}`, async () =>
      buildProfileStats(
        await this.snapshot(fingerprint),
        new Date().toISOString(),
      ),
    );
  }

  private assertFingerprint(fingerprint: string) {
    if (!FINGERPRINT.test(fingerprint))
      throw new BadRequestException('Perfil inválido');
  }

  /** Cache compartilhado + deduplicação de cálculos simultâneos da mesma chave. */
  private async cached<T>(key: string, compute: () => Promise<T>): Promise<T> {
    const hit = await this.cache.get<T>(key).catch(() => undefined);
    if (hit) return hit;
    const pending = this.inFlight.get(key) as Promise<T> | undefined;
    if (pending) return pending;
    const promise = compute()
      .then(async (value) => {
        await this.cache.set(key, value, STATS_CACHE_TTL_MS).catch(() => {});
        return value;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, promise);
    return promise;
  }

  private async snapshot(fingerprint: string): Promise<LibrarySnapshot> {
    const profile = await this.profile(fingerprint);
    const [entries, ratings, genres, platforms] = await Promise.all([
      this.capped(
        'z_entries_read',
        [
          Query.equal('ownerFingerprint', fingerprint),
          Query.equal('status', STATS_ENTRY_STATUSES),
          Query.orderDesc('$updatedAt'),
          Query.select([
            '$id',
            '$updatedAt',
            'gameId',
            'status',
            'statusChangedAt',
            'startedAt',
            'finishedAt',
            'replays',
            'playedPlatformId',
            'playedPlatform',
            'completionType',
            'playtimeMinutes',
          ]),
        ],
        STATS_ENTRY_LIMIT,
      ),
      this.capped(
        'ratings',
        [
          Query.equal('ownerFingerprint', fingerprint),
          Query.orderDesc('$updatedAt'),
          Query.select(['$id', '$updatedAt', 'gameId', 'rating']),
        ],
        STATS_RATING_LIMIT,
      ),
      this.genres(),
      this.platforms(),
    ]);

    // Uma linha atual por jogo; se houver duplicata, vale a mais recente.
    const latest = new Map<string, Row>();
    for (const row of entries.rows)
      if (row.gameId && !latest.has(row.gameId)) latest.set(row.gameId, row);
    const games = await this.games([...latest.keys()], genres);

    const normalized: StatsEntry[] = [];
    for (const row of latest.values()) {
      // Jogos removidos do catálogo não viram números sem rosto.
      if (!games.has(row.gameId)) continue;
      normalized.push({
        gameId: row.gameId,
        status: row.status,
        ...normalizeEntryDays(row),
        playtimeMinutes:
          typeof row.playtimeMinutes === 'number' ? row.playtimeMinutes : null,
        replays:
          Number.isSafeInteger(row.replays) && row.replays > 0
            ? Math.min(row.replays, 999)
            : 0,
        platform: this.platformOf(row, platforms),
        completionType:
          typeof row.completionType === 'string' && row.completionType
            ? row.completionType
            : null,
      });
    }

    const ratingByGame = new Map<string, number>();
    for (const row of ratings.rows) {
      const value = row.rating;
      if (
        !row.gameId ||
        ratingByGame.has(row.gameId) ||
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < 0.5 ||
        value > 5 ||
        row.deletedAt ||
        row.deleted === true
      )
        continue;
      // Notas válidas são múltiplos de 0,5; arredonda dados antigos fora do passo.
      ratingByGame.set(row.gameId, Math.round(value * 2) / 2);
    }

    return {
      profile: { id: profile.$id, gamertag: profile.gamertag },
      entries: normalized,
      ratings: ratingByGame,
      games,
      coverage: {
        entriesRead: entries.rows.length,
        ratingsRead: ratings.rows.length,
        entryLimit: STATS_ENTRY_LIMIT,
        ratingLimit: STATS_RATING_LIMIT,
        partial: entries.truncated || ratings.truncated,
      },
    };
  }

  private async profile(fingerprint: string) {
    const page = await this.appwrite.tablesDB.listRows<Row>({
      databaseId: DB,
      tableId: 'user_profiles',
      queries: [
        Query.equal('fingerprint', fingerprint),
        Query.select(['$id', 'gamertag', 'fingerprint', 'status', 'deletedAt']),
        Query.limit(1),
      ],
    });
    const profile = page.rows[0];
    if (
      !profile?.gamertag ||
      profile.status === 'pending_deletion' ||
      profile.deletedAt
    )
      throw new NotFoundException('Perfil não encontrado');
    return profile;
  }

  /** Leitura paginada com teto: nunca passa de `limit` linhas. */
  private async capped(tableId: string, queries: string[], limit: number) {
    const rows: Row[] = [];
    let cursor: string | undefined;
    for (;;) {
      const size = Math.min(PAGE, limit - rows.length);
      const page = await this.appwrite.tablesDB.listRows<Row>({
        databaseId: DB,
        tableId,
        queries: [
          ...queries,
          Query.limit(size),
          ...(cursor ? [Query.cursorAfter(cursor)] : []),
        ],
      });
      rows.push(...page.rows);
      if (page.rows.length < size) return { rows, truncated: false };
      if (rows.length >= limit) {
        const total = typeof page.total === 'number' ? page.total : null;
        return { rows, truncated: total === null || total > rows.length };
      }
      cursor = page.rows[page.rows.length - 1].$id;
    }
  }

  private async games(ids: string[], genres: GenreCatalog) {
    const games = new Map<string, StatsGame>();
    const batches: string[][] = [];
    for (let i = 0; i < ids.length; i += PAGE) batches.push(ids.slice(i, i + PAGE));
    for (let i = 0; i < batches.length; i += GAME_BATCHES_IN_FLIGHT) {
      const pages = await Promise.all(
        batches.slice(i, i + GAME_BATCHES_IN_FLIGHT).map((batch) =>
          this.appwrite.tablesDB.listRows<Row>({
            databaseId: DB,
            tableId: 'games',
            queries: [
              Query.equal('$id', batch),
              Query.select(['$id', 'name', 'slug', 'coverUrl', 'genres']),
              Query.limit(PAGE),
            ],
          }),
        ),
      );
      for (const page of pages)
        for (const game of page.rows) {
          const resolved = new Map<string, GenreCatalog[string]>();
          for (const value of Array.isArray(game.genres) ? game.genres : []) {
            const genre =
              typeof value === 'string' ? genres[value.trim()] : undefined;
            if (genre) resolved.set(genre.id, genre);
          }
          games.set(game.$id, {
            id: game.$id,
            name: game.name,
            slug: game.slug,
            coverUrl: game.coverUrl ?? null,
            genres: [...resolved.values()],
          });
        }
    }
    return games;
  }

  private platformOf(row: Row, platforms: PlatformCatalog) {
    if (typeof row.playedPlatformId === 'string' && row.playedPlatformId) {
      const name = platforms[row.playedPlatformId];
      return name ? { key: row.playedPlatformId, name } : null;
    }
    if (typeof row.playedPlatform === 'string' && row.playedPlatform)
      return { key: `legacy:${row.playedPlatform}`, name: row.playedPlatform };
    return null;
  }

  /** Gêneros indexados por `$id` e por slug, como o frontend resolve hoje. */
  private genres(): Promise<GenreCatalog> {
    return this.catalog('profile:stats:genres:v1', async () => {
      const { rows } = await this.capped(
        'genres',
        [
          Query.orderAsc('$id'),
          Query.select(['$id', 'slug', 'name', 'namePt']),
        ],
        CATALOG_LIMIT,
      );
      const catalog: GenreCatalog = {};
      for (const row of rows) {
        const name = (row.namePt || row.name || '').trim();
        const slug = (row.slug || '').trim();
        if (!name || !slug) continue;
        const genre = { id: row.$id, slug, name };
        catalog[row.$id] = genre;
        catalog[slug] ??= genre;
      }
      return catalog;
    });
  }

  private platforms(): Promise<PlatformCatalog> {
    return this.catalog('profile:stats:platforms:v1', async () => {
      const { rows } = await this.capped(
        'game_platforms',
        [Query.orderAsc('$id'), Query.select(['$id', 'name'])],
        CATALOG_LIMIT,
      );
      const catalog: PlatformCatalog = {};
      for (const row of rows) {
        const name = String(row.name ?? '').trim();
        if (name) catalog[row.$id] = name;
      }
      return catalog;
    });
  }

  /** Catálogos são enfeite: falha na leitura degrada para nomes ausentes. */
  private async catalog<T extends object>(
    key: string,
    load: () => Promise<T>,
  ): Promise<T> {
    const hit = await this.cache.get<T>(key).catch(() => undefined);
    if (hit) return hit;
    try {
      const value = await load();
      await this.cache.set(key, value, CATALOG_CACHE_TTL_MS).catch(() => {});
      return value;
    } catch {
      return {} as T;
    }
  }
}

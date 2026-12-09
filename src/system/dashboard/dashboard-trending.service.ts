import { Inject, Injectable, Logger } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import crypto from 'node:crypto';
import { Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import {
  isPublishedList,
  isSystemList,
  publishedListQuery,
} from 'src/modules/lists/list-policy';
import {
  type HiddenProfiles,
  UserBlocksService,
} from 'src/modules/safety/user-blocks.service';
import {
  DashboardProfilesService,
  type ProfileSummary,
} from './dashboard-profiles.service';

export type TrendingFeedType = 'rating' | 'list' | 'status';

/** Item do ranking guardado em cache: só o necessário para ordenar e filtrar. */
type Candidate = {
  type: TrendingFeedType;
  id: string;
  fingerprint: string;
  createdAt: string;
  score: number;
};

type Snapshot = { id: string; candidates: Candidate[] };

const DB_ID = 'app';
const STATUS_MILESTONES = ['completed', 'backlog', 'playing', 'dropped'];

/**
 * Aba "Em alta" do feed: atividade pública recente da comunidade — reviews
 * com texto, listas públicas e registros de status que receberam curtidas —
 * ordenada por engajamento com decaimento no tempo. Não depende de seguir
 * ninguém.
 *
 * O ranking é global e fica em cache por alguns minutos como um "retrato"
 * identificado; o cursor aponta para esse retrato, então a paginação não
 * repete nem pula itens enquanto ele existir. O conteúdo de cada página é
 * relido na hora (votos atuais, itens apagados ou despublicados somem) e os
 * perfis ocultos para quem lê (bloqueios nos dois sentidos) são retirados
 * antes de paginar.
 */
@Injectable()
export class DashboardTrendingService {
  private readonly logger = new Logger(DashboardTrendingService.name);

  static readonly MAX_PAGE_SIZE = 50;
  /** Itens mais recentes considerados por tipo. */
  static readonly RECENT_PER_TYPE = 60;
  /** Itens mais engajados da janela considerados por tipo. */
  static readonly TOP_PER_TYPE = 40;
  static readonly TOP_WINDOW_DAYS = 14;
  /** Um mesmo autor aparece no máximo N vezes no ranking inteiro. */
  static readonly MAX_PER_AUTHOR = 3;
  static readonly MAX_ITEMS = 150;
  /** Por quanto tempo um novo pedido reaproveita o retrato atual. */
  static readonly CURRENT_TTL_MS = 2 * 60_000;
  /** Por quanto tempo um retrato continua paginável pelo cursor. */
  static readonly SNAPSHOT_TTL_MS = 15 * 60_000;
  private static readonly CURRENT_KEY = 'dashboard:trending:current';
  private static readonly SNAPSHOT_PREFIX = 'dashboard:trending:snapshot:';

  constructor(
    private readonly appwrite: Appwrite,
    private readonly profiles: DashboardProfilesService,
    private readonly blocks: UserBlocksService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  async getTrendingFeed(
    viewerUserId: string | undefined,
    page = 1,
    pageSize = 12,
    cursor?: string,
  ) {
    const safePageSize = Number.isFinite(pageSize)
      ? Math.max(
          1,
          Math.min(Math.trunc(pageSize), DashboardTrendingService.MAX_PAGE_SIZE),
        )
      : 12;
    const safePage = Number.isFinite(page) ? Math.max(1, Math.trunc(page)) : 1;
    const parsed = parseCursor(cursor);

    const [snapshot, hidden] = await Promise.all([
      parsed ? this.snapshotById(parsed.snapshotId) : this.currentSnapshot(),
      this.hiddenFor(viewerUserId),
    ]);
    const offset = parsed ? parsed.offset : (safePage - 1) * safePageSize;

    const visible = snapshot.candidates.filter(
      (candidate) => !hidden.hidesFingerprint(candidate.fingerprint),
    );
    const slice = visible.slice(offset, offset + safePageSize);
    const nextOffset = offset + safePageSize;
    const hasMore = nextOffset < visible.length;
    const items = await this.hydrate(slice, viewerUserId, hidden);

    return {
      items,
      hasMore,
      nextCursor: hasMore ? `${snapshot.id}.${nextOffset}` : null,
    };
  }

  /**
   * Ponto único de filtragem por bloqueio (SEG-3): perfis que bloquearam ou
   * foram bloqueados por quem lê. Visitantes não têm filtro.
   */
  private hiddenFor(viewerUserId?: string): Promise<HiddenProfiles> {
    return this.blocks.hiddenForUser(viewerUserId);
  }

  private async currentSnapshot(): Promise<Snapshot> {
    const currentId = await this.cache
      .get<string>(DashboardTrendingService.CURRENT_KEY)
      .catch(() => undefined);
    if (currentId) {
      const cached = await this.readSnapshot(currentId);
      if (cached) return cached;
    }
    return this.buildSnapshot();
  }

  /** Cursor de um retrato expirado recomeça num retrato novo, no mesmo ponto. */
  private async snapshotById(id: string): Promise<Snapshot> {
    return (await this.readSnapshot(id)) ?? this.currentSnapshot();
  }

  private async readSnapshot(id: string): Promise<Snapshot | null> {
    const candidates = await this.cache
      .get<Candidate[]>(DashboardTrendingService.SNAPSHOT_PREFIX + id)
      .catch(() => undefined);
    return Array.isArray(candidates) ? { id, candidates } : null;
  }

  private async buildSnapshot(): Promise<Snapshot> {
    const candidates = await this.rankCandidates(new Date());
    const id = crypto.randomBytes(6).toString('hex');
    await Promise.all([
      this.cache
        .set(
          DashboardTrendingService.SNAPSHOT_PREFIX + id,
          candidates,
          DashboardTrendingService.SNAPSHOT_TTL_MS,
        )
        .catch(() => undefined),
      this.cache
        .set(
          DashboardTrendingService.CURRENT_KEY,
          id,
          DashboardTrendingService.CURRENT_TTL_MS,
        )
        .catch(() => undefined),
    ]);
    return { id, candidates };
  }

  /** Visível para testes: monta o ranking a partir das tabelas públicas. */
  async rankCandidates(now: Date): Promise<Candidate[]> {
    const since = new Date(
      now.getTime() - DashboardTrendingService.TOP_WINDOW_DAYS * 86_400_000,
    ).toISOString();
    const [ratings, lists, entries] = await Promise.all([
      this.collect('ratings', since, 'voteCount', [
        Query.or([Query.isNotNull('content'), Query.isNotNull('title')]),
      ]),
      this.collect('lists', since, 'likeCount', [
        Query.equal('isPublic', true),
        publishedListQuery(),
        Query.greaterThan('itemCount', 0),
      ]),
      this.collect('z_entries', since, 'likeCount', [
        Query.equal('status', STATUS_MILESTONES),
        Query.greaterThan('likeCount', 0),
      ]),
    ]);

    const candidates: Candidate[] = [];
    for (const row of ratings) {
      if (!row.ownerFingerprint || !hasReviewText(row)) continue;
      candidates.push(
        candidate('rating', row, row.voteCount ?? 0, 1, now),
      );
    }
    for (const row of lists) {
      if (!row.ownerFingerprint || !isPublishedList(row) || isSystemList(row))
        continue;
      if ((row.itemCount ?? 0) <= 0) continue;
      candidates.push(
        candidate(
          'list',
          row,
          (row.likeCount ?? 0) + (row.saveCount ?? 0),
          1,
          now,
        ),
      );
    }
    // Um registro por pessoa e jogo, o mais recente, como no feed de conexões.
    const seenEntries = new Set<string>();
    for (const row of [...entries].sort(byNewest)) {
      if (!row.ownerFingerprint || !STATUS_MILESTONES.includes(row.status))
        continue;
      const engagement = (row.likeCount ?? 0) + (row.commentCount ?? 0);
      if (engagement <= 0) continue;
      const key = `${row.ownerFingerprint}:${row.gameId}`;
      if (seenEntries.has(key)) continue;
      seenEntries.add(key);
      candidates.push(candidate('status', row, engagement, 0, now));
    }

    candidates.sort(
      (a, b) =>
        b.score - a.score ||
        b.createdAt.localeCompare(a.createdAt) ||
        `${a.type}:${a.id}`.localeCompare(`${b.type}:${b.id}`),
    );

    const perAuthor = new Map<string, number>();
    const ranked: Candidate[] = [];
    for (const item of candidates) {
      const count = perAuthor.get(item.fingerprint) ?? 0;
      if (count >= DashboardTrendingService.MAX_PER_AUTHOR) continue;
      perAuthor.set(item.fingerprint, count + 1);
      ranked.push(item);
      if (ranked.length >= DashboardTrendingService.MAX_ITEMS) break;
    }
    return ranked;
  }

  /** Une os mais recentes com os mais engajados da janela, sem repetir. */
  private async collect(
    tableId: 'ratings' | 'lists' | 'z_entries',
    since: string,
    engagementColumn: string,
    filters: string[],
  ) {
    const [recent, top] = await Promise.all([
      this.appwrite.tablesDB.listRows<any>({
        databaseId: DB_ID,
        tableId,
        queries: [
          ...filters,
          Query.orderDesc('$createdAt'),
          Query.orderDesc('$id'),
          Query.limit(DashboardTrendingService.RECENT_PER_TYPE),
        ],
      }),
      this.appwrite.tablesDB.listRows<any>({
        databaseId: DB_ID,
        tableId,
        queries: [
          ...filters,
          Query.greaterThan('$createdAt', since),
          Query.orderDesc(engagementColumn),
          Query.orderDesc('$createdAt'),
          Query.limit(DashboardTrendingService.TOP_PER_TYPE),
        ],
      }),
    ]);
    const byId = new Map<string, any>();
    for (const row of [...recent.rows, ...top.rows])
      if (row?.$id && !byId.has(row.$id)) byId.set(row.$id, row);
    return [...byId.values()];
  }

  /**
   * Relê as linhas da página e monta o mesmo formato do feed de conexões.
   * Itens que deixaram de ser públicos, perderam o autor ou cujo autor está
   * oculto para quem lê são descartados.
   */
  private async hydrate(
    slice: Candidate[],
    viewerUserId: string | undefined,
    hidden: HiddenProfiles,
  ) {
    if (slice.length === 0) return [];
    const idsOf = (type: TrendingFeedType) =>
      slice.filter((item) => item.type === type).map((item) => item.id);
    const byIds = async (tableId: string, ids: string[]) =>
      ids.length
        ? (
            await this.appwrite.tablesDB.listRows<any>({
              databaseId: DB_ID,
              tableId,
              queries: [Query.equal('$id', ids), Query.limit(ids.length)],
            })
          ).rows
        : [];

    const statusIds = idsOf('status');
    const [ratings, lists, entries, profiles, liked] = await Promise.all([
      byIds('ratings', idsOf('rating')),
      byIds('lists', idsOf('list')),
      byIds('z_entries', statusIds),
      this.profiles.byFingerprints([
        ...new Set(slice.map((item) => item.fingerprint)),
      ]),
      this.viewerLikes(viewerUserId, statusIds),
    ]);
    const sources = new Map<string, any>();
    for (const row of ratings) sources.set(`rating:${row.$id}`, row);
    for (const row of lists) sources.set(`list:${row.$id}`, row);
    for (const row of entries) sources.set(`status:${row.$id}`, row);

    const gameIds = [
      ...new Set(
        [...ratings, ...entries].map((row) => row.gameId).filter(Boolean),
      ),
    ];
    const games = await byIds('games', gameIds).catch((error) => {
      this.logger.warn(`Jogos do feed em alta: ${error?.message ?? error}`);
      return [];
    });
    const gameById = new Map<string, any>(
      games.map((game): [string, any] => [
        game.$id,
        {
          $id: game.$id,
          name: game.name,
          slug: game.slug,
          coverUrl: game.coverUrl ?? null,
        },
      ]),
    );
    const profileByFingerprint = new Map<string, ProfileSummary>(
      profiles.map((profile) => [profile.fingerprint, profile]),
    );

    return slice
      .map((item) => {
        const source = sources.get(`${item.type}:${item.id}`);
        const author = profileByFingerprint.get(item.fingerprint);
        if (!source || !author || source.ownerFingerprint !== item.fingerprint)
          return null;
        if (hidden.hidesProfile(author.$id)) return null;
        const userProfile = {
          $id: author.$id,
          gamertag: author.gamertag,
          avatarUrl: author.avatarUrl ?? null,
        };
        const game = source.gameId ? (gameById.get(source.gameId) ?? null) : null;

        if (item.type === 'rating') {
          if (!hasReviewText(source)) return null;
          return {
            $id: source.$id,
            $createdAt: source.$createdAt,
            type: 'rating' as const,
            title: source.title ?? '',
            content: source.content ?? null,
            rating: source.rating,
            voteCount: source.voteCount ?? 0,
            containsSpoilers: source.containsSpoilers === true,
            gameId: source.gameId,
            game,
            userProfile,
          };
        }
        if (item.type === 'list') {
          if (!isPublishedList(source) || isSystemList(source)) return null;
          return {
            $id: source.$id,
            $createdAt: source.$createdAt,
            type: 'list' as const,
            title: source.title,
            slug: source.slug,
            description: source.description ?? undefined,
            likeCount: source.likeCount ?? 0,
            saveCount: source.saveCount ?? 0,
            itemCount: source.itemCount ?? 0,
            latestAdditions: source.latestAdditions ?? [],
            coverImageUrls: source.coverImageUrls ?? [],
            userProfile,
          };
        }
        if (!STATUS_MILESTONES.includes(source.status) || !game) return null;
        return {
          $id: source.$id,
          $createdAt: source.$createdAt,
          type: 'status' as const,
          status: source.status,
          likeCount: source.likeCount ?? 0,
          commentCount: source.commentCount ?? 0,
          likedByMe: liked.has(source.$id),
          gameId: source.gameId,
          game,
          userProfile,
        };
      })
      .filter(<T>(item: T | null): item is T => item !== null);
  }

  private async viewerLikes(viewerUserId: string | undefined, ids: string[]) {
    if (!viewerUserId || ids.length === 0) return new Set<string>();
    const likes = await this.appwrite.tablesDB.listRows<any>({
      databaseId: DB_ID,
      tableId: 'z_entry_likes',
      queries: [
        Query.equal('entryId', ids),
        Query.equal('userId', viewerUserId),
        Query.limit(ids.length),
      ],
    });
    return new Set<string>(likes.rows.map((like) => like.entryId));
  }
}

const CURSOR_PATTERN = /^([a-f0-9]{12})\.(\d{1,4})$/;

function parseCursor(cursor?: string) {
  const match = cursor ? CURSOR_PATTERN.exec(cursor) : null;
  if (!match) return null;
  const offset = Number(match[2]);
  return offset <= DashboardTrendingService.MAX_ITEMS
    ? { snapshotId: match[1], offset }
    : null;
}

function hasReviewText(row: { title?: string | null; content?: string | null }) {
  const text = `${row.title ?? ''}${(row.content ?? '').replace(/<[^>]*>/g, '')}`;
  return text.trim().length > 0;
}

function byNewest(a: { $createdAt: string }, b: { $createdAt: string }) {
  return (b.$createdAt ?? '').localeCompare(a.$createdAt ?? '');
}

/**
 * Engajamento com decaimento no tempo (estilo "hot"): `base` deixa reviews e
 * listas novas aparecerem mesmo sem votos, abaixo das que já engajaram.
 */
function candidate(
  type: TrendingFeedType,
  row: any,
  engagement: number,
  base: number,
  now: Date,
): Candidate {
  const createdAt = String(row.$createdAt ?? '');
  const created = Date.parse(createdAt);
  const ageHours = Number.isFinite(created)
    ? Math.max(0, (now.getTime() - created) / 3_600_000)
    : 24 * 365;
  return {
    type,
    id: row.$id,
    fingerprint: row.ownerFingerprint,
    createdAt,
    score: (Math.max(0, engagement) + base) / Math.pow(ageHours + 2, 1.3),
  };
}

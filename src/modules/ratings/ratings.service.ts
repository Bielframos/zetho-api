import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { ID, Query, Models } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { textReviewCountCacheKey } from '../game/game-seo';
import { ZCoinsService } from '../zcoins/zcoins.service';
import { CreateRatingDto, ProfileRatingsSort } from './ratings.dto';
import { OutboxService } from 'src/infra/events/outbox.service';
import { REVIEW_VOTE_NOTIFICATION } from '../notifications/notification-kinds';
import { socialNotificationEvent } from '../notifications/social-notifications';
import type { Games, UserProfiles } from 'src/infra/appwrite/appwrite';

type RatingFeedRow = Models.Row & {
  gameId: string;
  ownerFingerprint: string;
  containsSpoilers?: boolean | null;
};

/**
 * Marcação de spoiler a gravar. Sem o campo no pedido (clientes antigos,
 * onboarding), mantém o valor atual. Só vale para reviews com título ou
 * texto. Devolve `undefined` quando não há o que gravar: uma review nova sem
 * spoiler usa o padrão da coluna, e assim reviews sem a marcação continuam
 * sendo salvas mesmo antes de a coluna existir na instância.
 */
export function resolveSpoilerFlag(
  dto: Pick<CreateRatingDto, 'containsSpoilers'>,
  data: { title: string | null; content: string | null },
  prior?: { containsSpoilers?: boolean | null } | null,
): boolean | undefined {
  const requested = dto.containsSpoilers ?? prior?.containsSpoilers === true;
  const flag = requested && Boolean(data.title || data.content);
  const columnKnown = !!prior && 'containsSpoilers' in prior;
  return flag || columnKnown ? flag : undefined;
}

@Injectable()
export class RatingsService {
  private readonly logger = new Logger(RatingsService.name);
  private static readonly DB_ID = 'app';
  private static readonly TABLE_ID = 'ratings';

  private readonly tablesDB: Appwrite['tablesDB'];

  constructor(
    private readonly appwrite: Appwrite,
    private readonly zCoinsService: ZCoinsService,
    private readonly outbox: OutboxService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {
    this.tablesDB = this.appwrite.tablesDB;
  }

  /**
   * A indexabilidade da página do jogo depende de existir review com texto.
   * Sem invalidar aqui, a primeira review de um jogo levaria até o TTL do
   * cache para tirar a página do `noindex`.
   */
  private async invalidateSeoCache(gameId: string) {
    try {
      await this.cache.del(textReviewCountCacheKey(gameId));
    } catch (err) {
      this.logger.warn(
        `Falha ao invalidar cache de SEO do jogo ${gameId}: ${String(err)}`,
      );
    }
  }

  async getProfileByUserId(userId: string): Promise<UserProfiles> {
    const result = await this.tablesDB.listRows<UserProfiles>({
      databaseId: RatingsService.DB_ID,
      tableId: 'user_profiles',
      queries: [Query.equal('userId', userId), Query.limit(1)],
    });

    const profile = result.rows[0];
    if (!profile) {
      throw new NotFoundException('Perfil do usuário não encontrado');
    }
    return profile;
  }

  async upsertRating(userId: string, gameId: string, dto: CreateRatingDto) {
    const gameResult = await this.tablesDB.listRows<any>({
      databaseId: RatingsService.DB_ID,
      tableId: 'games',
      queries: [Query.equal('$id', gameId), Query.limit(1)],
    });
    const game = gameResult.rows[0];
    if (!game) {
      throw new NotFoundException('Jogo não encontrado');
    }

    if (game.releaseDate && new Date(game.releaseDate) > new Date()) {
      throw new BadRequestException(
        'Jogos não lançados não podem ser avaliados',
      );
    }

    const profile = await this.getProfileByUserId(userId);
    const fingerprint = profile.fingerprint;

    // Verificar se já existe avaliação
    const existing = await this.tablesDB.listRows<any>({
      databaseId: RatingsService.DB_ID,
      tableId: RatingsService.TABLE_ID,
      queries: [
        Query.equal('ownerFingerprint', fingerprint),
        Query.equal('gameId', gameId),
        Query.limit(1),
      ],
    });

    const hasPriorRating = existing.total > 0;
    const prior = existing.rows[0];

    const data: any = {
      ownerFingerprint: fingerprint,
      gameId,
      rating: dto.rating,
      title: dto.title || null,
      content: dto.content || null,
    };
    const containsSpoilers = resolveSpoilerFlag(dto, data, prior);
    if (containsSpoilers !== undefined)
      data.containsSpoilers = containsSpoilers;

    let result: any;
    try {
      if (hasPriorRating) {
        result = await this.ratingMutationWithTimeline(
          'update',
          prior.$id,
          data,
          profile.$id,
        );
      } else {
        result = await this.ratingMutationWithTimeline(
          'create',
          ID.unique(),
          data,
          profile.$id,
        );

        // Se for uma nova avaliação, conceder Z-Coins
        try {
          // Se houver review longo/estruturado (content), concede o bônus de write_review (5 Z-Coins), senão engaged (1 Z-Coin)
          const reason =
            dto.content && dto.content.trim().length > 100
              ? 'write_review'
              : 'engaged';
          // Uma recompensa por jogo: apagar e refazer a avaliação não paga de novo.
          await this.zCoinsService.awardServerReward(
            userId,
            reason,
            `rating:${gameId}`,
          );
        } catch (err) {
          this.logger.error(
            `Falha ao conceder Z-Coins para avaliação de ${userId}:`,
            err,
          );
        }
      }

      // Atualizar as estatísticas do jogo
      const ratingDiff = hasPriorRating
        ? dto.rating - prior.rating
        : dto.rating;
      await this.updateGameRatingStats(
        gameId,
        ratingDiff,
        !hasPriorRating,
        false,
      );
    } catch (err: any) {
      this.logger.error('Appwrite Error in upsertRating:', err);
      if (err.code === 400 && err.type === 'document_invalid_structure') {
        throw new BadRequestException(
          'Erro de esquema no Appwrite: Provavelmente o atributo "content" não foi criado na coleção de avaliações.',
        );
      }
      throw new BadRequestException(
        err.message || 'Erro ao salvar avaliação no Appwrite',
      );
    }

    await this.invalidateSeoCache(gameId);

    return {
      ...result,
      profile: {
        gamertag: profile.gamertag,
        avatarUrl: profile.avatarUrl,
      },
    };
  }

  private async updateGameRatingStats(
    gameId: string,
    ratingDiff: number,
    isNew: boolean,
    isDelete: boolean,
  ) {
    try {
      const gameResult = await this.tablesDB.listRows<any>({
        databaseId: RatingsService.DB_ID,
        tableId: 'games',
        queries: [Query.equal('$id', gameId), Query.limit(1)],
      });
      const game = gameResult.rows[0];
      if (!game) return;

      let newCount = game.ratingCount || 0;
      let newSum = game.ratingSum || 0;

      if (isDelete) {
        newCount = Math.max(0, newCount - 1);
        newSum = Math.max(0, newSum + ratingDiff);
      } else if (isNew) {
        newCount += 1;
        newSum += ratingDiff;
      } else {
        newSum += ratingDiff;
      }

      const newAvg = newCount > 0 ? newSum / newCount : 0;

      await this.tablesDB.updateRow({
        databaseId: RatingsService.DB_ID,
        tableId: 'games',
        rowId: gameId,
        data: {
          ratingCount: newCount,
          ratingSum: newSum,
          ratingAvg: newAvg,
        },
      });
    } catch (err) {
      this.logger.error(
        `Failed to update rating stats for game ${gameId}:`,
        err,
      );
    }
  }

  async getRatingByUserAndGame(userId: string, gameId: string) {
    const profile = await this.getProfileByUserId(userId);
    const result = await this.tablesDB.listRows<any>({
      databaseId: RatingsService.DB_ID,
      tableId: RatingsService.TABLE_ID,
      queries: [
        Query.equal('ownerFingerprint', profile.fingerprint),
        Query.equal('gameId', gameId),
        Query.limit(1),
      ],
    });

    const rating = result.rows[0];
    if (!rating) {
      throw new NotFoundException('Avaliação não encontrada');
    }

    return {
      ...rating,
      profile: {
        gamertag: profile.gamertag,
        avatarUrl: profile.avatarUrl,
      },
    };
  }

  async getRatingsByGame(gameId: string, page = 1, pageSize = 10) {
    const offset = (page - 1) * pageSize;

    const result = await this.tablesDB.listRows<any>({
      databaseId: RatingsService.DB_ID,
      tableId: RatingsService.TABLE_ID,
      queries: [
        Query.equal('gameId', gameId),
        Query.orderDesc('$createdAt'),
        Query.limit(pageSize),
        Query.offset(offset),
      ],
    });

    if (result.rows.length === 0) {
      return {
        items: [],
        total: 0,
        page,
        pageSize,
        totalPages: 0,
      };
    }

    // Coletar fingerprints únicos para buscar os perfis dos usuários correspondentes
    const fingerprints = Array.from(
      new Set(result.rows.map((r) => r.ownerFingerprint)),
    );

    // Buscar perfis
    const profilesResult = await this.tablesDB.listRows<UserProfiles>({
      databaseId: RatingsService.DB_ID,
      tableId: 'user_profiles',
      queries: [
        Query.equal('fingerprint', fingerprints),
        Query.limit(fingerprints.length),
      ],
    });

    const profileMap = new Map<string, UserProfiles>();
    for (const p of profilesResult.rows) {
      profileMap.set(p.fingerprint, p);
    }

    // Mesclar avaliação com dados do perfil
    const items = result.rows.map((row) => {
      const p = profileMap.get(row.ownerFingerprint);
      return {
        ...row,
        profile: p
          ? {
              gamertag: p.gamertag,
              avatarUrl: p.avatarUrl,
            }
          : null,
      };
    });

    return {
      items,
      total: result.total,
      page,
      pageSize,
      totalPages: Math.ceil(result.total / pageSize),
    };
  }

  async getRatingsFeed(page = 1, pageSize = 12) {
    const safePage = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
    const safePageSize = Number.isFinite(pageSize)
      ? Math.max(1, Math.min(Math.floor(pageSize), 50))
      : 12;
    const offset = (safePage - 1) * safePageSize;

    const result = await this.tablesDB.listRows<RatingFeedRow>({
      databaseId: RatingsService.DB_ID,
      tableId: RatingsService.TABLE_ID,
      queries: [
        Query.isNotNull('content'),
        Query.notEqual('content', ''),
        Query.orderDesc('$createdAt'),
        Query.orderDesc('$id'),
        Query.limit(safePageSize),
        Query.offset(offset),
      ],
    });

    const gameIds = Array.from(
      new Set(result.rows.map((rating) => rating.gameId).filter(Boolean)),
    );
    const fingerprints = Array.from(
      new Set(
        result.rows.map((rating) => rating.ownerFingerprint).filter(Boolean),
      ),
    );

    const [gamesResult, profilesResult] = await Promise.all([
      gameIds.length > 0
        ? this.tablesDB.listRows<Games>({
            databaseId: RatingsService.DB_ID,
            tableId: 'games',
            queries: [Query.equal('$id', gameIds), Query.limit(gameIds.length)],
          })
        : Promise.resolve(null),
      fingerprints.length > 0
        ? this.tablesDB.listRows<UserProfiles>({
            databaseId: RatingsService.DB_ID,
            tableId: 'user_profiles',
            queries: [
              Query.equal('fingerprint', fingerprints),
              Query.limit(fingerprints.length),
            ],
          })
        : Promise.resolve(null),
    ]);

    const gameMap = new Map(
      (gamesResult?.rows ?? []).map((game) => [game.$id, game]),
    );
    const profileMap = new Map(
      (profilesResult?.rows ?? []).map((profile) => [
        profile.fingerprint,
        profile,
      ]),
    );

    const items = result.rows.map((rating) => {
      const game = gameMap.get(rating.gameId);
      const author = profileMap.get(rating.ownerFingerprint);

      return {
        ...rating,
        game: game
          ? {
              $id: game.$id,
              name: game.name,
              slug: game.slug,
              coverUrl: game.coverUrl,
            }
          : null,
        author: author
          ? {
              $id: author.$id,
              gamertag: author.gamertag,
              avatarUrl: author.avatarUrl,
            }
          : null,
      };
    });

    return {
      items,
      total: result.total,
      page: safePage,
      pageSize: safePageSize,
      totalPages: Math.ceil(result.total / safePageSize),
    };
  }

  /**
   * Reviews de um perfil (só as que têm título ou texto), para a aba Reviews.
   * Mesmo formato de `getRatingsFeed`; `top` ordena por votos e desempata
   * pela data e pelo id, para a paginação por offset não repetir itens.
   */
  async getRatingsByProfile(
    profileId: string,
    page = 1,
    pageSize = 12,
    sort: ProfileRatingsSort = 'recent',
  ) {
    const safePage = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
    const safePageSize = Number.isFinite(pageSize)
      ? Math.max(1, Math.min(Math.floor(pageSize), 50))
      : 12;
    const offset = (safePage - 1) * safePageSize;

    const profile = await this.tablesDB
      .getRow<UserProfiles>({
        databaseId: RatingsService.DB_ID,
        tableId: 'user_profiles',
        rowId: profileId,
      })
      .catch(() => null);
    if (!profile?.fingerprint)
      throw new NotFoundException('Perfil não encontrado');

    const order =
      sort === 'top'
        ? [
            Query.orderDesc('voteCount'),
            Query.orderDesc('$createdAt'),
            Query.orderDesc('$id'),
          ]
        : [Query.orderDesc('$createdAt'), Query.orderDesc('$id')];

    const result = await this.tablesDB.listRows<RatingFeedRow>({
      databaseId: RatingsService.DB_ID,
      tableId: RatingsService.TABLE_ID,
      queries: [
        Query.equal('ownerFingerprint', profile.fingerprint),
        Query.or([Query.isNotNull('content'), Query.isNotNull('title')]),
        ...order,
        Query.limit(safePageSize),
        Query.offset(offset),
      ],
    });

    const gameIds = Array.from(
      new Set(result.rows.map((rating) => rating.gameId).filter(Boolean)),
    );
    const games = gameIds.length
      ? await this.tablesDB.listRows<Games>({
          databaseId: RatingsService.DB_ID,
          tableId: 'games',
          queries: [Query.equal('$id', gameIds), Query.limit(gameIds.length)],
        })
      : null;
    const gameMap = new Map((games?.rows ?? []).map((game) => [game.$id, game]));
    const author = {
      $id: profile.$id,
      gamertag: profile.gamertag,
      avatarUrl: profile.avatarUrl,
    };

    return {
      items: result.rows.map((rating) => {
        const game = gameMap.get(rating.gameId);
        return {
          ...rating,
          containsSpoilers: rating.containsSpoilers === true,
          game: game
            ? {
                $id: game.$id,
                name: game.name,
                slug: game.slug,
                coverUrl: game.coverUrl,
              }
            : null,
          author,
        };
      }),
      total: result.total,
      page: safePage,
      pageSize: safePageSize,
      totalPages: Math.ceil(result.total / safePageSize),
      sort,
    };
  }

  async deleteRating(userId: string, gameId: string) {
    const profile = await this.getProfileByUserId(userId);
    const existing = await this.tablesDB.listRows<any>({
      databaseId: RatingsService.DB_ID,
      tableId: RatingsService.TABLE_ID,
      queries: [
        Query.equal('ownerFingerprint', profile.fingerprint),
        Query.equal('gameId', gameId),
        Query.limit(1),
      ],
    });

    const rating = existing.rows[0];
    if (!rating) {
      throw new NotFoundException('Avaliação não encontrada');
    }

    await this.ratingMutationWithTimeline(
      'delete',
      rating.$id,
      rating,
      profile.$id,
    );

    await this.updateGameRatingStats(gameId, -rating.rating, false, true);
    await this.invalidateSeoCache(gameId);

    return { success: true };
  }

  /**
   * Remoção pela moderação: mesma rotina da exclusão feita pelo autor
   * (timeline, estatísticas do jogo e cache de SEO), localizada pelo id.
   */
  async deleteRatingAsModerator(ratingId: string) {
    const result = await this.tablesDB.listRows<any>({
      databaseId: RatingsService.DB_ID,
      tableId: RatingsService.TABLE_ID,
      queries: [Query.equal('$id', ratingId), Query.limit(1)],
    });
    const rating = result.rows[0];
    if (!rating) throw new NotFoundException('Avaliação não encontrada');
    const owners = await this.tablesDB.listRows<UserProfiles>({
      databaseId: RatingsService.DB_ID,
      tableId: 'user_profiles',
      queries: [
        Query.equal('fingerprint', rating.ownerFingerprint),
        Query.limit(1),
      ],
    });
    await this.ratingMutationWithTimeline(
      'delete',
      rating.$id,
      rating,
      owners.rows[0]?.$id ?? '',
    );
    await this.updateGameRatingStats(
      rating.gameId,
      -rating.rating,
      false,
      true,
    );
    await this.invalidateSeoCache(rating.gameId);
    return { success: true };
  }

  private async ratingMutationWithTimeline(
    action: 'create' | 'update' | 'delete',
    rowId: string,
    data: any,
    profileId: string,
  ) {
    const tx = await this.tablesDB.createTransaction();
    try {
      let row: any = data;
      if (action === 'create')
        row = await this.tablesDB.createRow({
          databaseId: RatingsService.DB_ID,
          tableId: RatingsService.TABLE_ID,
          rowId,
          data,
          transactionId: tx.$id,
        });
      else if (action === 'update')
        row = await this.tablesDB.updateRow({
          databaseId: RatingsService.DB_ID,
          tableId: RatingsService.TABLE_ID,
          rowId,
          data,
          transactionId: tx.$id,
        });
      else
        await this.tablesDB.deleteRow({
          databaseId: RatingsService.DB_ID,
          tableId: RatingsService.TABLE_ID,
          rowId,
          transactionId: tx.$id,
        });
      await this.outbox.enqueue(tx.$id, {
        type: 'SOCIAL_TIMELINE',
        payload: { table: 'ratings', row: { ...row, $id: rowId }, action },
      });
      await this.outbox.enqueue(tx.$id, {
        type: 'D8_RATING_CHANGED',
        payload: { profileId },
      });
      await this.tablesDB.updateTransaction({
        transactionId: tx.$id,
        commit: true,
      });
      void this.outbox.processOutbox().catch(() => undefined);
      return row;
    } catch (error) {
      await this.tablesDB.updateTransaction({
        transactionId: tx.$id,
        rollback: true,
      });
      throw error;
    }
  }

  async voteRating(userId: string, ratingId: string, operation: 'up' | 'down') {
    const ratingResult = await this.tablesDB.listRows<any>({
      databaseId: RatingsService.DB_ID,
      tableId: RatingsService.TABLE_ID,
      queries: [Query.equal('$id', ratingId), Query.limit(1)],
    });
    const rating = ratingResult.rows[0];
    if (!rating) {
      throw new NotFoundException('Avaliação não encontrada');
    }

    const existingVoteResult = await this.tablesDB.listRows<any>({
      databaseId: RatingsService.DB_ID,
      tableId: 'rating_votes',
      queries: [
        Query.equal('rating', ratingId),
        Query.equal('userId', userId),
        Query.limit(1),
      ],
    });
    const existingVote = existingVoteResult.rows[0];

    let delta = 0;
    if (!existingVote) {
      delta = operation === 'up' ? 1 : -1;
      await this.tablesDB.createRow({
        databaseId: RatingsService.DB_ID,
        tableId: 'rating_votes',
        rowId: ID.unique(),
        data: {
          type: operation,
          rating: ratingId,
          userId,
        },
      });
    } else if (existingVote.type === operation) {
      delta = operation === 'up' ? -1 : 1;
      await this.tablesDB.deleteRow({
        databaseId: RatingsService.DB_ID,
        tableId: 'rating_votes',
        rowId: existingVote.$id,
      });
    } else {
      delta = operation === 'up' ? 2 : -2;
      await this.tablesDB.updateRow({
        databaseId: RatingsService.DB_ID,
        tableId: 'rating_votes',
        rowId: existingVote.$id,
        data: {
          type: operation,
        },
      });
    }

    const newVoteCount = (rating.voteCount || 0) + delta;
    await this.tablesDB.updateRow({
      databaseId: RatingsService.DB_ID,
      tableId: RatingsService.TABLE_ID,
      rowId: ratingId,
      data: {
        voteCount: newVoteCount,
      },
    });

    // Voto a favor que passou a valer (novo ou trocado): avisa o autor pelo
    // outbox. O voto já foi gravado; falhar aqui só perde o aviso.
    const upvoteNow =
      operation === 'up' && (!existingVote || existingVote.type !== 'up');
    if (upvoteNow) await this.notifyReviewUpvote(userId, ratingId);

    return { success: true, delta, operation, newVoteCount };
  }

  private async notifyReviewUpvote(userId: string, ratingId: string) {
    try {
      const voter = await this.getProfileByUserId(userId);
      await this.outbox.enqueueImmediate(
        socialNotificationEvent({
          type: REVIEW_VOTE_NOTIFICATION,
          actorProfileId: voter.$id,
          entityId: ratingId,
        }),
      );
    } catch (error) {
      this.logger.warn(
        `Aviso de voto na review ${ratingId} não enfileirado: ${String(error)}`,
      );
    }
  }
}

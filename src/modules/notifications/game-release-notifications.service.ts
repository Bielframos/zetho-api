import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Models, Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { TransactionService } from 'src/infra/appwrite/transaction.service';
import { OutboxService } from 'src/infra/events/outbox.service';
import {
  GAME_RELEASE_NOTIFICATION,
  NOTIFICATION_RECEIPTS_TABLE,
  NOTIFICATIONS_DB_ID,
  stableNotificationId,
} from './notification-kinds';
import { isNotificationAllowed } from './notification-preferences';
import { NotificationPublisher } from './notification-publisher.service';

/** Evento do outbox: avisar, em lotes, quem esperava um jogo lançado. */
export const GAME_RELEASE_EVENT = 'NOTIFICATION_GAME_RELEASE';
/** Horário da rotina diária (fuso de São Paulo). */
export const GAME_RELEASE_CRON = '0 10 * * *';

export type GameReleasePayload = {
  gameId: string;
  /** Último registro já percorrido (lotes seguintes do mesmo jogo). */
  cursor?: string | null;
};

type Game = Models.Row & {
  name?: string;
  slug?: string;
  releaseDate?: string | null;
};
type ReadEntry = Models.Row & {
  ownerFingerprint: string;
  status?: string | null;
  hyped?: boolean | null;
};
type Profile = Models.Row & {
  fingerprint?: string;
  gamertag?: string;
  deletedAt?: string | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Aviso de lançamento para quem tem o jogo na lista de desejos ou deu hype.
 *
 * Uma rotina diária procura jogos cuja data de lançamento do catálogo caiu nos
 * últimos {@link GameReleaseNotificationsService.LOOKBACK_MS} (tolera um dia
 * sem execução) e enfileira um evento por jogo, com marcador próprio na mesma
 * transação: o mesmo jogo nunca é enfileirado duas vezes. A entrega percorre
 * os interessados em lotes, e cada pessoa tem um marcador por jogo, então
 * retry, duas instâncias ou a pessoa apagando o aviso não geram um segundo.
 */
@Injectable()
export class GameReleaseNotificationsService {
  static readonly LOOKBACK_MS = 3 * DAY_MS;
  static readonly GAMES_PER_RUN = 100;
  static readonly ENTRIES_PER_BATCH = 100;

  private readonly logger = new Logger(GameReleaseNotificationsService.name);
  private running = false;

  constructor(
    private readonly appwrite: Appwrite,
    private readonly transactions: TransactionService,
    private readonly outbox: OutboxService,
    private readonly publisher: NotificationPublisher,
  ) {}

  private get db() {
    return this.appwrite.tablesDB;
  }

  /** Sem parâmetros: o agendador chama o método com argumentos próprios. */
  @Cron(GAME_RELEASE_CRON, {
    name: 'game-release-notifications',
    timeZone: 'America/Sao_Paulo',
  })
  async scanReleases() {
    await this.queueReleasedGames(new Date());
  }

  /** Enfileira os jogos recém-lançados ainda não avisados. Devolve quantos. */
  async queueReleasedGames(now: Date): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let queued = 0;
    try {
      const games = await this.db.listRows<Game>({
        databaseId: NOTIFICATIONS_DB_ID,
        tableId: 'games',
        queries: [
          Query.lessThanEqual('releaseDate', now.toISOString()),
          Query.greaterThan(
            'releaseDate',
            new Date(
              now.getTime() - GameReleaseNotificationsService.LOOKBACK_MS,
            ).toISOString(),
          ),
          Query.orderAsc('releaseDate'),
          Query.limit(GameReleaseNotificationsService.GAMES_PER_RUN),
        ],
      });
      for (const game of games.rows) {
        if (await this.queueGame(game.$id)) queued += 1;
      }
    } catch (error) {
      this.logger.error('Falha ao procurar jogos lançados', error);
    } finally {
      this.running = false;
    }
    if (queued) void this.outbox.processOutbox().catch(() => undefined);
    return queued;
  }

  private async queueGame(gameId: string): Promise<boolean> {
    try {
      await this.transactions.runInTransaction(async ({ txId }) => {
        await this.db.createRow({
          databaseId: NOTIFICATIONS_DB_ID,
          tableId: NOTIFICATION_RECEIPTS_TABLE,
          rowId: stableNotificationId('game-release-scan', gameId),
          data: { kind: 'game_release_scan', entityId: gameId },
          transactionId: txId,
        });
        await this.outbox.enqueue(txId, {
          type: GAME_RELEASE_EVENT,
          payload: { gameId } satisfies GameReleasePayload,
        });
      });
      return true;
    } catch (error) {
      if ((error as { code?: number }).code === 409) return false;
      this.logger.error(`Falha ao enfileirar lançamento de ${gameId}`, error);
      return false;
    }
  }

  /** Handler do outbox: avisa um lote e agenda o próximo, se houver. */
  async deliverRelease(
    payload: GameReleasePayload,
    now = new Date(),
  ): Promise<number> {
    if (!payload?.gameId) return 0;
    const game = await this.optionalRow<Game>('games', payload.gameId);
    // Adiado ou removido depois de enfileirado: nada a avisar agora.
    if (
      !game?.releaseDate ||
      new Date(game.releaseDate).getTime() > now.getTime()
    )
      return 0;

    const entries = await this.db.listRows<ReadEntry>({
      databaseId: NOTIFICATIONS_DB_ID,
      tableId: 'z_entries_read',
      queries: [
        Query.equal('gameId', game.$id),
        Query.or([
          Query.equal('status', 'wishlist'),
          Query.equal('hyped', true),
        ]),
        Query.orderAsc('$id'),
        ...(payload.cursor ? [Query.cursorAfter(payload.cursor)] : []),
        Query.limit(GameReleaseNotificationsService.ENTRIES_PER_BATCH),
      ],
    });
    const profiles = await this.profilesByFingerprint(
      entries.rows.map((entry) => entry.ownerFingerprint),
    );

    let notified = 0;
    for (const entry of entries.rows) {
      const profile = profiles.get(entry.ownerFingerprint);
      if (!profile || profile.deletedAt) continue;
      if (await this.notify(game, entry, profile)) notified += 1;
    }

    const last = entries.rows.at(-1);
    if (
      last &&
      entries.rows.length === GameReleaseNotificationsService.ENTRIES_PER_BATCH
    ) {
      await this.outbox.enqueueImmediate({
        type: GAME_RELEASE_EVENT,
        payload: { gameId: game.$id, cursor: last.$id },
      });
    }
    return notified;
  }

  /** Preferência do destinatário: categoria Lançamentos, canal no app. */
  private allowsInApp(profile: Profile) {
    return isNotificationAllowed(this.db, profile.$id, 'releases', 'inApp');
  }

  private async notify(game: Game, entry: ReadEntry, profile: Profile) {
    if (!(await this.allowsInApp(profile))) return false;
    const receiptId = stableNotificationId(
      'game-release',
      game.$id,
      profile.$id,
    );
    if (await this.optionalRow(NOTIFICATION_RECEIPTS_TABLE, receiptId))
      return false;

    const name = game.name?.trim() || 'Um jogo que você esperava';
    try {
      await this.publisher.publish(
        {
          recipientProfileId: profile.$id,
          // Aviso do sistema: o "remetente" é a própria pessoa.
          senderProfileId: profile.$id,
          type: GAME_RELEASE_NOTIFICATION,
          title: `${name} foi lançado`,
          body:
            entry.status === 'wishlist'
              ? 'Estava na sua lista de desejos. Já dá para jogar!'
              : 'Você deu hype neste jogo. Já dá para jogar!',
          entityId: game.$id,
          targetUrl: game.slug
            ? `/jogo/${encodeURIComponent(game.slug)}`
            : null,
        },
        {
          rowId: stableNotificationId(
            'game-release-notification',
            game.$id,
            profile.$id,
          ),
        },
      );
    } catch (error) {
      if ((error as { code?: number }).code !== 409) throw error;
    }
    try {
      await this.db.createRow({
        databaseId: NOTIFICATIONS_DB_ID,
        tableId: NOTIFICATION_RECEIPTS_TABLE,
        rowId: receiptId,
        data: {
          kind: GAME_RELEASE_NOTIFICATION,
          recipientProfileId: profile.$id,
          entityId: game.$id,
        },
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 409) throw error;
    }
    return true;
  }

  private async profilesByFingerprint(fingerprints: string[]) {
    const unique = [...new Set(fingerprints.filter(Boolean))];
    if (!unique.length) return new Map<string, Profile>();
    const result = await this.db.listRows<Profile>({
      databaseId: NOTIFICATIONS_DB_ID,
      tableId: 'user_profiles',
      queries: [
        Query.equal('fingerprint', unique),
        Query.limit(unique.length),
      ],
    });
    return new Map(
      result.rows
        .filter((profile) => profile.fingerprint)
        .map((profile) => [profile.fingerprint!, profile]),
    );
  }

  private async optionalRow<T extends Models.Row>(
    tableId: string,
    rowId: string,
  ): Promise<T | null> {
    try {
      return await this.db.getRow<T>({
        databaseId: NOTIFICATIONS_DB_ID,
        tableId,
        rowId,
      });
    } catch (error) {
      if ((error as { code?: number }).code === 404) return null;
      throw error;
    }
  }
}

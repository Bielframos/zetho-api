import { Injectable, Logger } from '@nestjs/common';
import { Models, Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import type { Notifications } from 'src/infra/appwrite/appwrite';
import { UserBlocksService } from '../safety/user-blocks.service';
import {
  ENTRY_LIKE_NOTIFICATION,
  LIST_LIKE_NOTIFICATION,
  NEW_FOLLOWER_NOTIFICATION,
  NOTIFICATION_RECEIPTS_TABLE,
  NOTIFICATIONS_DB_ID,
  NOTIFICATIONS_TABLE,
  REVIEW_VOTE_NOTIFICATION,
  SOCIAL_NOTIFICATION_TYPES,
  SocialNotificationType,
  stableNotificationId,
} from './notification-kinds';
import { isNotificationTypeAllowed } from './notification-preferences';
import { NotificationPublisher } from './notification-publisher.service';
import type { SocialNotificationPayload } from './social-notifications';

type Profile = Models.Row & {
  userId?: string;
  gamertag?: string;
  fingerprint?: string;
};

type ResolvedTarget = {
  recipient: Profile;
  /** A ação ainda vale no momento da entrega (não desfeita). */
  active: boolean;
  /** Texto de contexto: jogo, lista ou review. */
  context: string;
  targetUrl(count: number): string | null;
};

export type SocialDeliveryResult =
  | 'created'
  | 'grouped'
  | 'self'
  | 'inactive'
  | 'blocked'
  | 'muted'
  | 'duplicate'
  | 'unresolved';

const path = (...segments: string[]) =>
  '/' + segments.map((segment) => encodeURIComponent(segment)).join('/');

/**
 * Entrega dos avisos sociais: novo seguidor, curtida em registro, curtida em
 * lista e voto a favor de review.
 *
 * Roda dentro do handler do outbox, que processa um evento por vez; por isso
 * o agrupamento ("Fulano e mais 3 curtiram") não disputa com outra entrega.
 * Regras: nunca avisa a própria ação nem entre perfis bloqueados; cada pessoa
 * gera no máximo um aviso por motivo (curtir, descurtir e curtir de novo não
 * repete); enquanto o aviso do mesmo item não for lido, novas pessoas entram
 * no mesmo aviso em vez de criar outro.
 */
@Injectable()
export class SocialNotificationsService {
  private readonly logger = new Logger(SocialNotificationsService.name);

  constructor(
    private readonly appwrite: Appwrite,
    private readonly publisher: NotificationPublisher,
    private readonly blocks: UserBlocksService,
  ) {}

  private get db() {
    return this.appwrite.tablesDB;
  }

  async deliver(
    payload: SocialNotificationPayload,
  ): Promise<SocialDeliveryResult> {
    const { type, actorProfileId, entityId } = payload ?? ({} as any);
    if (
      !SOCIAL_NOTIFICATION_TYPES.includes(type) ||
      !actorProfileId ||
      !entityId
    )
      return 'unresolved';

    const actor = await this.profileById(actorProfileId);
    if (!actor?.gamertag) return 'unresolved';
    const target = await this.resolve(type, entityId, actor);
    if (!target) return 'unresolved';
    const { recipient } = target;
    if (recipient.$id === actor.$id) return 'self';
    if (!target.active) return 'inactive';
    if (await this.isBlocked(actor.$id, recipient.$id)) return 'blocked';
    if (!(await this.allowsInApp(recipient, type))) return 'muted';

    const receiptId = stableNotificationId(
      'social-receipt',
      type,
      entityId,
      actor.$id,
    );
    if (await this.optionalRow(NOTIFICATION_RECEIPTS_TABLE, receiptId))
      return 'duplicate';

    const group = await this.unreadGroup(recipient.$id, type, entityId);
    const rowId = stableNotificationId(
      'social-notification',
      type,
      entityId,
      actor.$id,
    );
    // Tentativa anterior deste mesmo evento já criou o aviso e falhou depois.
    const resumed = group?.$id === rowId;
    const previousCount = resumed ? 0 : (group?.actorCount ?? (group ? 1 : 0));
    const count = resumed ? (group?.actorCount ?? 1) : previousCount + 1;

    if (!resumed) {
      try {
        await this.publisher.publish(
          {
            recipientProfileId: recipient.$id,
            senderProfileId: actor.$id,
            type,
            entityId,
            title: this.title(type, actor.gamertag, count),
            body: this.body(type, count, target.context),
            targetUrl: target.targetUrl(count),
            actorCount: count,
          },
          { rowId },
        );
      } catch (error) {
        if ((error as { code?: number }).code !== 409) throw error;
      }
      // O aviso novo substitui o anterior do mesmo item: fica no topo da lista.
      if (group) await this.deleteQuietly(NOTIFICATIONS_TABLE, group.$id);
    }

    try {
      await this.db.createRow({
        databaseId: NOTIFICATIONS_DB_ID,
        tableId: NOTIFICATION_RECEIPTS_TABLE,
        rowId: receiptId,
        data: {
          kind: type,
          recipientProfileId: recipient.$id,
          entityId,
        },
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 409) throw error;
    }
    return count > 1 ? 'grouped' : 'created';
  }

  /**
   * Ponto único de checagem de bloqueio (SEG-3): não avisa entre perfis
   * bloqueados em nenhum sentido. Consulta direta, sem cache.
   */
  private isBlocked(actorProfileId: string, recipientProfileId: string) {
    return this.blocks.isBlockedBetween(actorProfileId, recipientProfileId);
  }

  /** Preferência do destinatário: categoria Social, canal no app. */
  private allowsInApp(recipient: Profile, type: SocialNotificationType) {
    return isNotificationTypeAllowed(this.db, recipient.$id, type, 'inApp');
  }

  private async resolve(
    type: SocialNotificationType,
    entityId: string,
    actor: Profile,
  ): Promise<ResolvedTarget | null> {
    switch (type) {
      case NEW_FOLLOWER_NOTIFICATION: {
        const recipient = await this.profileById(entityId);
        if (!recipient?.gamertag) return null;
        const connection = await this.first('connections', [
          Query.equal('requesterProfileId', actor.$id),
          Query.equal('targetProfileId', recipient.$id),
        ]);
        return {
          recipient,
          active: !!connection,
          context: '',
          targetUrl: (count) =>
            count > 1
              ? path('player', recipient.gamertag!, 'conexoes')
              : path('player', actor.gamertag!),
        };
      }
      case ENTRY_LIKE_NOTIFICATION: {
        const entry = await this.optionalRow<
          Models.Row & { ownerFingerprint?: string; gameId?: string }
        >('z_entries', entityId);
        if (!entry?.ownerFingerprint) return null;
        const [recipient, game, like] = await Promise.all([
          this.profileByFingerprint(entry.ownerFingerprint),
          this.game(entry.gameId),
          this.first('z_entry_likes', [
            Query.equal('entryId', entityId),
            Query.equal('profileId', actor.$id),
          ]),
        ]);
        if (!recipient?.gamertag) return null;
        return {
          recipient,
          active: !!like,
          context: game?.name ?? '',
          targetUrl: () => (game?.slug ? path('jogo', game.slug) : null),
        };
      }
      case LIST_LIKE_NOTIFICATION: {
        const list = await this.optionalRow<
          Models.Row & { ownerFingerprint?: string; title?: string; slug?: string }
        >('lists', entityId);
        if (!list?.ownerFingerprint) return null;
        const [recipient, like] = await Promise.all([
          this.profileByFingerprint(list.ownerFingerprint),
          this.first('list_likes', [
            Query.equal('listId', entityId),
            Query.equal('profileId', actor.$id),
          ]),
        ]);
        if (!recipient?.gamertag) return null;
        return {
          recipient,
          active: !!like,
          context: list.title ?? '',
          targetUrl: () =>
            list.slug
              ? path('player', recipient.gamertag!, 'listas', list.slug)
              : path('player', recipient.gamertag!, 'listas'),
        };
      }
      case REVIEW_VOTE_NOTIFICATION: {
        const rating = await this.optionalRow<
          Models.Row & { ownerFingerprint?: string; gameId?: string }
        >('ratings', entityId);
        if (!rating?.ownerFingerprint || !actor.userId) return null;
        const [recipient, game, vote] = await Promise.all([
          this.profileByFingerprint(rating.ownerFingerprint),
          this.game(rating.gameId),
          this.first('rating_votes', [
            Query.equal('rating', entityId),
            Query.equal('userId', actor.userId),
          ]),
        ]);
        if (!recipient?.gamertag) return null;
        return {
          recipient,
          active: vote?.type === 'up',
          context: game?.name ? `Review de ${game.name}` : '',
          targetUrl: () => path('player', recipient.gamertag!, 'reviews'),
        };
      }
    }
  }

  private title(type: SocialNotificationType, actor: string, count: number) {
    const others = count - 1;
    const who =
      others > 0
        ? `${actor} e mais ${others} ${others === 1 ? 'pessoa' : 'pessoas'}`
        : actor;
    const many = others > 0;
    switch (type) {
      case NEW_FOLLOWER_NOTIFICATION:
        return `${who} ${many ? 'começaram' : 'começou'} a seguir você`;
      case ENTRY_LIKE_NOTIFICATION:
        return `${who} ${many ? 'curtiram' : 'curtiu'} seu registro`;
      case LIST_LIKE_NOTIFICATION:
        return `${who} ${many ? 'curtiram' : 'curtiu'} sua lista`;
      case REVIEW_VOTE_NOTIFICATION:
        return `${who} ${many ? 'votaram' : 'votou'} a favor da sua review`;
    }
  }

  private body(type: SocialNotificationType, count: number, context: string) {
    if (type === NEW_FOLLOWER_NOTIFICATION)
      return count > 1
        ? 'Veja quem começou a acompanhar seus jogos.'
        : 'Veja o perfil e, se quiser, siga de volta.';
    return context || 'Veja no Zetho.';
  }

  private async unreadGroup(
    recipientProfileId: string,
    type: SocialNotificationType,
    entityId: string,
  ) {
    const result = await this.db.listRows<
      Notifications & { actorCount?: number | null }
    >({
      databaseId: NOTIFICATIONS_DB_ID,
      tableId: NOTIFICATIONS_TABLE,
      queries: [
        Query.equal('recipientProfileId', recipientProfileId),
        Query.equal('type', type),
        Query.equal('entityId', entityId),
        Query.equal('read', false),
        Query.orderDesc('$createdAt'),
        Query.limit(1),
      ],
    });
    return result.rows[0] ?? null;
  }

  private async first(tableId: string, queries: string[]) {
    const result = await this.db.listRows<any>({
      databaseId: NOTIFICATIONS_DB_ID,
      tableId,
      queries: [...queries, Query.limit(1)],
    });
    return result.rows[0] ?? null;
  }

  private async game(gameId?: string | null) {
    if (!gameId) return null;
    return this.optionalRow<Models.Row & { name?: string; slug?: string }>(
      'games',
      gameId,
    );
  }

  private profileById(profileId: string) {
    return this.optionalRow<Profile>('user_profiles', profileId);
  }

  private async profileByFingerprint(fingerprint: string) {
    return (await this.first('user_profiles', [
      Query.equal('fingerprint', fingerprint),
    ])) as Profile | null;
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

  private async deleteQuietly(tableId: string, rowId: string) {
    try {
      await this.db.deleteRow({
        databaseId: NOTIFICATIONS_DB_ID,
        tableId,
        rowId,
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 404) {
        this.logger.warn(
          `Aviso social anterior não removido (${rowId}): ${String(error)}`,
        );
      }
    }
  }
}

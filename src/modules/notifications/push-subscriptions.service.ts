import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Models, Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import type { UserProfiles } from 'src/infra/appwrite/appwrite';
import { NOTIFICATIONS_DB_ID, stableNotificationId } from './notification-kinds';
import { isWebPushConfigured } from './push-config';

export const PUSH_SUBSCRIPTIONS_TABLE = 'push_subscriptions';
/** Aparelhos por perfil; ao passar disso, os mais antigos saem. */
export const MAX_PUSH_DEVICES = 10;

export type PushSubscriptionRow = Models.Row & {
  profileId: string;
  userId: string | null;
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent: string | null;
};

/**
 * Serviços de push dos navegadores. O servidor faz requisições para o
 * endpoint da inscrição, então só aceitamos esses hosts (evita usar a API
 * para chamar endereços arbitrários).
 */
const PUSH_HOST_SUFFIXES = [
  '.googleapis.com', // Chrome, Edge (FCM), Android
  '.mozilla.com', // Firefox (autopush)
  '.notify.windows.com', // Edge antigo (WNS)
  '.push.apple.com', // Safari
];

export function isAllowedPushEndpoint(endpoint: string) {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    (url.port === '' || url.port === '443') &&
    PUSH_HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix))
  );
}

export const pushSubscriptionRowId = (endpoint: string) =>
  stableNotificationId('push-subscription', endpoint);

/** Inscrições de push por aparelho, sempre da própria sessão. */
@Injectable()
export class PushSubscriptionsService {
  constructor(private readonly appwrite: Appwrite) {}

  private get db() {
    return this.appwrite.tablesDB;
  }

  async subscribe(
    userId: string,
    input: { endpoint: string; keys: { p256dh: string; auth: string } },
    userAgent?: string,
  ) {
    if (!isWebPushConfigured())
      throw new ServiceUnavailableException(
        'Notificações push não estão disponíveis.',
      );
    if (!isAllowedPushEndpoint(input.endpoint))
      throw new BadRequestException('Endereço de push não suportado.');
    const profile = await this.profileByUserId(userId);
    const rowId = pushSubscriptionRowId(input.endpoint);
    // O mesmo aparelho pode trocar de conta: a inscrição passa para quem
    // está logado agora.
    const data = {
      profileId: profile.$id,
      userId,
      endpoint: input.endpoint,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      userAgent: userAgent ? userAgent.slice(0, 255) : null,
    };
    try {
      await this.db.updateRow({
        databaseId: NOTIFICATIONS_DB_ID,
        tableId: PUSH_SUBSCRIPTIONS_TABLE,
        rowId,
        data,
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 404) throw error;
      try {
        await this.db.createRow({
          databaseId: NOTIFICATIONS_DB_ID,
          tableId: PUSH_SUBSCRIPTIONS_TABLE,
          rowId,
          data,
        });
      } catch (createError) {
        if ((createError as { code?: number }).code !== 409) throw createError;
        await this.db.updateRow({
          databaseId: NOTIFICATIONS_DB_ID,
          tableId: PUSH_SUBSCRIPTIONS_TABLE,
          rowId,
          data,
        });
      }
    }
    await this.trimDevices(profile.$id, rowId);
    return { subscribed: true };
  }

  /** Cancela a inscrição deste aparelho; repetir ou cancelar alheia é inócuo. */
  async unsubscribe(userId: string, endpoint: string) {
    const profile = await this.profileByUserId(userId);
    const rowId = pushSubscriptionRowId(endpoint);
    const row = await this.optional(rowId);
    if (row && row.profileId === profile.$id) await this.remove(rowId);
    return { subscribed: false };
  }

  async forProfile(profileId: string) {
    const result = await this.db.listRows<PushSubscriptionRow>({
      databaseId: NOTIFICATIONS_DB_ID,
      tableId: PUSH_SUBSCRIPTIONS_TABLE,
      queries: [
        Query.equal('profileId', profileId),
        Query.limit(MAX_PUSH_DEVICES),
      ],
    });
    return result.rows;
  }

  async remove(rowId: string) {
    try {
      await this.db.deleteRow({
        databaseId: NOTIFICATIONS_DB_ID,
        tableId: PUSH_SUBSCRIPTIONS_TABLE,
        rowId,
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 404) throw error;
    }
  }

  private async trimDevices(profileId: string, keepRowId: string) {
    const result = await this.db.listRows<PushSubscriptionRow>({
      databaseId: NOTIFICATIONS_DB_ID,
      tableId: PUSH_SUBSCRIPTIONS_TABLE,
      queries: [
        Query.equal('profileId', profileId),
        Query.orderDesc('$updatedAt'),
        Query.limit(MAX_PUSH_DEVICES + 5),
      ],
    });
    const extra = result.rows
      .filter((row) => row.$id !== keepRowId)
      .slice(MAX_PUSH_DEVICES - 1);
    for (const row of extra) await this.remove(row.$id);
  }

  private async optional(rowId: string) {
    try {
      return await this.db.getRow<PushSubscriptionRow>({
        databaseId: NOTIFICATIONS_DB_ID,
        tableId: PUSH_SUBSCRIPTIONS_TABLE,
        rowId,
      });
    } catch (error) {
      if ((error as { code?: number }).code === 404) return null;
      throw error;
    }
  }

  private async profileByUserId(userId: string) {
    const result = await this.db.listRows<UserProfiles>({
      databaseId: NOTIFICATIONS_DB_ID,
      tableId: 'user_profiles',
      queries: [Query.equal('userId', userId), Query.limit(1)],
    });
    const profile = result.rows[0];
    if (!profile) throw new NotFoundException('Perfil não encontrado');
    return profile;
  }
}

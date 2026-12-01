import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import type { Notifications } from 'src/infra/appwrite/appwrite';
import {
  notificationCategory,
  NOTIFICATION_RECEIPTS_TABLE,
  NOTIFICATIONS_DB_ID,
  NOTIFICATIONS_TABLE,
  stableNotificationId,
} from './notification-kinds';
import { isNotificationTypeAllowed } from './notification-preferences';
import { readWebPushConfig } from './push-config';
import { PushSubscriptionsService } from './push-subscriptions.service';
import { WEB_PUSH_TRANSPORT, type WebPushTransport } from './push-transport';

/** Só avisos recentes viram push (o que ficou para trás fica no painel). */
export const PUSH_WINDOW_MS = 10 * 60 * 1000;
const PUSH_BATCH = 100;
const PUSH_TTL_SECONDS = 24 * 60 * 60;

const clip = (value: string | null | undefined, max: number) => {
  const text = (value ?? '').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

const isInternalPath = (value: string | null | undefined): value is string =>
  !!value && value.startsWith('/') && !value.startsWith('//');

/**
 * Conteúdo no formato que o service worker do Angular (ngsw) entende: ele
 * mostra `notification` e, no clique, navega para `onActionClick.default.url`
 * na aba aberta do app (ou abre uma).
 */
export function buildPushPayload(
  notification: Notifications & { actorCount?: number | null },
) {
  const url = isInternalPath(notification.targetUrl)
    ? notification.targetUrl
    : notification.type.startsWith('session_') && notification.entityId
      ? `/jogatina/${encodeURIComponent(notification.entityId)}`
      : '/feed';
  const grouped = (notification.actorCount ?? 1) > 1;
  return {
    notification: {
      title: clip(notification.title, 120) || 'Zetho',
      body: clip(notification.body, 240),
      icon: '/icons/zetho-icon-192x192.png',
      badge: '/icons/zetho-icon-maskable-192x192.png',
      lang: 'pt-BR',
      // Um aviso por item no aparelho: o agrupado substitui o anterior.
      tag: `${notification.type}:${notification.entityId ?? notification.$id}`,
      renotify: !grouped,
      timestamp: Date.parse(notification.$createdAt) || undefined,
      data: {
        notificationId: notification.$id,
        url,
        onActionClick: {
          default: { operation: 'navigateLastFocusedOrOpen', url },
        },
      },
    },
  };
}

/**
 * Envio de push a partir dos avisos do painel. Uma rotina por minuto (e um
 * disparo logo após cada aviso criado pelo publicador) lê os avisos recentes
 * e ainda não lidos, reivindica cada um com um marcador de id fixo — só uma
 * instância envia, e no máximo uma vez — e manda para os aparelhos inscritos
 * de quem permite push na categoria. Inscrições recusadas pelo serviço de push
 * como expiradas (404/410) são removidas. Sem chaves VAPID nada é lido nem
 * enviado.
 */
@Injectable()
export class PushNotificationsService implements OnModuleDestroy {
  private readonly logger = new Logger(PushNotificationsService.name);
  private running = false;
  private rerun = false;
  private kickTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly appwrite: Appwrite,
    private readonly subscriptions: PushSubscriptionsService,
    @Inject(WEB_PUSH_TRANSPORT) private readonly transport: WebPushTransport,
  ) {}

  private get db() {
    return this.appwrite.tablesDB;
  }

  onModuleDestroy() {
    clearTimeout(this.kickTimer);
  }

  /** Sem parâmetros: o agendador chama o método com argumentos próprios. */
  @Cron(CronExpression.EVERY_MINUTE, { name: 'push-notifications' })
  async dispatchPending() {
    await this.dispatch(new Date());
  }

  /** Pede um envio em breve (avisos acabaram de ser criados). */
  kick() {
    if (!readWebPushConfig() || this.kickTimer) return;
    this.kickTimer = setTimeout(() => {
      this.kickTimer = undefined;
      void this.dispatch(new Date());
    }, 1_000);
    this.kickTimer.unref?.();
  }

  /** Devolve quantos avisos foram enviados a pelo menos um aparelho. */
  async dispatch(now: Date): Promise<number> {
    const config = readWebPushConfig();
    if (!config) return 0;
    if (this.running) {
      this.rerun = true;
      return 0;
    }
    this.running = true;
    let sent = 0;
    try {
      const recent = await this.db.listRows<Notifications>({
        databaseId: NOTIFICATIONS_DB_ID,
        tableId: NOTIFICATIONS_TABLE,
        queries: [
          Query.greaterThan(
            '$createdAt',
            new Date(now.getTime() - PUSH_WINDOW_MS).toISOString(),
          ),
          Query.equal('read', false),
          Query.orderAsc('$createdAt'),
          Query.limit(PUSH_BATCH),
        ],
      });
      // Avisos do sistema (sem categoria, ex.: insígnia) ficam só no painel.
      const candidates = recent.rows.filter((row) =>
        notificationCategory(row.type),
      );
      if (!candidates.length) return 0;

      const claimed = await this.db.listRows({
        databaseId: NOTIFICATIONS_DB_ID,
        tableId: NOTIFICATION_RECEIPTS_TABLE,
        queries: [
          Query.equal('$id', candidates.map((row) => this.receiptId(row.$id))),
          Query.limit(candidates.length),
        ],
      });
      const done = new Set(claimed.rows.map((row) => row.$id));

      for (const notification of candidates) {
        if (done.has(this.receiptId(notification.$id))) continue;
        if (!(await this.claim(notification))) continue;
        try {
          if (await this.deliver(notification, config)) sent += 1;
        } catch (error) {
          this.logger.warn(
            `Push do aviso ${notification.$id} não enviado: ${String(error)}`,
          );
        }
      }
    } catch (error) {
      this.logger.error('Falha ao enviar notificações push', error);
    } finally {
      this.running = false;
      if (this.rerun) {
        this.rerun = false;
        void this.dispatch(new Date());
      }
    }
    return sent;
  }

  private receiptId(notificationId: string) {
    return stableNotificationId('push', notificationId);
  }

  /** Reivindicação atômica (id fixo): a outra instância recebe 409. */
  private async claim(notification: Notifications) {
    try {
      await this.db.createRow({
        databaseId: NOTIFICATIONS_DB_ID,
        tableId: NOTIFICATION_RECEIPTS_TABLE,
        rowId: this.receiptId(notification.$id),
        data: {
          kind: 'push',
          recipientProfileId: notification.recipientProfileId,
          entityId: notification.$id,
        },
      });
      return true;
    } catch (error) {
      if ((error as { code?: number }).code === 409) return false;
      throw error;
    }
  }

  private async deliver(
    notification: Notifications,
    config: NonNullable<ReturnType<typeof readWebPushConfig>>,
  ) {
    if (
      !(await isNotificationTypeAllowed(
        this.db,
        notification.recipientProfileId,
        notification.type,
        'push',
      ))
    )
      return false;
    const devices = await this.subscriptions.forProfile(
      notification.recipientProfileId,
    );
    if (!devices.length) return false;

    const payload = JSON.stringify(buildPushPayload(notification));
    let delivered = false;
    for (const device of devices) {
      try {
        await this.transport.send(
          {
            endpoint: device.endpoint,
            keys: { p256dh: device.p256dh, auth: device.auth },
          },
          payload,
          { vapid: config, ttlSeconds: PUSH_TTL_SECONDS },
        );
        delivered = true;
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) {
          // Inscrição expirada ou cancelada no navegador.
          await this.subscriptions.remove(device.$id);
        } else {
          this.logger.warn(
            `Push recusado (${status ?? 'sem status'}) para um aparelho de ${notification.recipientProfileId}`,
          );
        }
      }
    }
    return delivered;
  }
}

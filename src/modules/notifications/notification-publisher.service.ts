import { Injectable } from '@nestjs/common';
import { ID } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import type { Notifications } from 'src/infra/appwrite/appwrite';
import { NOTIFICATIONS_DB_ID, NOTIFICATIONS_TABLE } from './notification-kinds';
import { PushNotificationsService } from './push-notifications.service';

export type NotificationInput = {
  recipientProfileId: string;
  senderProfileId: string;
  type: string;
  title: string;
  body: string;
  entityId?: string | null;
  /** Caminho interno do app para onde o aviso leva (ex.: `/player/fulano`). */
  targetUrl?: string | null;
  /** Pessoas agrupadas no aviso ("Fulano e mais 3 curtiram"). */
  actorCount?: number | null;
};

const TITLE_MAX = 255;
const BODY_MAX = 1000;

const clip = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;

/**
 * Único ponto de escrita de avisos no painel do app para os tipos novos.
 * Com `rowId` determinístico, repetir a entrega falha com 409 em vez de
 * duplicar; quem chama decide se 409 é sucesso.
 */
@Injectable()
export class NotificationPublisher {
  constructor(
    private readonly appwrite: Appwrite,
    private readonly push: PushNotificationsService,
  ) {}

  async publish(
    input: NotificationInput,
    options: { rowId?: string; transactionId?: string } = {},
  ): Promise<Notifications> {
    const data: Record<string, unknown> = {
      recipientProfileId: input.recipientProfileId,
      senderProfileId: input.senderProfileId,
      type: input.type,
      title: clip(input.title, TITLE_MAX),
      body: clip(input.body || ' ', BODY_MAX),
      entityId: input.entityId ?? null,
      read: false,
    };
    // Colunas opcionais só entram quando usadas: quem já gravava avisos sem
    // elas continua compatível com instâncias ainda não provisionadas.
    if (input.targetUrl) data.targetUrl = input.targetUrl;
    if (input.actorCount && input.actorCount > 1)
      data.actorCount = input.actorCount;
    const row = await this.appwrite.tablesDB.createRow<Notifications>({
      databaseId: NOTIFICATIONS_DB_ID,
      tableId: NOTIFICATIONS_TABLE,
      rowId: options.rowId ?? ID.unique(),
      data: data as any,
      ...(options.transactionId
        ? { transactionId: options.transactionId }
        : {}),
    });
    // Push sai a partir do aviso gravado (com reivindicação própria); aqui só
    // antecipa o envio em vez de esperar a rotina do minuto.
    this.push.kick();
    return row;
  }
}

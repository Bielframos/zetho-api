import { Injectable } from '@nestjs/common';
import type { WebPushConfig } from './push-config';

/** Token do transporte de push; os testes trocam por um simulado. */
export const WEB_PUSH_TRANSPORT = Symbol('WEB_PUSH_TRANSPORT');

export type PushDeviceSubscription = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

export type PushSendOptions = {
  vapid: WebPushConfig;
  /** Segundos que o serviço de push guarda a mensagem se o aparelho estiver offline. */
  ttlSeconds: number;
  /** Agrupa mensagens no serviço de push (até 32 caracteres base64url). */
  topic?: string;
};

export interface WebPushTransport {
  /**
   * Envia uma mensagem. Rejeita com `statusCode` quando o serviço de push
   * recusa (404/410 = inscrição expirada).
   */
  send(
    subscription: PushDeviceSubscription,
    payload: string,
    options: PushSendOptions,
  ): Promise<{ statusCode: number }>;
}

/**
 * Transporte real (`web-push`). A biblioteca é ESM e só é carregada no
 * primeiro envio, então nada dela roda em testes nem sem chaves VAPID.
 */
@Injectable()
export class LibraryWebPushTransport implements WebPushTransport {
  private library?: Promise<typeof import('web-push')>;

  async send(
    subscription: PushDeviceSubscription,
    payload: string,
    options: PushSendOptions,
  ) {
    this.library ??= import('web-push');
    const { sendNotification } = await this.library;
    const result = await sendNotification(subscription, payload, {
      vapidDetails: options.vapid,
      TTL: options.ttlSeconds,
      urgency: 'normal',
      timeout: 10_000,
      ...(options.topic ? { topic: options.topic } : {}),
    });
    return { statusCode: result.statusCode };
  }
}

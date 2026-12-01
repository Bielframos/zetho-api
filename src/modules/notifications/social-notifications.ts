import type { OutboxEvent } from 'src/infra/events/outbox.service';
import type { SocialNotificationType } from './notification-kinds';

/** Evento do outbox que entrega um aviso social. Handler único em NotificationsModule. */
export const SOCIAL_NOTIFICATION_EVENT = 'NOTIFICATION_SOCIAL';

export type SocialNotificationPayload = {
  type: SocialNotificationType;
  /** Perfil de quem agiu (seguiu, curtiu, votou). */
  actorProfileId: string;
  /**
   * O que recebeu a ação: perfil seguido, registro (`z_entries`), lista ou
   * review (`ratings`). O destinatário é sempre o dono, resolvido na entrega.
   */
  entityId: string;
};

/**
 * Monta o evento para `OutboxService.enqueue`/`enqueueImmediate`. Os
 * produtores só enfileiram ações positivas (seguir, curtir, votar a favor);
 * a entrega confere de novo se a ação ainda vale, quem é o dono, bloqueio e
 * preferências.
 */
export function socialNotificationEvent(
  payload: SocialNotificationPayload,
): OutboxEvent {
  return { type: SOCIAL_NOTIFICATION_EVENT, payload };
}

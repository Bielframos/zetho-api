import crypto from 'node:crypto';

export const NOTIFICATIONS_DB_ID = 'app';
export const NOTIFICATIONS_TABLE = 'notifications';
/**
 * Marcadores duráveis de "já avisei": um por pessoa e motivo, com id
 * determinístico. Sobrevivem à exclusão da notificação pelo destinatário, ao
 * agrupamento e ao retry do outbox.
 */
export const NOTIFICATION_RECEIPTS_TABLE = 'notification_receipts';

/** Avisos sociais (NOT-1). */
export const NEW_FOLLOWER_NOTIFICATION = 'new_follower';
export const ENTRY_LIKE_NOTIFICATION = 'entry_like';
export const LIST_LIKE_NOTIFICATION = 'list_like';
export const REVIEW_VOTE_NOTIFICATION = 'review_vote';
export const SOCIAL_NOTIFICATION_TYPES = [
  NEW_FOLLOWER_NOTIFICATION,
  ENTRY_LIKE_NOTIFICATION,
  LIST_LIKE_NOTIFICATION,
  REVIEW_VOTE_NOTIFICATION,
] as const;
export type SocialNotificationType = (typeof SOCIAL_NOTIFICATION_TYPES)[number];

/** Lançamento de um jogo da lista de desejos ou com hype (NOT-2). */
export const GAME_RELEASE_NOTIFICATION = 'game_release';

/**
 * Categorias que a pessoa controla em Minha conta. Cada tipo gravado na
 * tabela `notifications` pertence a exatamente uma.
 */
export const NOTIFICATION_CATEGORIES = [
  'social',
  'sessions',
  'releases',
  'news',
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export const NOTIFICATION_CHANNELS = ['inApp', 'email', 'push'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

const CATEGORY_BY_TYPE: Record<string, NotificationCategory> = {
  [NEW_FOLLOWER_NOTIFICATION]: 'social',
  [ENTRY_LIKE_NOTIFICATION]: 'social',
  [LIST_LIKE_NOTIFICATION]: 'social',
  [REVIEW_VOTE_NOTIFICATION]: 'social',
  entry_comment: 'social',
  game_comment: 'social',
  session_invite: 'sessions',
  session_rsvp: 'sessions',
  session_reminder: 'sessions',
  session_update: 'sessions',
  [GAME_RELEASE_NOTIFICATION]: 'releases',
};

/**
 * Categoria de um tipo de notificação; `null` para avisos do sistema que não
 * dependem de preferência (ex.: insígnia desbloqueada).
 */
export function notificationCategory(type: string): NotificationCategory | null {
  return CATEGORY_BY_TYPE[type] ?? null;
}

/**
 * Avisos que pedem uma resposta (convite de Jogatina): sempre chegam ao
 * painel do app, mesmo com a categoria desligada, para não travar o convite.
 */
export function isActionableNotification(type: string) {
  return type === 'session_invite';
}

/** Id determinístico (32 hex) para idempotência de linhas de notificação. */
export function stableNotificationId(...parts: string[]) {
  return crypto
    .createHash('sha256')
    .update(parts.join(':'))
    .digest('hex')
    .slice(0, 32);
}

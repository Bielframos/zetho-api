import { Logger } from '@nestjs/common';
import type { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import type { NotificationPreferencesRow } from 'src/infra/appwrite/appwrite';
import {
  isActionableNotification,
  notificationCategory,
  NOTIFICATIONS_DB_ID,
  type NotificationCategory,
  type NotificationChannel,
} from './notification-kinds';

/** Uma linha por perfil (`$id` = id do perfil); sem linha, vale o padrão. */
export const NOTIFICATION_PREFERENCES_TABLE = 'notification_preferences';

/**
 * Canais que existem em cada categoria. Notícias só saem por e-mail (para
 * quem ativou o sino do jogo); lançamentos não mandam e-mail nesta versão.
 */
export const PREFERENCE_CHANNELS = {
  social: ['inApp', 'email', 'push'],
  sessions: ['inApp', 'email', 'push'],
  releases: ['inApp', 'push'],
  news: ['email'],
} as const satisfies Record<NotificationCategory, readonly NotificationChannel[]>;

export type NotificationPreferences = {
  [C in NotificationCategory]: {
    [K in (typeof PREFERENCE_CHANNELS)[C][number]]: boolean;
  };
};

/**
 * Padrão: tudo ligado, que é o comportamento de antes das preferências. Push
 * só chega a quem ainda ativa o aparelho explicitamente.
 */
export function defaultNotificationPreferences(): NotificationPreferences {
  return {
    social: { inApp: true, email: true, push: true },
    sessions: { inApp: true, email: true, push: true },
    releases: { inApp: true, push: true },
    news: { email: true },
  };
}

const capitalize = (value: string) =>
  value.charAt(0).toUpperCase() + value.slice(1);

/** Coluna booleana da tabela: `socialInApp`, `sessionsEmail`, `newsEmail`… */
export function preferenceColumn(
  category: NotificationCategory,
  channel: NotificationChannel,
) {
  return `${category}${capitalize(channel)}` as keyof NotificationPreferencesRow;
}

export function hasPreferenceChannel(
  category: NotificationCategory,
  channel: NotificationChannel,
) {
  return (PREFERENCE_CHANNELS[category] as readonly string[]).includes(channel);
}

export function preferencesFromRow(
  row: Partial<NotificationPreferencesRow> | null | undefined,
): NotificationPreferences {
  const preferences = defaultNotificationPreferences();
  if (!row) return preferences;
  for (const category of Object.keys(PREFERENCE_CHANNELS) as NotificationCategory[]) {
    for (const channel of PREFERENCE_CHANNELS[category]) {
      const value = row[preferenceColumn(category, channel)];
      // Coluna vazia (linha antiga ou canal novo) mantém o padrão.
      if (typeof value === 'boolean')
        (preferences[category] as Record<string, boolean>)[channel] = value;
    }
  }
  return preferences;
}

const logger = new Logger('NotificationPreferences');

/**
 * Lê as preferências de um perfil. Sem linha, devolve o padrão. Se a leitura
 * falhar por outro motivo, também devolve o padrão (o aviso segue como antes
 * das preferências) e registra o erro.
 */
export async function loadNotificationPreferences(
  tablesDB: Appwrite['tablesDB'],
  profileId: string | null | undefined,
): Promise<NotificationPreferences> {
  if (!profileId) return defaultNotificationPreferences();
  try {
    const row = await tablesDB.getRow<NotificationPreferencesRow>({
      databaseId: NOTIFICATIONS_DB_ID,
      tableId: NOTIFICATION_PREFERENCES_TABLE,
      rowId: profileId,
    });
    return preferencesFromRow(row);
  } catch (error) {
    if ((error as { code?: number })?.code !== 404)
      logger.warn(
        `Preferências de ${profileId} indisponíveis; usando o padrão: ${String(error)}`,
      );
    return defaultNotificationPreferences();
  }
}

/**
 * Checagem única usada por todos os pontos de envio (no app, e-mail, push).
 * Canais que não existem na categoria valem como ligados, para não esconder
 * nada que já era enviado antes.
 */
export async function isNotificationAllowed(
  tablesDB: Appwrite['tablesDB'],
  profileId: string | null | undefined,
  category: NotificationCategory,
  channel: NotificationChannel,
): Promise<boolean> {
  if (!hasPreferenceChannel(category, channel)) return true;
  const preferences = await loadNotificationPreferences(tablesDB, profileId);
  return (preferences[category] as Record<string, boolean>)[channel] !== false;
}

/**
 * Atalho por tipo de notificação. Avisos do sistema (sem categoria) e
 * convites que pedem resposta no painel não dependem de preferência no app.
 */
export async function isNotificationTypeAllowed(
  tablesDB: Appwrite['tablesDB'],
  profileId: string | null | undefined,
  type: string,
  channel: NotificationChannel,
): Promise<boolean> {
  const category = notificationCategory(type);
  if (!category) return true;
  if (channel === 'inApp' && isActionableNotification(type)) return true;
  return isNotificationAllowed(tablesDB, profileId, category, channel);
}

import { Injectable, NotFoundException } from '@nestjs/common';
import { Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import type {
  NotificationPreferencesRow,
  UserProfiles,
} from 'src/infra/appwrite/appwrite';
import {
  NOTIFICATIONS_DB_ID,
  type NotificationCategory,
  type NotificationChannel,
} from './notification-kinds';
import {
  isNotificationAllowed,
  loadNotificationPreferences,
  NOTIFICATION_PREFERENCES_TABLE,
  NotificationPreferences,
  PREFERENCE_CHANNELS,
  preferenceColumn,
  preferencesFromRow,
} from './notification-preferences';
import type { UpdateNotificationPreferencesDto } from './notification-preferences.dto';
import { isWebPushConfigured } from './push-config';

export type NotificationPreferencesView = {
  preferences: NotificationPreferences;
  /** Canais existentes por categoria, para a tela montar os controles. */
  channels: typeof PREFERENCE_CHANNELS;
  /** A instância tem chaves de push configuradas. */
  pushAvailable: boolean;
};

/**
 * Preferências por categoria e canal, sempre da própria sessão. A escrita é
 * só pela API (a tabela não tem permissão de cliente).
 */
@Injectable()
export class NotificationPreferencesService {
  constructor(private readonly appwrite: Appwrite) {}

  private get db() {
    return this.appwrite.tablesDB;
  }

  async get(userId: string): Promise<NotificationPreferencesView> {
    const profile = await this.profileByUserId(userId);
    return this.view(await loadNotificationPreferences(this.db, profile.$id));
  }

  async update(
    userId: string,
    input: UpdateNotificationPreferencesDto,
  ): Promise<NotificationPreferencesView> {
    const profile = await this.profileByUserId(userId);
    const changes: Record<string, boolean> = {};
    for (const category of Object.keys(
      PREFERENCE_CHANNELS,
    ) as NotificationCategory[]) {
      const values = input?.[category] as Record<string, unknown> | undefined;
      if (!values) continue;
      for (const channel of PREFERENCE_CHANNELS[category]) {
        if (typeof values[channel] === 'boolean')
          changes[preferenceColumn(category, channel)] = values[channel];
      }
    }
    if (!Object.keys(changes).length) return this.get(userId);

    const data = { ...changes, userId };
    let row: NotificationPreferencesRow;
    try {
      row = await this.db.updateRow<NotificationPreferencesRow>({
        databaseId: NOTIFICATIONS_DB_ID,
        tableId: NOTIFICATION_PREFERENCES_TABLE,
        rowId: profile.$id,
        data,
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 404) throw error;
      try {
        row = await this.db.createRow<NotificationPreferencesRow>({
          databaseId: NOTIFICATIONS_DB_ID,
          tableId: NOTIFICATION_PREFERENCES_TABLE,
          rowId: profile.$id,
          data: data as any,
        });
      } catch (createError) {
        // Duas abas salvando ao mesmo tempo: a outra criou primeiro.
        if ((createError as { code?: number }).code !== 409) throw createError;
        row = await this.db.updateRow<NotificationPreferencesRow>({
          databaseId: NOTIFICATIONS_DB_ID,
          tableId: NOTIFICATION_PREFERENCES_TABLE,
          rowId: profile.$id,
          data,
        });
      }
    }
    return this.view(preferencesFromRow(row));
  }

  allows(
    profileId: string,
    category: NotificationCategory,
    channel: NotificationChannel,
  ) {
    return isNotificationAllowed(this.db, profileId, category, channel);
  }

  private view(preferences: NotificationPreferences): NotificationPreferencesView {
    return {
      preferences,
      channels: PREFERENCE_CHANNELS,
      pushAvailable: isWebPushConfigured(),
    };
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

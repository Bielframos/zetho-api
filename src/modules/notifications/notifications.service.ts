import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Cache } from 'cache-manager';
import { AppwriteException, Models, Query } from 'node-appwrite';
import type { NotificationPreferencesRow } from 'src/infra/appwrite/appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { EmailTemplateService } from './email-template.service';
import { EvolutionService } from './evolution.service';
import { ZETHO_WPP_CHANNEL } from './notifications.constants';
import { resolveFrontendOrigin } from 'src/common/utils/frontend-origin';
import { NOTIFICATIONS_DB_ID, stableNotificationId } from './notification-kinds';
import { NOTIFICATION_PREFERENCES_TABLE } from './notification-preferences';

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private static readonly WHATSAPP_DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
  private static readonly NEWS_BATCH_SIZE = 100;
  private static readonly NEWS_MAX_PAGES = 100;

  constructor(
    private readonly evolutionService: EvolutionService,
    private readonly appwrite: Appwrite,
    private readonly emailTemplateService: EmailTemplateService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  async sharePost({
    title,
    subtitle,
    mediaUrl,
    postUrl,
  }: {
    title: string;
    subtitle: string;
    postUrl: string;
    mediaUrl?: string;
  }) {
    if (
      !ZETHO_WPP_CHANNEL ||
      !process.env.EVOLUTION_ENDPOINT ||
      !process.env.EVOLUTION_INSTANCE_TOKEN
    ) {
      return;
    }
    // O handler do outbox pode reprocessar o mesmo evento (retry após falha em
    // outra etapa), então garantimos aqui que cada postUrl só gera uma
    // mensagem no WhatsApp.
    const dedupKey = `notifications:whatsapp-post:${postUrl}`;
    const alreadyShared = await this.cache.get<string>(dedupKey);
    if (alreadyShared) {
      this.logger.debug(
        `Post já compartilhado no WhatsApp anteriormente, envio ignorado: ${postUrl}`,
      );
      return;
    }

    const safeSubtitle = subtitle?.trim() || '';
    const caption = `*${title}*\n\n${safeSubtitle}\n\n${postUrl}`;

    try {
      this.logger.log(`Sharing post to WhatsApp channel: ${postUrl}`);

      if (mediaUrl) {
        await this.evolutionService.sendMediaMessage({
          to: ZETHO_WPP_CHANNEL,
          mediaUrl,
          message: caption,
          type: 'image',
        });
      } else {
        await this.evolutionService.sendTextMessage({
          to: ZETHO_WPP_CHANNEL,
          message: caption,
        });
      }

      await this.cache.set(
        dedupKey,
        '1',
        NotificationsService.WHATSAPP_DEDUP_TTL_MS,
      );
      this.logger.log(`Post shared successfully to WhatsApp: ${postUrl}`);
    } catch (error) {
      this.logger.error(
        `Failed to share post to WhatsApp: ${postUrl}`,
        error as Error,
      );
    }
  }

  async sendGameSubscriberEmails(payload: {
    postId: string;
    title: string;
    subtitle: string;
    slug: string;
    mediaUrl?: string;
    relatedGameIds: string[];
  }) {
    const errors: any[] = [];

    for (const gameId of payload.relatedGameIds) {
      const topicId = `game_${gameId}`;
      const messageId = `${payload.postId}_${gameId}`; // Idempotency by post + game

      try {
        // Get game name for email subject
        const game = await this.appwrite.tablesDB.getRow<
          Models.Row & { name: string }
        >({
          databaseId: 'app',
          tableId: 'games',
          rowId: gameId,
        });

        const emailSubject = `[Zetho] Novidade sobre ${game.name}!`;
        const emailContent = this.emailTemplateService.renderNewsPostEmail({
          gameName: game.name,
          title: payload.title,
          subtitle: payload.subtitle,
          mediaUrl: payload.mediaUrl,
          postUrl: this.getNewsPostUrl(payload.slug),
        });

        const audience = await this.newsAudience(topicId);
        if (audience.mode === 'topic') {
          // Send email to the game topic
          await this.appwrite.messaging.createEmail(
            messageId,
            emailSubject,
            emailContent,
            [topicId], // topics
            [],
            [],
            [],
            [],
            [],
            false,
            true,
          );
        } else {
          // Alguém desligou "Notícias por e-mail": envia só aos demais, em
          // lotes com id determinístico (retry não duplica o lote).
          for (
            let start = 0;
            start < audience.userIds.length;
            start += NotificationsService.NEWS_BATCH_SIZE
          ) {
            const batch = audience.userIds.slice(
              start,
              start + NotificationsService.NEWS_BATCH_SIZE,
            );
            try {
              await this.appwrite.messaging.createEmail(
                stableNotificationId('news', payload.postId, gameId, String(start)),
                emailSubject,
                emailContent,
                [],
                batch, // users
                [],
                [],
                [],
                [],
                false,
                true,
              );
            } catch (error) {
              if (!(error instanceof AppwriteException && error.code === 409))
                throw error;
            }
          }
        }
      } catch (error: unknown) {
        // Ignore duplicate ID conflicts (already sent)
        if (error instanceof AppwriteException && error.code === 409) {
          continue;
        }
        this.logger.error(`Failed to notify for topic ${topicId}:`, error);
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        errors.push({ gameId, error: errorMessage });
      }
    }

    if (errors.length > 0) {
      throw new Error(
        `Failed to send some subscriber emails: ${JSON.stringify(errors)}`,
      );
    }
  }

  /**
   * Quem recebe a notícia de um jogo: os inscritos no sino do jogo menos quem
   * desligou "Notícias por e-mail". Sem ninguém de fora, o envio segue para o
   * tópico, como antes das preferências.
   */
  private async newsAudience(
    topicId: string,
  ): Promise<{ mode: 'topic' } | { mode: 'users'; userIds: string[] }> {
    const userIds = new Set<string>();
    let cursor: string | undefined;
    try {
      for (let page = 0; page < NotificationsService.NEWS_MAX_PAGES; page++) {
        const result = await this.appwrite.messaging.listSubscribers({
          topicId,
          queries: [
            Query.limit(NotificationsService.NEWS_BATCH_SIZE),
            ...(cursor ? [Query.cursorAfter(cursor)] : []),
          ],
        });
        for (const subscriber of result.subscribers)
          if (subscriber.userId) userIds.add(subscriber.userId);
        if (result.subscribers.length < NotificationsService.NEWS_BATCH_SIZE)
          break;
        cursor = result.subscribers.at(-1)?.$id;
      }
    } catch (error) {
      // Tópico ainda inexistente: mantém o comportamento anterior.
      if (error instanceof AppwriteException && error.code === 404)
        return { mode: 'topic' };
      throw error;
    }
    if (!userIds.size) return { mode: 'topic' };

    const all = [...userIds];
    const optedOut = new Set<string>();
    for (
      let start = 0;
      start < all.length;
      start += NotificationsService.NEWS_BATCH_SIZE
    ) {
      const chunk = all.slice(start, start + NotificationsService.NEWS_BATCH_SIZE);
      const muted = await this.appwrite.tablesDB.listRows<NotificationPreferencesRow>({
        databaseId: NOTIFICATIONS_DB_ID,
        tableId: NOTIFICATION_PREFERENCES_TABLE,
        queries: [
          Query.equal('userId', chunk),
          Query.equal('newsEmail', false),
          Query.limit(chunk.length),
        ],
      });
      for (const row of muted.rows) if (row.userId) optedOut.add(row.userId);
    }
    if (!optedOut.size) return { mode: 'topic' };
    return { mode: 'users', userIds: all.filter((id) => !optedOut.has(id)) };
  }

  private getNewsPostUrl(slug: string) {
    return new URL(`/noticias/${slug}`, resolveFrontendOrigin()).toString();
  }
}

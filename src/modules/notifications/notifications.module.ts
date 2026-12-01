import { Module, OnModuleInit } from '@nestjs/common';
import { OutboxService } from 'src/infra/events/outbox.service';
import { UserBlocksModule } from '../safety/user-blocks.module';
import { EmailTemplateService } from './email-template.service';
import { EvolutionService } from './evolution.service';
import {
  GAME_RELEASE_EVENT,
  GameReleaseNotificationsService,
} from './game-release-notifications.service';
import { NotificationPreferencesController } from './notification-preferences.controller';
import { NotificationPreferencesService } from './notification-preferences.service';
import { NotificationPublisher } from './notification-publisher.service';
import { NotificationsService } from './notifications.service';
import { PushController } from './push.controller';
import { PushNotificationsService } from './push-notifications.service';
import { PushSubscriptionsService } from './push-subscriptions.service';
import { LibraryWebPushTransport, WEB_PUSH_TRANSPORT } from './push-transport';
import { SOCIAL_NOTIFICATION_EVENT } from './social-notifications';
import { SocialNotificationsService } from './social-notifications.service';

@Module({
  imports: [UserBlocksModule],
  controllers: [NotificationPreferencesController, PushController],
  providers: [
    EmailTemplateService,
    EvolutionService,
    NotificationsService,
    NotificationPublisher,
    SocialNotificationsService,
    GameReleaseNotificationsService,
    NotificationPreferencesService,
    PushSubscriptionsService,
    PushNotificationsService,
    { provide: WEB_PUSH_TRANSPORT, useClass: LibraryWebPushTransport },
  ],
  exports: [
    EmailTemplateService,
    NotificationsService,
    NotificationPublisher,
    NotificationPreferencesService,
  ],
})
export class NotificationsModule implements OnModuleInit {
  constructor(
    private readonly outbox: OutboxService,
    private readonly social: SocialNotificationsService,
    private readonly releases: GameReleaseNotificationsService,
  ) {}

  /**
   * Handlers únicos dos avisos social e de lançamento. Rotinas agendadas do
   * módulo, uma de cada: lançamentos (diária) e envio de push (por minuto).
   */
  onModuleInit() {
    this.outbox.registerHandler(SOCIAL_NOTIFICATION_EVENT, async (payload) => {
      await this.social.deliver(payload);
    });
    this.outbox.registerHandler(GAME_RELEASE_EVENT, async (payload) => {
      await this.releases.deliverRelease(payload);
    });
  }
}

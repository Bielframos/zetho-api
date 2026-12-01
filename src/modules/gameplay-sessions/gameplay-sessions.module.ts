import { Module } from '@nestjs/common';
import { AppwriteModule } from 'src/infra/appwrite/appwrite.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { UserBlocksModule } from '../safety/user-blocks.module';
import {
  GameplaySessionsController,
  NotificationsApiController,
} from './gameplay-sessions.controller';
import { GameplaySessionsService } from './gameplay-sessions.service';
import { GameplaySessionQueriesService } from './gameplay-session-queries.service';
import { GameplaySessionNotificationsService } from './gameplay-session-notifications.service';
import { GameplaySessionLifecycleService } from './gameplay-session-lifecycle.service';

@Module({
  imports: [AppwriteModule, NotificationsModule, UserBlocksModule],
  controllers: [GameplaySessionsController, NotificationsApiController],
  providers: [
    GameplaySessionsService,
    GameplaySessionQueriesService,
    GameplaySessionNotificationsService,
    GameplaySessionLifecycleService,
  ],
  exports: [GameplaySessionsService],
})
export class GameplaySessionsModule {}

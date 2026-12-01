import { Module } from '@nestjs/common';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import { TimelineService } from './timeline.service';
import { DashboardListsService } from './dashboard-lists.service';
import { DashboardEntrySocialService } from './dashboard-entry-social.service';
import { DashboardProfilesService } from './dashboard-profiles.service';
import { DashboardTrendingController } from './dashboard-trending.controller';
import { DashboardTrendingService } from './dashboard-trending.service';
import { UserBlocksModule } from 'src/modules/safety/user-blocks.module';

@Module({
  imports: [UserBlocksModule],
  controllers: [DashboardController, DashboardTrendingController],
  providers: [
    DashboardService,
    DashboardListsService,
    DashboardEntrySocialService,
    DashboardProfilesService,
    DashboardTrendingService,
    TimelineService,
  ],
  exports: [TimelineService, DashboardEntrySocialService],
})
export class DashboardModule {}

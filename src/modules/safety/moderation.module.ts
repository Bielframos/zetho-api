import { Module } from '@nestjs/common';
import { DashboardModule } from 'src/system/dashboard/dashboard.module';
import { ProfileModule } from '../profile/profile.module';
import { RatingsModule } from '../ratings/ratings.module';
import { SocialModule } from '../social/social.module';
import { ContentReportsService } from './content-reports.service';
import {
  ContentReportsController,
  ModerationController,
} from './moderation.controller';
import { ModerationService } from './moderation.service';
import { ReportTargetsService } from './report-targets.service';

/**
 * Denúncias e fila de moderação. Importa os domínios só para reutilizar as
 * rotinas de exclusão existentes; nenhum deles depende deste módulo.
 */
@Module({
  imports: [SocialModule, RatingsModule, ProfileModule, DashboardModule],
  controllers: [ContentReportsController, ModerationController],
  providers: [ContentReportsService, ModerationService, ReportTargetsService],
})
export class ModerationModule {}

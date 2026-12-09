import { Controller, Get, Header, Param } from '@nestjs/common';
import { ProfileStatsService } from './profile-stats.service';

/** Estatísticas públicas de perfis existentes (sem sessão). */
@Controller('profile')
export class ProfileStatsController {
  constructor(private readonly stats: ProfileStatsService) {}

  @Get(':fingerprint/stats')
  @Header('Cache-Control', 'public, max-age=60')
  profileStats(@Param('fingerprint') fingerprint: string) {
    return this.stats.stats(fingerprint);
  }
}

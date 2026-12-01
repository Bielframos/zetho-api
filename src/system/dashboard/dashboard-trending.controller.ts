import {
  Controller,
  Get,
  Query,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { Models } from 'node-appwrite';
import { OptionalAppwriteSessionGuard } from 'src/common/guards/optional-session.guard';
import { DashboardTrendingService } from './dashboard-trending.service';
import { TrendingFeedQueryDto } from './dashboard.dto';

/**
 * Aba "Em alta" do feed. A sessão é opcional: o conteúdo é público e, com
 * sessão, vêm também o estado de curtida e o filtro de perfis bloqueados.
 */
@Controller()
export class DashboardTrendingController {
  constructor(private readonly trending: DashboardTrendingService) {}

  @Get('dashboard/trending')
  @UseGuards(OptionalAppwriteSessionGuard)
  @UsePipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  )
  getTrendingFeed(@Req() req: any, @Query() query: TrendingFeedQueryDto) {
    const user = req.user as Models.User | null;
    return this.trending.getTrendingFeed(
      user?.$id,
      query.page ?? 1,
      query.pageSize ?? 12,
      query.cursor,
    );
  }
}

import {
  Body,
  Controller,
  Get,
  Header,
  Post,
  Query,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { Models } from 'node-appwrite';
import { AppwriteSessionGuard } from 'src/common/guards/session.guard';
import { Roles } from 'src/common/guards/roles.decorator';
import { RankingService } from '../ranking/ranking.service';
import { ZCoinsService } from './zcoins.service';
import {
  ZCoinInputDto,
  ZCoinOutputDto,
  ZCoinStatementQueryDto,
} from './zcoins.dto';
import { buildEarningRules } from './zcoin-catalog';

@Controller('zcoins')
export class ZCoinsController {
  constructor(
    private readonly zCoinsService: ZCoinsService,
    private readonly rankingService: RankingService,
  ) {}

  @Get('leaderboard/weekly')
  async weeklyLeaderboard(@Query('limit') limit?: string) {
    const safeLimit = this.parsePositiveInt(limit, 30);
    return this.rankingService.getWeeklyZCoinsLeaderboard(safeLimit);
  }

  /** "Como ganhar": mesmas tabelas que pagam as recompensas. */
  @Get('rules')
  @Header('Cache-Control', 'public, max-age=300')
  rules() {
    return { rules: buildEarningRules() };
  }

  /** Extrato do próprio usuário, do mais recente para o mais antigo. */
  @Get('me/transactions')
  @UseGuards(AppwriteSessionGuard)
  @Roles(['user'])
  @Header('Cache-Control', 'no-store')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async statement(@Req() req: any, @Query() query: ZCoinStatementQueryDto) {
    const user = req.user as Models.User;
    return this.zCoinsService.listTransactions(user.$id, {
      limit: query.limit,
      cursor: query.cursor,
    });
  }

  /**
   * Recompensas pedidas pelo aplicativo: só os motivos de CLIENT_REWARD_RULES,
   * com o item que as gerou. As demais são concedidas pelo servidor.
   */
  @Post('input')
  @UseGuards(AppwriteSessionGuard)
  @Roles(['user'])
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async input(@Req() req: any, @Body() body: ZCoinInputDto) {
    const user = req.user as Models.User;
    return this.zCoinsService.claimClientReward(
      user.$id,
      body.reason,
      body.targetId,
    );
  }

  @Post('output')
  @UseGuards(AppwriteSessionGuard)
  @Roles(['user'])
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async output(@Req() req: any, @Body() body: ZCoinOutputDto) {
    const user = req.user as Models.User;
    return this.zCoinsService.applyOutput(user.$id, body.reason);
  }

  private parsePositiveInt(value: string | undefined, fallback: number) {
    if (!value) {
      return fallback;
    }

    const parsed = Number.parseInt(value, 10);

    if (!Number.isFinite(parsed) || parsed < 1) {
      return fallback;
    }

    return parsed;
  }
}

import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { Models } from 'node-appwrite';
import { AppwriteSessionGuard } from 'src/common/guards/session.guard';
import { OptionalAppwriteSessionGuard } from 'src/common/guards/optional-session.guard';
import { UserBlocksService } from '../safety/user-blocks.service';
import { Roles } from 'src/common/guards/roles.decorator';
import {
  CreateRatingDto,
  ProfileRatingsQueryDto,
  RatingsFeedQueryDto,
  VoteRatingDto,
} from './ratings.dto';
import { RatingsService } from './ratings.service';

@Controller('ratings')
export class RatingsController {
  constructor(
    private readonly ratingsService: RatingsService,
    private readonly blocks: UserBlocksService,
  ) {}

  /** Com sessão, reviews de perfis bloqueados (nos dois sentidos) não saem. */
  private async withoutHidden<
    T extends { items: { ownerFingerprint?: string }[] },
  >(viewerUserId: string | undefined, page: T): Promise<T> {
    const hidden = await this.blocks.hiddenForUser(viewerUserId);
    if (hidden.isEmpty) return page;
    return {
      ...page,
      items: page.items.filter(
        (item) => !hidden.hidesFingerprint(item.ownerFingerprint),
      ),
    };
  }

  @Post('vote/:ratingId')
  @UseGuards(AppwriteSessionGuard)
  @Roles(['user'])
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async voteRating(
    @Param('ratingId') ratingId: string,
    @Req() req: any,
    @Body() dto: VoteRatingDto,
  ) {
    const user = req.user as Models.User;
    return await this.ratingsService.voteRating(
      user.$id,
      ratingId,
      dto.operation,
    );
  }

  @Get('feed')
  @UseGuards(OptionalAppwriteSessionGuard)
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async getRatingsFeed(@Req() req: any, @Query() query: RatingsFeedQueryDto) {
    return this.withoutHidden(
      req.user?.$id,
      await this.ratingsService.getRatingsFeed(query.page, query.pageSize),
    );
  }

  /** Aba Reviews do perfil: paginada, por recentes ou mais votadas. */
  @Get('profile/:profileId')
  @UseGuards(OptionalAppwriteSessionGuard)
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async getProfileRatings(
    @Req() req: any,
    @Param('profileId') profileId: string,
    @Query() query: ProfileRatingsQueryDto,
  ) {
    return this.withoutHidden(
      req.user?.$id,
      await this.ratingsService.getRatingsByProfile(
        profileId,
        query.page,
        query.pageSize,
        query.sort,
      ),
    );
  }

  @Get(':gameId')
  @UseGuards(OptionalAppwriteSessionGuard)
  async getRatings(
    @Req() req: any,
    @Param('gameId') gameId: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    const p = page ? parseInt(page, 10) : 1;
    const ps = pageSize ? parseInt(pageSize, 10) : 10;
    return this.withoutHidden(
      req.user?.$id,
      await this.ratingsService.getRatingsByGame(gameId, p, ps),
    );
  }

  @Get(':gameId/me')
  @UseGuards(AppwriteSessionGuard)
  @Roles(['user'])
  async getMyRating(@Param('gameId') gameId: string, @Req() req: any) {
    const user = req.user as Models.User;
    return await this.ratingsService.getRatingByUserAndGame(user.$id, gameId);
  }

  @Post(':gameId')
  @UseGuards(AppwriteSessionGuard)
  @Roles(['user'])
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async upsertRating(
    @Param('gameId') gameId: string,
    @Req() req: any,
    @Body() dto: CreateRatingDto,
  ) {
    const user = req.user as Models.User;
    return await this.ratingsService.upsertRating(user.$id, gameId, dto);
  }

  @Delete(':gameId')
  @UseGuards(AppwriteSessionGuard)
  @Roles(['user'])
  async deleteRating(@Param('gameId') gameId: string, @Req() req: any) {
    const user = req.user as Models.User;
    return await this.ratingsService.deleteRating(user.$id, gameId);
  }
}

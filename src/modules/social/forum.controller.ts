import {
  Controller,
  Get,
  Header,
  Param,
  Query,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { OptionalAppwriteSessionGuard } from 'src/common/guards/optional-session.guard';
import { ForumService } from './forum.service';
import {
  type HiddenProfiles,
  UserBlocksService,
} from '../safety/user-blocks.service';
import { ForumPostsQueryDto, ForumRepliesQueryDto } from './social.dto';

@Controller('forum')
@UseGuards(OptionalAppwriteSessionGuard)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    transform: true,
  }),
)
export class ForumController {
  constructor(
    private readonly forum: ForumService,
    private readonly blocks: UserBlocksService,
  ) {}

  /** Publicações e respostas de perfis bloqueados (nos dois sentidos) somem. */
  private visible<T extends { author?: { $id?: string } | null }>(
    items: T[],
    hidden: HiddenProfiles,
  ) {
    return hidden.isEmpty
      ? items
      : items.filter((item) => !hidden.hidesProfile(item.author?.$id));
  }

  @Get('posts')
  @Header('Cache-Control', 'private, no-store')
  async listPosts(@Req() req: any, @Query() query: ForumPostsQueryDto) {
    const [page, hidden] = await Promise.all([
      this.forum.listPosts({
        page: query.page,
        pageSize: query.pageSize,
        gameId: query.gameId,
        gameSlug: query.gameSlug,
        sort: query.sort,
        viewerUserId: req.user?.$id,
      }),
      this.blocks.hiddenForUser(req.user?.$id),
    ]);
    return { ...page, items: this.visible(page.items, hidden) };
  }

  @Get('posts/:slugOrId')
  @Header('Cache-Control', 'private, no-store')
  async getPost(
    @Req() req: any,
    @Param('slugOrId') slugOrId: string,
    @Query('commentId') commentId?: string,
    @Query('sort') sort?: 'recent' | 'top',
  ) {
    const [detail, hidden] = await Promise.all([
      this.forum.getPostBySlugOrId(slugOrId, {
        commentId,
        sort: sort === 'recent' ? 'recent' : 'top',
        viewerUserId: req.user?.$id,
      }),
      this.blocks.hiddenForUser(req.user?.$id),
    ]);
    if (hidden.isEmpty) return detail;
    // A publicação aberta por link continua acessível; as respostas, não.
    return {
      ...detail,
      replies: {
        ...detail.replies,
        items: this.visible(detail.replies.items, hidden),
      },
      focusedThread: detail.focusedThread
        ? {
            ...detail.focusedThread,
            repliesByParent: Object.fromEntries(
              Object.entries(detail.focusedThread.repliesByParent).map(
                ([parentId, replies]) => [
                  parentId,
                  this.visible(replies, hidden),
                ],
              ),
            ),
          }
        : null,
    };
  }

  @Get('comments/:parentId/replies')
  @Header('Cache-Control', 'private, no-store')
  async getReplies(
    @Req() req: any,
    @Param('parentId') parentId: string,
    @Query() query: ForumRepliesQueryDto,
  ) {
    const [page, hidden] = await Promise.all([
      this.forum.getReplies(parentId, {
        page: query.page,
        pageSize: query.pageSize,
        sort: query.sort,
        viewerUserId: req.user?.$id,
      }),
      this.blocks.hiddenForUser(req.user?.$id),
    ]);
    return { ...page, items: this.visible(page.items, hidden) };
  }
}

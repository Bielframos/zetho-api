import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { AppwriteSessionGuard } from 'src/common/guards/session.guard';
import { SocialService } from './social.service';
import { EntryDetailsService } from './entry-details.service';
import {
  EntryInput,
  EnsureEntryInput,
  EntryDetailsInput,
  EntryNotesQuery,
  CommentInput,
  CommentUpdateInput,
  VoteInput,
  ListInput,
  ListUpdateInput,
  ItemInput,
  ItemOrderInput,
  ItemNoteInput,
  FollowInput,
} from './social.dto';
@Controller('social')
@UseGuards(AppwriteSessionGuard)
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
)
export class SocialController {
  constructor(
    private readonly social: SocialService,
    private readonly entryDetails: EntryDetailsService,
  ) {}
  @Post('entries/ensure') ensureEntry(
    @Req() req: { user: { $id: string } },
    @Body() data: EnsureEntryInput,
  ) {
    return this.social.ensureEntry(req.user.$id, data);
  }
  @Post('entries') entry(@Req() req: any, @Body() data: EntryInput) {
    return this.social.createEntry(req.user.$id, data);
  }
  /** Anotações pessoais da própria pessoa (`?gameIds=a,b`). */
  @Get('entries/notes') entryNotes(
    @Req() req: { user: { $id: string } },
    @Query() query: EntryNotesQuery,
  ) {
    return this.entryDetails.notes(req.user.$id, query.gameIds);
  }
  /** Diário de um jogo já registrado: escrita explícita, sem toggle de status. */
  @Patch('entries/:gameId') entryDetailsUpdate(
    @Req() req: { user: { $id: string } },
    @Param('gameId') gameId: string,
    @Body() data: EntryDetailsInput,
  ) {
    return this.entryDetails.saveDetails(req.user.$id, gameId, data);
  }
  @Post('comments') comment(@Req() req: any, @Body() data: CommentInput) {
    return this.social.createComment(req.user.$id, data);
  }
  @Patch('comments/:id') updateComment(
    @Req() req: any,
    @Param('id') id: string,
    @Body() data: CommentUpdateInput,
  ) {
    return this.social.updateComment(
      req.user.$id,
      id,
      data,
      Boolean(req.user?.labels?.includes('admin')),
    );
  }
  @Delete('comments/:id') deleteComment(
    @Req() req: any,
    @Param('id') id: string,
  ) {
    return this.social.deleteComment(
      req.user.$id,
      id,
      Boolean(req.user?.labels?.includes('admin')),
    );
  }
  @Post('comments/:id/vote') vote(
    @Req() req: any,
    @Param('id') id: string,
    @Body() data: VoteInput,
  ) {
    return this.social.voteComment(req.user.$id, id, data.type);
  }
  @Post('lists') list(@Req() req: any, @Body() data: ListInput) {
    return this.social.createList(
      req.user.$id,
      data,
      Boolean(req.user?.labels?.includes('admin')),
    );
  }
  @Patch('lists/:id') updateList(
    @Req() req: any,
    @Param('id') id: string,
    @Body() data: ListUpdateInput,
  ) {
    return this.social.updateList(
      req.user.$id,
      id,
      data,
      Boolean(req.user?.labels?.includes('admin')),
    );
  }
  @Delete('lists/:id') deleteList(@Req() req: any, @Param('id') id: string) {
    return this.social.deleteList(
      req.user.$id,
      id,
      Boolean(req.user?.labels?.includes('admin')),
    );
  }
  @Post('lists/:id/items') item(
    @Req() req: any,
    @Param('id') id: string,
    @Body() data: ItemInput,
  ) {
    return this.social.createItem(
      req.user.$id,
      id,
      data,
      Boolean(req.user?.labels?.includes('admin')),
    );
  }
  @Patch('lists/:id/items/:itemId') updateItem(
    @Req() req: any,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() data: ItemOrderInput,
  ) {
    return this.social.updateItem(
      req.user.$id,
      id,
      itemId,
      data,
      Boolean(req.user?.labels?.includes('admin')),
    );
  }
  @Patch('lists/:id/items/:itemId/note') updateItemNote(
    @Req() req: any,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() data: ItemNoteInput,
  ) {
    return this.social.updateItemNote(req.user.$id, id, itemId, data.note);
  }
  @Delete('lists/:id/items/:itemId') deleteItem(
    @Req() req: any,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
  ) {
    return this.social.deleteItem(
      req.user.$id,
      id,
      itemId,
      Boolean(req.user?.labels?.includes('admin')),
    );
  }
  @Post('connections') follow(@Req() req: any, @Body() data: FollowInput) {
    return this.social.follow(req.user.$id, data.targetProfileId);
  }
  @Delete('connections/:id') unfollow(
    @Req() req: any,
    @Param('id') id: string,
  ) {
    return this.social.unfollow(req.user.$id, id);
  }
}

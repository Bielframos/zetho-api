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
import { Models } from 'node-appwrite';
import { AppwriteSessionGuard } from 'src/common/guards/session.guard';
import { OptionalAppwriteSessionGuard } from 'src/common/guards/optional-session.guard';
import { CreateGameplaySessionDto } from './dto/create-gameplay-session.dto';
import { InviteGameplaySessionDto } from './dto/invite-gameplay-session.dto';
import { QueryGameplaySessionDto } from './dto/query-gameplay-session.dto';
import { RespondGameplaySessionInvitationDto } from './dto/respond-gameplay-session-invitation.dto';
import { UpdateGameplaySessionParticipantDto } from './dto/update-gameplay-session-participant.dto';
import { UpdateGameplaySessionDto } from './dto/update-gameplay-session.dto';
import { GameplaySessionsService } from './gameplay-sessions.service';

interface RequestWithUser {
  user: Models.User;
}

@Controller('api/gameplay-sessions')
export class GameplaySessionsController {
  constructor(
    private readonly gameplaySessionsService: GameplaySessionsService,
  ) {}

  @Post()
  @UseGuards(AppwriteSessionGuard)
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async create(
    @Req() req: RequestWithUser,
    @Body() dto: CreateGameplaySessionDto,
  ) {
    return await this.gameplaySessionsService.createSession(req.user.$id, dto);
  }

  @Get()
  @UseGuards(AppwriteSessionGuard)
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async list(
    @Req() req: RequestWithUser,
    @Query() query: QueryGameplaySessionDto,
  ) {
    return await this.gameplaySessionsService.listSessions(req.user.$id, query);
  }

  /**
   * Próximas Jogatinas públicas (ex.: de um jogo), abertas a visitantes.
   * Declarada antes de `public/:id` e `:id` para não ser capturada por elas.
   */
  @Get('public')
  @UseGuards(OptionalAppwriteSessionGuard)
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async listPublic(
    @Req() req: { user: Models.User | null },
    @Query() query: QueryGameplaySessionDto,
  ) {
    return await this.gameplaySessionsService.listPublicUpcoming(
      req.user?.$id,
      query,
    );
  }

  /**
   * A página compartilhável só expõe Jogatinas públicas. O guard opcional
   * permite que visitantes vejam o conteúdo e que participantes autenticados
   * recebam o próprio status, sem revelar pendências ou convites de terceiros.
   */
  @Get('public/:id')
  @UseGuards(OptionalAppwriteSessionGuard)
  async getPublicOne(
    @Req() req: { user: Models.User | null },
    @Param('id') id: string,
  ) {
    return await this.gameplaySessionsService.getPublicSessionById(
      req.user?.$id,
      id,
    );
  }

  @Get(':id')
  @UseGuards(AppwriteSessionGuard)
  async getOne(@Req() req: RequestWithUser, @Param('id') id: string) {
    return await this.gameplaySessionsService.getSessionById(req.user.$id, id);
  }

  /** Edição pelo anfitrião enquanto a Jogatina está agendada. */
  @Patch(':id')
  @UseGuards(AppwriteSessionGuard)
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  async update(
    @Req() req: RequestWithUser,
    @Param('id') id: string,
    @Body() dto: UpdateGameplaySessionDto,
  ) {
    return await this.gameplaySessionsService.updateSession(
      req.user.$id,
      id,
      dto,
    );
  }

  @Post(':id/join-requests')
  @UseGuards(AppwriteSessionGuard)
  async requestToJoin(@Req() req: RequestWithUser, @Param('id') id: string) {
    return await this.gameplaySessionsService.requestToJoin(req.user.$id, id);
  }

  @Post(':id/invitations/respond')
  @UseGuards(AppwriteSessionGuard)
  async respondToInvitation(
    @Req() req: RequestWithUser,
    @Param('id') id: string,
    @Body() dto: RespondGameplaySessionInvitationDto,
  ) {
    return await this.gameplaySessionsService.respondToInvitation(
      req.user.$id,
      id,
      dto.action,
    );
  }

  @Post(':id/leave')
  @UseGuards(AppwriteSessionGuard)
  async leave(@Req() req: RequestWithUser, @Param('id') id: string) {
    return await this.gameplaySessionsService.leave(req.user.$id, id);
  }

  @Patch(':id/participants/:participantId')
  @UseGuards(AppwriteSessionGuard)
  async updateParticipant(
    @Req() req: RequestWithUser,
    @Param('id') id: string,
    @Param('participantId') participantId: string,
    @Body() dto: UpdateGameplaySessionParticipantDto,
  ) {
    return await this.gameplaySessionsService.updateParticipant(
      req.user.$id,
      id,
      participantId,
      dto.action,
    );
  }

  @Post(':id/invite')
  @UseGuards(AppwriteSessionGuard)
  async invite(
    @Req() req: RequestWithUser,
    @Param('id') id: string,
    @Body() dto: InviteGameplaySessionDto,
  ) {
    return await this.gameplaySessionsService.inviteParticipants(
      req.user.$id,
      id,
      dto,
    );
  }

  @Delete(':id/cancel')
  @UseGuards(AppwriteSessionGuard)
  async cancel(@Req() req: RequestWithUser, @Param('id') id: string) {
    return await this.gameplaySessionsService.cancelSession(req.user.$id, id);
  }
}

@Controller('api/notifications')
@UseGuards(AppwriteSessionGuard)
export class NotificationsApiController {
  constructor(
    private readonly gameplaySessionsService: GameplaySessionsService,
  ) {}

  @Get()
  async getNotifications(@Req() req: RequestWithUser) {
    return await this.gameplaySessionsService.getNotifications(req.user.$id);
  }

  @Patch(':id/read')
  async markAsRead(@Req() req: RequestWithUser, @Param('id') id: string) {
    return await this.gameplaySessionsService.markNotificationAsRead(
      req.user.$id,
      id,
    );
  }

  @Delete(':id')
  async delete(@Req() req: RequestWithUser, @Param('id') id: string) {
    await this.gameplaySessionsService.deleteNotification(req.user.$id, id);
    return { deleted: true };
  }
}

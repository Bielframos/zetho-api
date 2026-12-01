import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { AppwriteException, ID, Models, Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { TransactionService } from 'src/infra/appwrite/transaction.service';
import { OutboxService } from 'src/infra/events/outbox.service';
import type {
  GameplaySessionParticipants,
  GameplaySessions,
  UserProfiles,
} from 'src/infra/appwrite/appwrite.d';
import type { GameplaySessionParticipantStatus } from 'src/infra/appwrite/appwrite-custom.types';
import { EmailTemplateService } from '../notifications/email-template.service';
import { CreateGameplaySessionDto } from './dto/create-gameplay-session.dto';
import { InviteGameplaySessionDto } from './dto/invite-gameplay-session.dto';
import { QueryGameplaySessionDto } from './dto/query-gameplay-session.dto';
import { UpdateGameplaySessionDto } from './dto/update-gameplay-session.dto';
import { GameplaySessionQueriesService } from './gameplay-session-queries.service';
import { GameplaySessionNotificationsService } from './gameplay-session-notifications.service';
import { UserBlocksService } from '../safety/user-blocks.service';
import {
  formatSessionDateTime,
  normalizeFutureScheduledAt,
  normalizeTags,
  normalizeVoiceUrl,
} from './gameplay-session.rules';
import { sendGameplaySessionEmail } from './gameplay-session-email';

type ParticipantAction = 'approve' | 'reject' | 'remove' | 'cancel_invite';
type ParticipantTransitionResult = {
  participant: GameplaySessionParticipants;
  changed: boolean;
};

@Injectable()
export class GameplaySessionsService {
  private readonly logger = new Logger(GameplaySessionsService.name);
  private static readonly DB_ID = 'app';
  private static readonly SESSIONS_TABLE = 'gameplay_sessions';
  private static readonly PARTICIPANTS_TABLE = 'gameplay_session_participants';

  constructor(
    private readonly appwrite: Appwrite,
    private readonly emailTemplateService: EmailTemplateService,
    private readonly outbox: OutboxService,
    private readonly transactions: TransactionService,
    private readonly queries: GameplaySessionQueriesService,
    private readonly sessionNotifications: GameplaySessionNotificationsService,
    private readonly blocks: UserBlocksService,
  ) {}

  // As transições agendada → ativa → concluída e os lembretes ficam em
  // GameplaySessionLifecycleService, a única rotina agendada deste módulo.

  async createSession(userId: string, dto: CreateGameplaySessionDto) {
    const host = await this.getProfileByUserId(userId);
    const title = this.normalizeTitle(dto.title);
    const scheduledAt = normalizeFutureScheduledAt(dto.scheduledAt);
    const voiceUrl = normalizeVoiceUrl(dto.voiceUrl);
    // Convidados são validados antes de criar: um perfil inexistente não pode
    // deixar uma Jogatina criada pela metade (e duplicada no retry).
    const invitedProfileIds = await this.resolveInviteeIds(
      host,
      dto.invitedProfileIds ?? [],
    );
    const now = new Date().toISOString();
    const sessionId = ID.unique();
    const game = await this.resolveGame(dto);

    const session = await this.transactions.runInTransaction(
      async ({ txId }) => {
        const created =
          await this.appwrite.tablesDB.createRow<GameplaySessions>({
            databaseId: GameplaySessionsService.DB_ID,
            tableId: GameplaySessionsService.SESSIONS_TABLE,
            rowId: sessionId,
            data: {
              hostProfileId: host.$id,
              gameId: dto.gameId,
              gameName: game.name,
              gameCoverUrl: game.coverUrl,
              title,
              description: dto.description?.trim() || null,
              scheduledAt,
              privacy: dto.privacy,
              maxPlayers: dto.maxPlayers,
              confirmedCount: 1,
              status: 'scheduled',
              tags: normalizeTags(dto.tags),
              // Só grava a coluna quando há link: instâncias ainda sem a
              // coluna continuam aceitando Jogatinas sem link de voz.
              ...(voiceUrl ? { voiceUrl } : {}),
            },
            transactionId: txId,
          });

        await this.appwrite.tablesDB.createRow<GameplaySessionParticipants>({
          databaseId: GameplaySessionsService.DB_ID,
          tableId: GameplaySessionsService.PARTICIPANTS_TABLE,
          rowId: ID.unique(),
          data: {
            sessionId,
            profileId: host.$id,
            status: 'confirmed',
            isHost: true,
            invitedAt: now,
            respondedAt: now,
          },
          transactionId: txId,
        });
        return created;
      },
    );

    // O lembrete do anfitrião não é mais agendado aqui: o ciclo de vida
    // (GameplaySessionLifecycleService) avisa os confirmados 1 hora antes.
    let invitedCount = 0;
    let invitationsFailed = false;
    if (invitedProfileIds.length) {
      try {
        invitedCount = (
          await this.inviteProfileIds(host, session, invitedProfileIds, now)
        ).length;
      } catch (error) {
        // A Jogatina já existe; falhar a requisição levaria a uma duplicata.
        invitationsFailed = true;
        this.logger.warn(
          `Convites da Jogatina ${session.$id} não foram todos enviados`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    return { ...session, invitedCount, invitationsFailed };
  }

  /**
   * Edição pelo anfitrião enquanto a Jogatina está agendada. Mudar o horário
   * avisa convidados, pendentes e confirmados e rearma o lembrete (a marca de
   * lembrete enviado é zerada e o ciclo de vida reenvia para o novo horário).
   */
  async updateSession(
    userId: string,
    sessionId: string,
    dto: UpdateGameplaySessionDto,
  ) {
    const host = await this.getProfileByUserId(userId);
    const changes = this.normalizeSessionChanges(dto);
    let previous: GameplaySessions | undefined;

    const result = await this.transactions.runInTransaction(
      async ({ txId }) => {
        const session = await this.getSession(sessionId, txId);
        if (session.hostProfileId !== host.$id) {
          throw new ForbiddenException('Somente o host pode editar a Jogatina');
        }
        this.assertMutable(session);
        previous = session;

        const data: Partial<GameplaySessions> = {};
        if (changes.title !== undefined && changes.title !== session.title) {
          data.title = changes.title;
        }
        if (
          changes.description !== undefined &&
          changes.description !== (session.description ?? null)
        ) {
          data.description = changes.description;
        }
        if (
          changes.tags !== undefined &&
          JSON.stringify(changes.tags) !== JSON.stringify(session.tags ?? null)
        ) {
          data.tags = changes.tags;
        }
        if (
          changes.voiceUrl !== undefined &&
          changes.voiceUrl !== (session.voiceUrl ?? null)
        ) {
          data.voiceUrl = changes.voiceUrl;
        }
        if (
          changes.maxPlayers !== undefined &&
          changes.maxPlayers !== session.maxPlayers
        ) {
          const confirmed = await this.countConfirmed(sessionId, txId);
          if (changes.maxPlayers < confirmed) {
            throw new BadRequestException(
              `A Jogatina já tem ${confirmed} participantes confirmados; as vagas não podem ficar abaixo disso`,
            );
          }
          data.maxPlayers = changes.maxPlayers;
        }
        if (
          changes.scheduledAt !== undefined &&
          new Date(changes.scheduledAt).getTime() !==
            new Date(session.scheduledAt).getTime()
        ) {
          data.scheduledAt = changes.scheduledAt;
          data.reminderSentAt = null;
        }

        const changedFields = Object.keys(data).filter(
          (field) => field !== 'reminderSentAt',
        );
        if (!changedFields.length) {
          return { session, changedFields };
        }
        const updated =
          await this.appwrite.tablesDB.updateRow<GameplaySessions>({
            databaseId: GameplaySessionsService.DB_ID,
            tableId: GameplaySessionsService.SESSIONS_TABLE,
            rowId: sessionId,
            data,
            transactionId: txId,
          });
        return { session: updated, changedFields };
      },
    );

    if (result.changedFields.length) {
      await this.emitTransition('GAMEPLAY_SESSION_UPDATED', {
        sessionId,
        changedFields: result.changedFields,
        previousScheduledAt: previous!.scheduledAt,
        scheduledAt: result.session.scheduledAt,
      });
    }
    if (result.changedFields.includes('scheduledAt')) {
      await this.notifyReschedule(host, previous!, result.session);
    }
    return result.session;
  }

  async listSessions(userId: string, query: QueryGameplaySessionDto) {
    return this.queries.listSessions(userId, query);
  }

  async listPublicUpcoming(
    userId: string | undefined,
    query: QueryGameplaySessionDto,
  ) {
    return this.queries.listPublicUpcoming(userId, query);
  }

  async getSessionById(userId: string, sessionId: string) {
    return this.queries.getSessionById(userId, sessionId);
  }

  async getPublicSessionById(userId: string | undefined, sessionId: string) {
    return this.queries.getPublicSessionById(userId, sessionId);
  }

  async requestToJoin(userId: string, sessionId: string) {
    const profile = await this.getProfileByUserId(userId);
    let session: GameplaySessions | undefined;
    try {
      const result =
        await this.transactions.runInTransaction<ParticipantTransitionResult>(
          async ({ txId }) => {
            session = await this.getSession(sessionId, txId);
            this.assertMutable(session);
            if (session.privacy !== 'public') {
              throw new ForbiddenException(
                'Esta Jogatina aceita somente pessoas convidadas',
              );
            }
            if (session.hostProfileId === profile.$id) {
              throw new BadRequestException(
                'O host já participa desta Jogatina',
              );
            }
            await this.blocks.assertCanInteract(
              profile.$id,
              session.hostProfileId,
              'Não é possível pedir para entrar nesta Jogatina.',
            );

            const existing = await this.findParticipant(
              sessionId,
              profile.$id,
              txId,
            );
            if (existing?.status === 'pending') {
              return { participant: existing, changed: false };
            }
            if (
              existing &&
              ['rejected', 'removed', 'cancelled'].includes(existing.status)
            ) {
              throw new ForbiddenException(
                'Não é possível solicitar entrada novamente nesta Jogatina',
              );
            }
            if (existing?.status === 'confirmed') {
              throw new ConflictException('Você já participa desta Jogatina');
            }
            const now = new Date().toISOString();
            if (existing) {
              return {
                participant: await this.updateParticipantRow(
                  existing.$id,
                  'pending',
                  now,
                  txId,
                ),
                changed: true,
              };
            }
            return {
              participant:
                await this.appwrite.tablesDB.createRow<GameplaySessionParticipants>(
                  {
                    databaseId: GameplaySessionsService.DB_ID,
                    tableId: GameplaySessionsService.PARTICIPANTS_TABLE,
                    rowId: ID.unique(),
                    data: {
                      sessionId,
                      profileId: profile.$id,
                      status: 'pending',
                      isHost: false,
                      invitedAt: now,
                      respondedAt: null,
                    },
                    transactionId: txId,
                  },
                ),
              changed: true,
            };
          },
        );

      if (result.changed) {
        await this.sessionNotifications.create({
          recipientProfileId: session!.hostProfileId,
          senderProfileId: profile.$id,
          type: 'session_rsvp',
          title: 'Nova solicitação para a Jogatina',
          body: `${profile.gamertag} solicitou entrada na Jogatina "${session!.title}".`,
          entityId: sessionId,
        });
        await this.emitTransition('GAMEPLAY_SESSION_JOIN_REQUESTED', {
          sessionId,
          participantId: result.participant.$id,
        });
      }
      return result.participant;
    } catch (error) {
      if (error instanceof AppwriteException && error.code === 409) {
        const participant = await this.findParticipant(sessionId, profile.$id);
        if (participant?.status === 'pending') return participant;
      }
      throw error;
    }
  }

  async respondToInvitation(
    userId: string,
    sessionId: string,
    action: 'accept' | 'decline',
  ) {
    const profile = await this.getProfileByUserId(userId);
    let session: GameplaySessions | undefined;
    const targetStatus = action === 'accept' ? 'confirmed' : 'declined';
    const result =
      await this.transactions.runInTransaction<ParticipantTransitionResult>(
        async ({ txId }) => {
          session = await this.getSession(sessionId, txId);
          this.assertMutable(session);
          const existing = await this.findParticipant(
            sessionId,
            profile.$id,
            txId,
          );
          if (!existing) {
            throw new ForbiddenException('Convite não encontrado');
          }
          if (existing.status === targetStatus) {
            return { participant: existing, changed: false };
          }
          if (existing.status !== 'invited') {
            throw new ConflictException('Este convite não está mais pendente');
          }
          if (targetStatus === 'confirmed') {
            await this.assertCapacity(session, txId);
          }
          const updated = await this.updateParticipantRow(
            existing.$id,
            targetStatus,
            new Date().toISOString(),
            txId,
          );
          await this.syncConfirmedCount(sessionId, txId);
          return { participant: updated, changed: true };
        },
      );

    if (result.changed) {
      await this.sessionNotifications.create({
        recipientProfileId: session!.hostProfileId,
        senderProfileId: profile.$id,
        type: 'session_rsvp',
        title: 'Resposta ao convite da Jogatina',
        body: `${profile.gamertag} ${
          action === 'accept' ? 'aceitou' : 'recusou'
        } o convite para "${session!.title}".`,
        entityId: sessionId,
      });
      await this.emitTransition('GAMEPLAY_SESSION_INVITATION_RESPONDED', {
        sessionId,
        participantId: result.participant.$id,
        status: targetStatus,
      });
      const host = await this.getProfileById(session!.hostProfileId);
      if (host) {
        await this.sendEmailToProfile(
          host,
          `[Zetho] Resposta à Jogatina: ${session!.title}`,
          this.emailTemplateService.renderSessionRsvpEmail({
            hostName: host.gamertag,
            participantName: profile.gamertag,
            sessionTitle: session!.title,
            status: targetStatus,
          }),
        );
      }
    }
    return result.participant;
  }

  async leave(userId: string, sessionId: string) {
    const profile = await this.getProfileByUserId(userId);
    let session: GameplaySessions | undefined;
    const result =
      await this.transactions.runInTransaction<ParticipantTransitionResult>(
        async ({ txId }) => {
          session = await this.getSession(sessionId, txId);
          this.assertMutable(session);
          if (session.hostProfileId === profile.$id) {
            throw new ForbiddenException(
              'O host deve cancelar a Jogatina em vez de sair',
            );
          }
          const existing = await this.findParticipant(
            sessionId,
            profile.$id,
            txId,
          );
          if (!existing)
            throw new NotFoundException('Participação não encontrada');
          if (existing.status === 'left') {
            return { participant: existing, changed: false };
          }
          if (existing.status !== 'confirmed') {
            throw new ConflictException(
              'Somente participantes confirmados podem sair',
            );
          }
          const updated = await this.updateParticipantRow(
            existing.$id,
            'left',
            new Date().toISOString(),
            txId,
          );
          await this.syncConfirmedCount(sessionId, txId);
          return { participant: updated, changed: true };
        },
      );

    if (result.changed) {
      await this.sessionNotifications.create({
        recipientProfileId: session!.hostProfileId,
        senderProfileId: profile.$id,
        type: 'session_rsvp',
        title: 'Participante saiu da Jogatina',
        body: `${profile.gamertag} saiu da Jogatina "${session!.title}".`,
        entityId: sessionId,
      });
      await this.emitTransition('GAMEPLAY_SESSION_PARTICIPANT_LEFT', {
        sessionId,
        participantId: result.participant.$id,
      });
    }
    return result.participant;
  }

  async updateParticipant(
    userId: string,
    sessionId: string,
    participantId: string,
    action: ParticipantAction,
  ) {
    const host = await this.getProfileByUserId(userId);
    let session: GameplaySessions | undefined;
    let previousStatus: GameplaySessionParticipantStatus | undefined;
    const nextByAction: Record<
      ParticipantAction,
      GameplaySessionParticipantStatus
    > = {
      approve: 'confirmed',
      reject: 'rejected',
      remove: 'removed',
      cancel_invite: 'cancelled',
    };
    const requiredByAction: Record<
      ParticipantAction,
      GameplaySessionParticipantStatus
    > = {
      approve: 'pending',
      reject: 'pending',
      remove: 'confirmed',
      cancel_invite: 'invited',
    };

    const result =
      await this.transactions.runInTransaction<ParticipantTransitionResult>(
        async ({ txId }) => {
          session = await this.getSession(sessionId, txId);
          this.assertMutable(session);
          if (session.hostProfileId !== host.$id) {
            throw new ForbiddenException(
              'Somente o host pode gerenciar participantes',
            );
          }
          const existing = await this.getParticipantById(participantId, txId);
          if (existing.sessionId !== sessionId) {
            throw new NotFoundException('Participante não encontrado');
          }
          if (existing.isHost || existing.profileId === host.$id) {
            throw new ForbiddenException(
              'O host não pode remover a si próprio',
            );
          }
          previousStatus = existing.status as GameplaySessionParticipantStatus;
          const nextStatus = nextByAction[action];
          if (existing.status === nextStatus) {
            return { participant: existing, changed: false };
          }
          if (existing.status !== requiredByAction[action]) {
            throw new ConflictException(
              'Esta ação não é válida para o estado atual do participante',
            );
          }
          if (action === 'approve') await this.assertCapacity(session, txId);
          const updated = await this.updateParticipantRow(
            participantId,
            nextStatus,
            new Date().toISOString(),
            txId,
          );
          if (
            action === 'approve' ||
            action === 'remove' ||
            previousStatus === 'confirmed'
          ) {
            await this.syncConfirmedCount(sessionId, txId);
          }
          return { participant: updated, changed: true };
        },
      );

    const participant = result.participant;
    const copy: Record<ParticipantAction, { title: string; body: string }> = {
      approve: {
        title: 'Entrada aprovada na Jogatina',
        body: `Sua entrada na Jogatina "${session!.title}" foi aprovada.`,
      },
      reject: {
        title: 'Solicitação recusada',
        body: `Sua solicitação para a Jogatina "${session!.title}" foi recusada.`,
      },
      remove: {
        title: 'Removido da Jogatina',
        body: `Você foi removido da Jogatina "${session!.title}".`,
      },
      cancel_invite: {
        title: 'Convite cancelado',
        body: `Seu convite para a Jogatina "${session!.title}" foi cancelado.`,
      },
    };
    if (result.changed) {
      await this.sessionNotifications.create({
        recipientProfileId: participant.profileId,
        senderProfileId: host.$id,
        type: 'session_rsvp',
        title: copy[action].title,
        body: copy[action].body,
        entityId: sessionId,
      });
      await this.emitTransition('GAMEPLAY_SESSION_PARTICIPANT_UPDATED', {
        sessionId,
        participantId,
        action,
        previousStatus,
        status: participant.status,
      });
    }
    return participant;
  }

  async inviteParticipants(
    userId: string,
    sessionId: string,
    dto: InviteGameplaySessionDto,
  ) {
    const host = await this.getProfileByUserId(userId);
    const session = await this.getSession(sessionId);
    this.assertMutable(session);
    if (session.hostProfileId !== host.$id) {
      throw new ForbiddenException('Somente o host pode enviar convites');
    }
    const invited = await this.inviteProfileIds(
      host,
      session,
      dto.invitedProfileIds,
      new Date().toISOString(),
    );
    return { invited };
  }

  async cancelSession(userId: string, sessionId: string) {
    const host = await this.getProfileByUserId(userId);
    let activeParticipants: GameplaySessionParticipants[] = [];
    const updated = await this.transactions.runInTransaction(
      async ({ txId }) => {
        const session = await this.getSession(sessionId, txId);
        this.assertMutable(session);
        if (session.hostProfileId !== host.$id) {
          throw new ForbiddenException(
            'Somente o host pode cancelar a Jogatina',
          );
        }
        activeParticipants = (
          await this.appwrite.tablesDB.listRows<GameplaySessionParticipants>({
            databaseId: GameplaySessionsService.DB_ID,
            tableId: GameplaySessionsService.PARTICIPANTS_TABLE,
            queries: [
              Query.equal('sessionId', sessionId),
              Query.equal('status', ['pending', 'invited', 'confirmed']),
              Query.limit(100),
            ],
            transactionId: txId,
          })
        ).rows.filter((participant) => !participant.isHost);

        const now = new Date().toISOString();
        await Promise.all(
          activeParticipants.map((participant) =>
            this.updateParticipantRow(participant.$id, 'cancelled', now, txId),
          ),
        );
        return await this.appwrite.tablesDB.updateRow<GameplaySessions>({
          databaseId: GameplaySessionsService.DB_ID,
          tableId: GameplaySessionsService.SESSIONS_TABLE,
          rowId: sessionId,
          data: { status: 'cancelled', confirmedCount: 1 },
          transactionId: txId,
        });
      },
    );

    await Promise.all(
      activeParticipants.map(async (participant) => {
        await this.sessionNotifications.create({
          recipientProfileId: participant.profileId,
          senderProfileId: host.$id,
          // Atualização da Jogatina, não lembrete: preferências de lembrete
          // não podem esconder um cancelamento.
          type: 'session_update',
          title: 'Jogatina cancelada',
          body: `A Jogatina "${updated.title}" foi cancelada pelo host.`,
          entityId: sessionId,
        });
        const target = await this.getProfileById(participant.profileId);
        if (target) {
          await this.sendEmailToProfile(
            target,
            `[Zetho] Jogatina cancelada: ${updated.title}`,
            this.emailTemplateService.renderSessionCancellationEmail({
              recipientName: target.gamertag,
              sessionTitle: updated.title,
              gameName: updated.gameName,
            }),
          );
        }
      }),
    );
    await this.emitTransition('GAMEPLAY_SESSION_CANCELLED', { sessionId });
    return updated;
  }

  async getNotifications(userId: string) {
    return this.sessionNotifications.getForUser(userId);
  }

  async markNotificationAsRead(userId: string, notificationId: string) {
    return this.sessionNotifications.markAsRead(userId, notificationId);
  }

  async deleteNotification(userId: string, notificationId: string) {
    return this.sessionNotifications.deleteOwned(userId, notificationId);
  }

  private async inviteProfileIds(
    host: UserProfiles,
    session: GameplaySessions,
    profileIds: string[],
    now: string,
  ) {
    const uniqueIds = [...new Set(profileIds)].filter(
      (profileId) => profileId !== host.$id,
    );
    const invited: GameplaySessionParticipants[] = [];
    const targets = await Promise.all(
      uniqueIds.map((profileId) => this.getProfileById(profileId)),
    );
    const missingProfileIndex = targets.findIndex((target) => !target);
    if (missingProfileIndex >= 0) {
      throw new BadRequestException(
        `Perfil convidado não encontrado: ${uniqueIds[missingProfileIndex]}`,
      );
    }
    // Bloqueio em qualquer sentido: o convite é ignorado sem avisar ninguém.
    const blocked = await Promise.all(
      uniqueIds.map((profileId) =>
        this.blocks.isBlockedBetween(host.$id, profileId),
      ),
    );

    for (const [index, profileId] of uniqueIds.entries()) {
      if (blocked[index]) continue;
      const participant = await this.transactions.runInTransaction(
        async ({ txId }) => {
          const currentSession = await this.getSession(session.$id, txId);
          this.assertMutable(currentSession);
          const existing = await this.findParticipant(
            session.$id,
            profileId,
            txId,
          );
          if (
            existing &&
            ['pending', 'invited', 'confirmed'].includes(existing.status)
          ) {
            return null;
          }
          if (existing) {
            return await this.updateParticipantRow(
              existing.$id,
              'invited',
              now,
              txId,
              true,
            );
          }
          return await this.appwrite.tablesDB.createRow<GameplaySessionParticipants>(
            {
              databaseId: GameplaySessionsService.DB_ID,
              tableId: GameplaySessionsService.PARTICIPANTS_TABLE,
              rowId: ID.unique(),
              data: {
                sessionId: session.$id,
                profileId,
                status: 'invited',
                isHost: false,
                invitedAt: now,
                respondedAt: null,
              },
              transactionId: txId,
            },
          );
        },
      );
      if (!participant) continue;
      invited.push(participant);
      await this.sessionNotifications.create({
        recipientProfileId: profileId,
        senderProfileId: host.$id,
        type: 'session_invite',
        title: 'Convite para uma Jogatina',
        body: `${host.gamertag} convidou você para a Jogatina "${session.title}" (${session.gameName}).`,
        entityId: session.$id,
      });
      const target = targets[index]!;
      if (target) {
        await this.sendEmailToProfile(
          target,
          `[Zetho] Convite para a Jogatina: ${session.title}`,
          this.emailTemplateService.renderSessionInviteEmail({
            recipientName: target.gamertag,
            hostName: host.gamertag,
            sessionTitle: session.title,
            gameName: session.gameName,
            scheduledAt: formatSessionDateTime(session.scheduledAt),
          }),
        );
      }
      await this.emitTransition('GAMEPLAY_SESSION_INVITED', {
        sessionId: session.$id,
        participantId: participant.$id,
      });
    }
    return invited;
  }

  private async syncConfirmedCount(sessionId: string, txId: string) {
    const confirmed =
      await this.appwrite.tablesDB.listRows<GameplaySessionParticipants>({
        databaseId: GameplaySessionsService.DB_ID,
        tableId: GameplaySessionsService.PARTICIPANTS_TABLE,
        queries: [
          Query.equal('sessionId', sessionId),
          Query.equal('status', 'confirmed'),
          Query.limit(100),
        ],
        transactionId: txId,
      });
    await this.appwrite.tablesDB.updateRow<GameplaySessions>({
      databaseId: GameplaySessionsService.DB_ID,
      tableId: GameplaySessionsService.SESSIONS_TABLE,
      rowId: sessionId,
      data: {
        confirmedCount: confirmed.total,
      },
      transactionId: txId,
    });
    return confirmed.total;
  }

  private async assertCapacity(session: GameplaySessions, txId: string) {
    const confirmed =
      await this.appwrite.tablesDB.listRows<GameplaySessionParticipants>({
        databaseId: GameplaySessionsService.DB_ID,
        tableId: GameplaySessionsService.PARTICIPANTS_TABLE,
        queries: [
          Query.equal('sessionId', session.$id),
          Query.equal('status', 'confirmed'),
          Query.limit(session.maxPlayers),
        ],
        transactionId: txId,
      });
    if (confirmed.total >= session.maxPlayers) {
      throw new BadRequestException('A Jogatina está lotada');
    }
  }

  private assertMutable(session: GameplaySessions) {
    if (session.status !== 'scheduled') {
      throw new BadRequestException('Esta Jogatina não aceita mais alterações');
    }
    if (new Date(session.scheduledAt).getTime() <= Date.now()) {
      throw new BadRequestException('Esta Jogatina já começou');
    }
  }

  private normalizeTitle(value: unknown) {
    const title = typeof value === 'string' ? value.trim() : '';
    if (!title) {
      throw new BadRequestException('Informe o título da Jogatina');
    }
    if (title.length > 255) {
      throw new BadRequestException('O título da Jogatina é longo demais');
    }
    return title;
  }

  /** Valida a edição antes de abrir a transação; `undefined` = sem mudança. */
  private normalizeSessionChanges(dto: UpdateGameplaySessionDto) {
    const changes: {
      title?: string;
      description?: string | null;
      scheduledAt?: string;
      maxPlayers?: number;
      tags?: string[] | null;
      voiceUrl?: string | null;
    } = {};
    if (dto.title !== undefined) changes.title = this.normalizeTitle(dto.title);
    if (dto.description !== undefined) {
      if (dto.description !== null && typeof dto.description !== 'string') {
        throw new BadRequestException('Descrição inválida');
      }
      const description = dto.description?.trim() || null;
      if (description && description.length > 2000) {
        throw new BadRequestException('A descrição é longa demais');
      }
      changes.description = description;
    }
    if (dto.scheduledAt !== undefined) {
      changes.scheduledAt = normalizeFutureScheduledAt(dto.scheduledAt);
    }
    if (dto.maxPlayers !== undefined) {
      const maxPlayers = Number(dto.maxPlayers);
      if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 100) {
        throw new BadRequestException('O limite de vagas deve ficar entre 2 e 100');
      }
      changes.maxPlayers = maxPlayers;
    }
    if (dto.tags !== undefined) changes.tags = normalizeTags(dto.tags);
    if (dto.voiceUrl !== undefined) {
      changes.voiceUrl = normalizeVoiceUrl(dto.voiceUrl);
    }
    return changes;
  }

  private async resolveInviteeIds(host: UserProfiles, profileIds: string[]) {
    const uniqueIds = [...new Set(profileIds)].filter(
      (profileId) => profileId && profileId !== host.$id,
    );
    const targets = await Promise.all(
      uniqueIds.map((profileId) => this.getProfileById(profileId)),
    );
    const missingIndex = targets.findIndex((target) => !target);
    if (missingIndex >= 0) {
      throw new BadRequestException(
        `Perfil convidado não encontrado: ${uniqueIds[missingIndex]}`,
      );
    }
    return uniqueIds;
  }

  private async countConfirmed(sessionId: string, txId: string) {
    const confirmed =
      await this.appwrite.tablesDB.listRows<GameplaySessionParticipants>({
        databaseId: GameplaySessionsService.DB_ID,
        tableId: GameplaySessionsService.PARTICIPANTS_TABLE,
        queries: [
          Query.equal('sessionId', sessionId),
          Query.equal('status', 'confirmed'),
          Query.limit(1),
        ],
        transactionId: txId,
      });
    return confirmed.total;
  }

  /**
   * Aviso de novo horário: no app para confirmados, convidados e pendentes;
   * por e-mail para confirmados e convidados, que já contavam com a data.
   */
  private async notifyReschedule(
    host: UserProfiles,
    previous: GameplaySessions,
    updated: GameplaySessions,
  ) {
    const related =
      await this.appwrite.tablesDB.listRows<GameplaySessionParticipants>({
        databaseId: GameplaySessionsService.DB_ID,
        tableId: GameplaySessionsService.PARTICIPANTS_TABLE,
        queries: [
          Query.equal('sessionId', updated.$id),
          Query.equal('status', ['confirmed', 'invited', 'pending']),
          Query.limit(100),
        ],
      });
    const when = formatSessionDateTime(updated.scheduledAt);
    const before = formatSessionDateTime(previous.scheduledAt);
    for (const participant of related.rows) {
      if (participant.isHost || participant.profileId === host.$id) continue;
      try {
        await this.sessionNotifications.create({
          recipientProfileId: participant.profileId,
          senderProfileId: host.$id,
          type: 'session_update',
          title: 'Horário da Jogatina alterado',
          body: `A Jogatina "${updated.title}" foi remarcada para ${when}.`,
          entityId: updated.$id,
        });
      } catch (error) {
        this.logger.error(
          `Falha ao avisar ${participant.profileId} sobre o novo horário`,
          error,
        );
      }
      if (participant.status === 'pending') continue;
      const target = await this.getProfileById(participant.profileId);
      if (!target) continue;
      await this.sendEmailToProfile(
        target,
        `[Zetho] Novo horário da Jogatina: ${updated.title}`,
        this.emailTemplateService.renderSessionRescheduledEmail({
          recipientName: target.gamertag,
          sessionTitle: updated.title,
          gameName: updated.gameName,
          previousScheduledAt: before,
          scheduledAt: when,
        }),
      );
    }
  }

  private async getSession(sessionId: string, transactionId?: string) {
    try {
      return await this.appwrite.tablesDB.getRow<GameplaySessions>({
        databaseId: GameplaySessionsService.DB_ID,
        tableId: GameplaySessionsService.SESSIONS_TABLE,
        rowId: sessionId,
        transactionId,
      });
    } catch {
      throw new NotFoundException('Jogatina não encontrada');
    }
  }

  private async findParticipant(
    sessionId: string,
    profileId: string,
    transactionId?: string,
  ): Promise<GameplaySessionParticipants | null> {
    const result =
      await this.appwrite.tablesDB.listRows<GameplaySessionParticipants>({
        databaseId: GameplaySessionsService.DB_ID,
        tableId: GameplaySessionsService.PARTICIPANTS_TABLE,
        queries: [
          Query.equal('sessionId', sessionId),
          Query.equal('profileId', profileId),
          Query.limit(1),
        ],
        transactionId,
      });
    return result.rows[0] ?? null;
  }

  private async getParticipantById(
    participantId: string,
    transactionId?: string,
  ) {
    try {
      return await this.appwrite.tablesDB.getRow<GameplaySessionParticipants>({
        databaseId: GameplaySessionsService.DB_ID,
        tableId: GameplaySessionsService.PARTICIPANTS_TABLE,
        rowId: participantId,
        transactionId,
      });
    } catch {
      throw new NotFoundException('Participante não encontrado');
    }
  }

  private async updateParticipantRow(
    participantId: string,
    status: GameplaySessionParticipantStatus,
    now: string,
    transactionId: string,
    resetInvitation = false,
  ) {
    return await this.appwrite.tablesDB.updateRow<GameplaySessionParticipants>({
      databaseId: GameplaySessionsService.DB_ID,
      tableId: GameplaySessionsService.PARTICIPANTS_TABLE,
      rowId: participantId,
      data: {
        status,
        invitedAt: resetInvitation ? now : undefined,
        respondedAt: status === 'pending' || status === 'invited' ? null : now,
      },
      transactionId,
    });
  }

  private async emitTransition(type: string, payload: object) {
    await this.outbox.enqueueImmediate({ type, payload });
  }

  private async resolveGame(dto: CreateGameplaySessionDto) {
    let name = dto.gameName;
    let coverUrl = dto.gameCoverUrl ?? null;
    if (!name) {
      try {
        const game = await this.appwrite.tablesDB.getRow<
          Models.Row & { name: string; coverUrl?: string }
        >({
          databaseId: GameplaySessionsService.DB_ID,
          tableId: 'games',
          rowId: dto.gameId,
        });
        name = game.name;
        coverUrl ??= game.coverUrl ?? null;
      } catch {
        name = 'Jogo';
      }
    }
    return { name: name || 'Jogo', coverUrl };
  }

  private async getProfileByUserId(userId: string): Promise<UserProfiles> {
    const result = await this.appwrite.tablesDB.listRows<UserProfiles>({
      databaseId: GameplaySessionsService.DB_ID,
      tableId: 'user_profiles',
      queries: [Query.equal('userId', userId), Query.limit(1)],
    });
    if (!result.rows.length) {
      throw new NotFoundException('Perfil do usuário não encontrado');
    }
    return result.rows[0];
  }

  private async getProfileById(
    profileId: string,
  ): Promise<UserProfiles | null> {
    try {
      return await this.appwrite.tablesDB.getRow<UserProfiles>({
        databaseId: GameplaySessionsService.DB_ID,
        tableId: 'user_profiles',
        rowId: profileId,
      });
    } catch {
      return null;
    }
  }

  private async sendEmailToProfile(
    target: UserProfiles,
    subject: string,
    htmlContent: string,
  ) {
    await sendGameplaySessionEmail(
      this.appwrite,
      this.logger,
      target,
      subject,
      htmlContent,
    );
  }
}

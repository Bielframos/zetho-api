import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { TransactionService } from 'src/infra/appwrite/transaction.service';
import { OutboxService } from 'src/infra/events/outbox.service';
import type {
  GameplaySessionParticipants,
  GameplaySessions,
  UserProfiles,
} from 'src/infra/appwrite/appwrite.d';
import { EmailTemplateService } from '../notifications/email-template.service';
import { GameplaySessionNotificationsService } from './gameplay-session-notifications.service';
import { sendGameplaySessionEmail } from './gameplay-session-email';
import {
  formatSessionDateTime,
  SESSION_ACTIVE_WINDOW_MS,
  SESSION_REMINDER_LEAD_MS,
  sessionReminderNotificationId,
} from './gameplay-session.rules';

export type SessionReminderDuePayload = {
  sessionId: string;
  scheduledAt: string;
};

/**
 * Ciclo de vida das Jogatinas, executado uma vez por minuto:
 *
 * 1. concluída: agendada ou ativa cujo início passou há mais de
 *    `SESSION_ACTIVE_WINDOW_MS` (emite `GAMEPLAY_SESSION_COMPLETED`, consumido
 *    pelas conquistas);
 * 2. ativa: agendada cujo horário de início chegou;
 * 3. lembrete: agendada que começa em até `SESSION_REMINDER_LEAD_MS` e ainda
 *    não teve lembrete para o horário atual. A reivindicação grava
 *    `reminderSentAt` e enfileira `GAMEPLAY_SESSION_REMINDER_DUE` na mesma
 *    transação; a entrega (handler do outbox) calcula os destinatários na hora,
 *    então quem saiu, foi removido ou teve a Jogatina cancelada não recebe.
 *
 * Esta é a única rotina agendada do módulo e o único handler de outbox dele.
 */
@Injectable()
export class GameplaySessionLifecycleService implements OnModuleInit {
  static readonly REMINDER_EVENT = 'GAMEPLAY_SESSION_REMINDER_DUE';
  private static readonly DB_ID = 'app';
  private static readonly SESSIONS_TABLE = 'gameplay_sessions';
  private static readonly PARTICIPANTS_TABLE = 'gameplay_session_participants';
  private static readonly BATCH_SIZE = 50;

  private readonly logger = new Logger(GameplaySessionLifecycleService.name);
  private running = false;

  constructor(
    private readonly appwrite: Appwrite,
    private readonly transactions: TransactionService,
    private readonly outbox: OutboxService,
    private readonly emailTemplateService: EmailTemplateService,
    private readonly sessionNotifications: GameplaySessionNotificationsService,
  ) {}

  onModuleInit() {
    this.outbox.registerHandler(
      GameplaySessionLifecycleService.REMINDER_EVENT,
      async (payload: SessionReminderDuePayload) => {
        await this.deliverReminder(payload);
      },
    );
  }

  /** Sem parâmetros: o agendador chama o método com argumentos próprios. */
  @Cron(CronExpression.EVERY_MINUTE)
  async advanceLifecycle() {
    await this.runLifecycle(new Date());
  }

  async runLifecycle(now: Date) {
    // Evita duas execuções sobrepostas na mesma instância quando um minuto
    // não basta; entre instâncias, cada transição relê a linha na transação.
    if (this.running) return;
    this.running = true;
    try {
      await this.runStep('concluir Jogatinas encerradas', () =>
        this.completeFinishedSessions(now),
      );
      await this.runStep('iniciar Jogatinas', () => this.startDueSessions(now));
      await this.runStep('reivindicar lembretes', () =>
        this.claimDueReminders(now),
      );
    } finally {
      this.running = false;
    }
  }

  async completeFinishedSessions(now: Date) {
    const cutoff = now.getTime() - SESSION_ACTIVE_WINDOW_MS;
    const due = await this.listSessions([
      Query.equal('status', ['scheduled', 'active']),
      Query.lessThan('scheduledAt', new Date(cutoff).toISOString()),
      Query.orderAsc('scheduledAt'),
      Query.limit(GameplaySessionLifecycleService.BATCH_SIZE),
    ]);
    for (const candidate of due) {
      await this.forSession(candidate, 'concluir', async (txId) => {
        const session = await this.getSession(candidate.$id, txId);
        if (!['scheduled', 'active'].includes(session.status)) return;
        if (new Date(session.scheduledAt).getTime() >= cutoff) return;
        await this.updateSession(session.$id, { status: 'completed' }, txId);
        await this.outbox.enqueue(txId, {
          type: 'GAMEPLAY_SESSION_COMPLETED',
          payload: {
            sessionId: session.$id,
            hostProfileId: session.hostProfileId,
            gameId: session.gameId,
          },
        });
      });
    }
  }

  async startDueSessions(now: Date) {
    const due = await this.listSessions([
      Query.equal('status', 'scheduled'),
      Query.lessThanEqual('scheduledAt', now.toISOString()),
      Query.orderAsc('scheduledAt'),
      Query.limit(GameplaySessionLifecycleService.BATCH_SIZE),
    ]);
    for (const candidate of due) {
      await this.forSession(candidate, 'iniciar', async (txId) => {
        const session = await this.getSession(candidate.$id, txId);
        if (session.status !== 'scheduled') return;
        if (new Date(session.scheduledAt).getTime() > now.getTime()) return;
        await this.updateSession(session.$id, { status: 'active' }, txId);
      });
    }
  }

  async claimDueReminders(now: Date) {
    const horizon = now.getTime() + SESSION_REMINDER_LEAD_MS;
    const due = await this.listSessions([
      Query.equal('status', 'scheduled'),
      Query.greaterThan('scheduledAt', now.toISOString()),
      Query.lessThanEqual('scheduledAt', new Date(horizon).toISOString()),
      Query.isNull('reminderSentAt'),
      Query.orderAsc('scheduledAt'),
      Query.limit(GameplaySessionLifecycleService.BATCH_SIZE),
    ]);
    for (const candidate of due) {
      await this.forSession(candidate, 'reivindicar lembrete', async (txId) => {
        const session = await this.getSession(candidate.$id, txId);
        const startsAt = new Date(session.scheduledAt).getTime();
        if (
          session.status !== 'scheduled' ||
          session.reminderSentAt ||
          startsAt <= now.getTime() ||
          startsAt > horizon
        ) {
          return;
        }
        await this.updateSession(
          session.$id,
          { reminderSentAt: now.toISOString() },
          txId,
        );
        await this.outbox.enqueue(txId, {
          type: GameplaySessionLifecycleService.REMINDER_EVENT,
          payload: {
            sessionId: session.$id,
            scheduledAt: session.scheduledAt,
          } satisfies SessionReminderDuePayload,
        });
      });
    }
  }

  /**
   * Entrega do lembrete (no app + e-mail) aos confirmados no momento da
   * entrega. O id determinístico da notificação é a chave de idempotência:
   * repetições (retry do outbox, duas instâncias) não duplicam aviso nem
   * e-mail. Ponto de extensão para preferências e push: cada destinatário
   * passa uma única vez pelo bloco marcado abaixo.
   */
  async deliverReminder(payload: SessionReminderDuePayload) {
    let session: GameplaySessions;
    try {
      session = await this.getSession(payload.sessionId);
    } catch {
      return;
    }
    const startsAt = new Date(session.scheduledAt).getTime();
    if (
      session.status !== 'scheduled' ||
      startsAt !== new Date(payload.scheduledAt).getTime() ||
      startsAt <= Date.now()
    ) {
      // Cancelada, remarcada (o novo horário terá o próprio lembrete) ou já
      // começou: o lembrete perdeu o sentido.
      return;
    }

    const confirmed =
      await this.appwrite.tablesDB.listRows<GameplaySessionParticipants>({
        databaseId: GameplaySessionLifecycleService.DB_ID,
        tableId: GameplaySessionLifecycleService.PARTICIPANTS_TABLE,
        queries: [
          Query.equal('sessionId', session.$id),
          Query.equal('status', 'confirmed'),
          Query.limit(100),
        ],
      });
    const minutes = Math.max(1, Math.round((startsAt - Date.now()) / 60_000));
    const countdown = `em ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}`;
    const when = formatSessionDateTime(session.scheduledAt);

    for (const participant of confirmed.rows) {
      // --- destinatário: aviso no app ---
      try {
        await this.sessionNotifications.create(
          {
            recipientProfileId: participant.profileId,
            senderProfileId: session.hostProfileId,
            type: 'session_reminder',
            title: 'Sua Jogatina começa em breve',
            body: `"${session.title}" (${session.gameName}) começa ${countdown} — ${when}.`,
            entityId: session.$id,
          },
          {
            rowId: sessionReminderNotificationId(
              session.$id,
              session.scheduledAt,
              participant.profileId,
            ),
          },
        );
      } catch (error) {
        if (this.isConflict(error)) continue; // já entregue antes
        throw error; // o outbox tenta de novo; os já avisados dão 409
      }
      // --- destinatário: e-mail (só depois de registrar o aviso no app) ---
      const profile = await this.getProfile(participant.profileId);
      if (!profile) continue;
      await sendGameplaySessionEmail(
        this.appwrite,
        this.logger,
        profile,
        `[Zetho] Sua Jogatina começa em breve: ${session.title}`,
        this.emailTemplateService.renderSessionStartReminderEmail({
          recipientName: profile.gamertag,
          sessionTitle: session.title,
          gameName: session.gameName,
          scheduledAt: `${countdown} — ${when}`,
        }),
      );
    }
  }

  private async runStep(label: string, step: () => Promise<void>) {
    try {
      await step();
    } catch (error) {
      this.logger.error(`Falha ao ${label}`, error);
    }
  }

  private async forSession(
    session: GameplaySessions,
    label: string,
    work: (txId: string) => Promise<void>,
  ) {
    try {
      await this.transactions.runInTransaction(({ txId }) => work(txId));
    } catch (error) {
      this.logger.error(`Falha ao ${label} a Jogatina ${session.$id}`, error);
    }
  }

  private async listSessions(queries: string[]) {
    return (
      await this.appwrite.tablesDB.listRows<GameplaySessions>({
        databaseId: GameplaySessionLifecycleService.DB_ID,
        tableId: GameplaySessionLifecycleService.SESSIONS_TABLE,
        queries,
      })
    ).rows;
  }

  private async getSession(sessionId: string, transactionId?: string) {
    return await this.appwrite.tablesDB.getRow<GameplaySessions>({
      databaseId: GameplaySessionLifecycleService.DB_ID,
      tableId: GameplaySessionLifecycleService.SESSIONS_TABLE,
      rowId: sessionId,
      transactionId,
    });
  }

  private async updateSession(
    sessionId: string,
    data: Partial<GameplaySessions>,
    transactionId: string,
  ) {
    await this.appwrite.tablesDB.updateRow<GameplaySessions>({
      databaseId: GameplaySessionLifecycleService.DB_ID,
      tableId: GameplaySessionLifecycleService.SESSIONS_TABLE,
      rowId: sessionId,
      data,
      transactionId,
    });
  }

  private async getProfile(profileId: string): Promise<UserProfiles | null> {
    try {
      return await this.appwrite.tablesDB.getRow<UserProfiles>({
        databaseId: GameplaySessionLifecycleService.DB_ID,
        tableId: 'user_profiles',
        rowId: profileId,
      });
    } catch {
      return null;
    }
  }

  private isConflict(error: unknown) {
    return (
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 409
    );
  }
}

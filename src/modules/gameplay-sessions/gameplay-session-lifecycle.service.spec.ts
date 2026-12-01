import 'reflect-metadata';
import { CacheModule } from '@nestjs/cache-manager';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { CronExpression } from '@nestjs/schedule';
import { SCHEDULE_CRON_OPTIONS } from '@nestjs/schedule/dist/schedule.constants';
import { Test } from '@nestjs/testing';
import {
  MemoryRow,
  MemoryTablesDB,
  serializedTransactions,
} from '../../../test/support/memory-tables-db';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { TransactionService } from 'src/infra/appwrite/transaction.service';
import { EventsModule } from 'src/infra/events/events.module';
import { OutboxService } from 'src/infra/events/outbox.service';
import { EmailTemplateService } from '../notifications/email-template.service';
import { GameplaySessionLifecycleService } from './gameplay-session-lifecycle.service';
import { GameplaySessionNotificationsService } from './gameplay-session-notifications.service';
import { GameplaySessionQueriesService } from './gameplay-session-queries.service';
import { GameplaySessionsModule } from './gameplay-sessions.module';
import { GameplaySessionsService } from './gameplay-sessions.service';
import { SESSION_ACTIVE_WINDOW_MS } from './gameplay-session.rules';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type OutboxEvent = { type: string; payload: any };

describe('GameplaySessionLifecycleService', () => {
  let db: MemoryTablesDB;
  let lifecycle: GameplaySessionLifecycleService;
  let sessionsService: GameplaySessionsService;
  let createEmail: jest.Mock;
  let enqueued: OutboxEvent[];
  let handlers: Map<string, (payload: any) => Promise<void>>;

  const host = { $id: 'host-profile', userId: 'host-user', gamertag: 'Host' };
  const guest = { $id: 'guest-profile', userId: 'guest-user', gamertag: 'Guest' };
  const other = { $id: 'other-profile', userId: 'other-user', gamertag: 'Other' };
  const fourth = { $id: 'fourth-profile', userId: 'fourth-user', gamertag: 'Fourth' };

  beforeEach(() => {
    db = new MemoryTablesDB();
    db.seed('user_profiles', [host, guest, other, fourth] as MemoryRow[]);
    db.seed('gameplay_sessions', []);
    db.seed('gameplay_session_participants', []);
    db.seed('notifications', []);
    enqueued = [];
    handlers = new Map();
    createEmail = jest.fn().mockResolvedValue({});
    const appwrite = { tablesDB: db, messaging: { createEmail } };
    const outbox = {
      registerHandler: jest.fn((type: string, handler: any) =>
        handlers.set(type, handler),
      ),
      enqueue: jest.fn(async (_txId: string, event: OutboxEvent) => {
        enqueued.push(event);
      }),
      enqueueImmediate: jest.fn().mockResolvedValue(undefined),
    };
    const blocks = {
      isBlockedBetween: jest.fn().mockResolvedValue(false),
      assertCanInteract: jest.fn().mockResolvedValue(undefined),
      hiddenForProfile: jest
        .fn()
        .mockResolvedValue({ hidesProfile: () => false }),
    };
    const transactions = serializedTransactions(db);
    const notifications = new GameplaySessionNotificationsService(
      appwrite as never,
      blocks as never,
    );
    const emailTemplates = new EmailTemplateService();
    lifecycle = new GameplaySessionLifecycleService(
      appwrite as never,
      transactions as never,
      outbox as never,
      emailTemplates,
      notifications,
    );
    lifecycle.onModuleInit();
    sessionsService = new GameplaySessionsService(
      appwrite as never,
      emailTemplates,
      outbox as never,
      transactions as never,
      new GameplaySessionQueriesService(appwrite as never),
      notifications,
      blocks as never,
    );
  });

  const sessionRow = (id: string) =>
    db.rows('gameplay_sessions').find((row) => row.$id === id)!;
  const reminders = () =>
    db.rows('notifications').filter((row) => row.type === 'session_reminder');

  async function create(startsInMs: number, privacy: 'public' | 'closed' = 'public') {
    return await sessionsService.createSession('host-user', {
      gameId: 'game-1',
      gameName: 'Game',
      title: 'Ranked',
      scheduledAt: new Date(Date.now() + startsInMs).toISOString(),
      privacy,
      maxPlayers: 5,
    });
  }

  async function confirm(sessionId: string, userId: string) {
    const pending = await sessionsService.requestToJoin(userId, sessionId);
    await sessionsService.updateParticipant(
      'host-user',
      sessionId,
      pending.$id,
      'approve',
    );
  }

  /** Executa os eventos de lembrete enfileirados, como o outbox faria. */
  async function deliverQueuedReminders() {
    const due = enqueued.filter(
      (event) => event.type === GameplaySessionLifecycleService.REMINDER_EVENT,
    );
    enqueued = enqueued.filter((event) => !due.includes(event));
    for (const event of due) {
      await handlers.get(event.type)!(event.payload);
    }
  }

  describe('transições agendada → ativa → concluída', () => {
    it('ativa no início e conclui só depois da janela, emitindo o evento', async () => {
      const session = await create(2 * HOUR);
      const start = new Date(sessionRow(session.$id).scheduledAt).getTime();

      await lifecycle.runLifecycle(new Date(start - MINUTE));
      expect(sessionRow(session.$id).status).toBe('scheduled');

      await lifecycle.runLifecycle(new Date(start));
      expect(sessionRow(session.$id).status).toBe('active');
      expect(enqueued.map((event) => event.type)).not.toContain(
        'GAMEPLAY_SESSION_COMPLETED',
      );

      await lifecycle.runLifecycle(
        new Date(start + SESSION_ACTIVE_WINDOW_MS - MINUTE),
      );
      expect(sessionRow(session.$id).status).toBe('active');

      await lifecycle.runLifecycle(
        new Date(start + SESSION_ACTIVE_WINDOW_MS + MINUTE),
      );
      expect(sessionRow(session.$id).status).toBe('completed');
      expect(enqueued).toContainEqual({
        type: 'GAMEPLAY_SESSION_COMPLETED',
        payload: {
          sessionId: session.$id,
          hostProfileId: host.$id,
          gameId: 'game-1',
        },
      });

      // Rodar de novo não repete o evento de conclusão.
      await lifecycle.runLifecycle(
        new Date(start + SESSION_ACTIVE_WINDOW_MS + 2 * MINUTE),
      );
      expect(
        enqueued.filter((event) => event.type === 'GAMEPLAY_SESSION_COMPLETED'),
      ).toHaveLength(1);
    });

    it('conclui direto uma agendada que ficou para trás da janela', async () => {
      const session = await create(HOUR);
      const start = new Date(sessionRow(session.$id).scheduledAt).getTime();
      await lifecycle.runLifecycle(new Date(start + SESSION_ACTIVE_WINDOW_MS + HOUR));
      expect(sessionRow(session.$id).status).toBe('completed');
    });

    it('não mexe em canceladas', async () => {
      const session = await create(HOUR);
      await sessionsService.cancelSession('host-user', session.$id);
      const start = new Date(sessionRow(session.$id).scheduledAt).getTime();
      await lifecycle.runLifecycle(new Date(start + SESSION_ACTIVE_WINDOW_MS + HOUR));
      expect(sessionRow(session.$id).status).toBe('cancelled');
      expect(enqueued).toHaveLength(0);
    });

    it('bloqueia mudanças de participantes enquanto ativa', async () => {
      const session = await create(HOUR);
      const start = new Date(sessionRow(session.$id).scheduledAt).getTime();
      await lifecycle.runLifecycle(new Date(start));
      await expect(
        sessionsService.requestToJoin('guest-user', session.$id),
      ).rejects.toThrow('não aceita mais alterações');
    });

    it('não roda duas vezes ao mesmo tempo na mesma instância', async () => {
      await create(HOUR);
      const listRows = jest.spyOn(db, 'listRows');
      const now = new Date();
      await Promise.all([lifecycle.runLifecycle(now), lifecycle.runLifecycle(now)]);
      const sessionQueries = listRows.mock.calls.filter(
        ([params]) => params.tableId === 'gameplay_sessions',
      );
      expect(sessionQueries).toHaveLength(3); // um por etapa
    });
  });

  describe('lembretes antecipados', () => {
    it('reivindica o lembrete 1 hora antes e uma única vez', async () => {
      const soon = await create(50 * MINUTE);
      const later = await create(2 * HOUR);
      const now = new Date();

      await lifecycle.runLifecycle(now);
      await lifecycle.runLifecycle(new Date(now.getTime() + MINUTE));

      expect(sessionRow(soon.$id).reminderSentAt).toEqual(expect.any(String));
      expect(sessionRow(later.$id).reminderSentAt).toBeUndefined();
      const claims = enqueued.filter(
        (event) => event.type === GameplaySessionLifecycleService.REMINDER_EVENT,
      );
      expect(claims).toEqual([
        {
          type: GameplaySessionLifecycleService.REMINDER_EVENT,
          payload: {
            sessionId: soon.$id,
            scheduledAt: sessionRow(soon.$id).scheduledAt,
          },
        },
      ]);
    });

    it('avisa no app e por e-mail, antes do início, só os confirmados', async () => {
      const session = await create(45 * MINUTE);
      await confirm(session.$id, 'guest-user');
      await confirm(session.$id, 'other-user');
      await confirm(session.$id, 'fourth-user');
      await sessionsService.leave('other-user', session.$id);
      const fourthRow = db
        .rows('gameplay_session_participants')
        .find((row) => row.profileId === fourth.$id)!;
      await sessionsService.updateParticipant(
        'host-user',
        session.$id,
        fourthRow.$id,
        'remove',
      );
      createEmail.mockClear();

      await lifecycle.runLifecycle(new Date());
      await deliverQueuedReminders();

      expect(reminders().map((row) => row.recipientProfileId).sort()).toEqual(
        [guest.$id, host.$id].sort(),
      );
      expect(reminders()[0]).toEqual(
        expect.objectContaining({
          entityId: session.$id,
          title: 'Sua Jogatina começa em breve',
          body: expect.stringContaining('começa em 45 minutos'),
        }),
      );
      const emailed = createEmail.mock.calls.map((call) => call[4][0]).sort();
      expect(emailed).toEqual(['guest-user', 'host-user']);
      // Envio imediato: nenhum e-mail fica agendado para depois.
      expect(createEmail.mock.calls.every((call) => call[11] === undefined)).toBe(
        true,
      );
    });

    it('não repete aviso nem e-mail quando a entrega roda de novo', async () => {
      const session = await create(30 * MINUTE);
      await confirm(session.$id, 'guest-user');
      await lifecycle.runLifecycle(new Date());
      const [event] = enqueued.filter(
        (item) => item.type === GameplaySessionLifecycleService.REMINDER_EVENT,
      );
      createEmail.mockClear();

      await lifecycle.deliverReminder(event.payload);
      await lifecycle.deliverReminder(event.payload);

      expect(reminders()).toHaveLength(2);
      expect(createEmail).toHaveBeenCalledTimes(2);
    });

    it('retoma uma entrega interrompida sem duplicar os já avisados', async () => {
      const session = await create(30 * MINUTE);
      await confirm(session.$id, 'guest-user');
      await lifecycle.runLifecycle(new Date());
      const [event] = enqueued.filter(
        (item) => item.type === GameplaySessionLifecycleService.REMINDER_EVENT,
      );
      const createRow = db.createRow.bind(db);
      let calls = 0;
      jest.spyOn(db, 'createRow').mockImplementation(async (params: any) => {
        if (params.tableId === 'notifications' && ++calls === 2) {
          throw Object.assign(new Error('Appwrite fora do ar'), { code: 503 });
        }
        return createRow(params);
      });
      createEmail.mockClear();

      await expect(lifecycle.deliverReminder(event.payload)).rejects.toThrow(
        'fora do ar',
      );
      await lifecycle.deliverReminder(event.payload);

      expect(reminders()).toHaveLength(2);
      expect(createEmail).toHaveBeenCalledTimes(2);
    });

    it('não entrega se a Jogatina foi cancelada depois da reivindicação', async () => {
      const session = await create(30 * MINUTE);
      await confirm(session.$id, 'guest-user');
      await lifecycle.runLifecycle(new Date());
      await sessionsService.cancelSession('host-user', session.$id);
      createEmail.mockClear();

      await deliverQueuedReminders();

      expect(reminders()).toHaveLength(0);
      expect(createEmail).not.toHaveBeenCalled();
    });

    it('reagendar descarta o lembrete antigo e rearma para o novo horário', async () => {
      const session = await create(30 * MINUTE);
      await confirm(session.$id, 'guest-user');
      await lifecycle.runLifecycle(new Date());
      const nextStart = Date.now() + 5 * HOUR;
      await sessionsService.updateSession('host-user', session.$id, {
        scheduledAt: new Date(nextStart).toISOString(),
      });

      await deliverQueuedReminders(); // evento do horário antigo
      expect(reminders()).toHaveLength(0);
      expect(sessionRow(session.$id).reminderSentAt).toBeNull();

      await lifecycle.runLifecycle(new Date(nextStart - 2 * HOUR));
      expect(sessionRow(session.$id).reminderSentAt).toBeNull();

      jest.useFakeTimers({ now: nextStart - 40 * MINUTE, doNotFake: ['nextTick', 'setImmediate'] });
      try {
        await lifecycle.runLifecycle(new Date());
        await deliverQueuedReminders();
      } finally {
        jest.useRealTimers();
      }
      expect(reminders().map((row) => row.recipientProfileId).sort()).toEqual(
        [guest.$id, host.$id].sort(),
      );
    });

    it('não entrega depois que a Jogatina começou', async () => {
      const session = await create(30 * MINUTE);
      await lifecycle.runLifecycle(new Date());
      sessionRow(session.$id).scheduledAt = new Date(Date.now() - MINUTE).toISOString();
      const [event] = enqueued;
      await lifecycle.deliverReminder({
        ...event.payload,
        scheduledAt: sessionRow(session.$id).scheduledAt,
      });
      expect(reminders()).toHaveLength(0);
    });
  });

  describe('registro único de rotina e handler', () => {
    it('agenda apenas o ciclo de vida, uma vez por minuto', () => {
      expect(
        Reflect.getMetadata(
          SCHEDULE_CRON_OPTIONS,
          GameplaySessionLifecycleService.prototype.advanceLifecycle,
        ),
      ).toMatchObject({ cronTime: CronExpression.EVERY_MINUTE });

      const providers = Reflect.getMetadata(
        MODULE_METADATA.PROVIDERS,
        GameplaySessionsModule,
      ) as Array<new (...args: never[]) => unknown>;
      expect(
        providers.filter((provider) => provider === GameplaySessionLifecycleService),
      ).toHaveLength(1);

      const cronMethods = providers.flatMap((provider) =>
        Object.getOwnPropertyNames(provider.prototype).filter((name) => {
          const method = (provider.prototype as Record<string, unknown>)[name];
          return (
            typeof method === 'function' &&
            Reflect.getMetadata(SCHEDULE_CRON_OPTIONS, method) !== undefined
          );
        }),
      );
      expect(cronMethods).toEqual(['advanceLifecycle']);
    });

    it('registra o handler do lembrete uma única vez ao iniciar o módulo', async () => {
      const registerHandler = jest.fn();
      const module = await Test.createTestingModule({
        imports: [
          CacheModule.register({ isGlobal: true }),
          EventsModule,
          GameplaySessionsModule,
        ],
      })
        .overrideProvider(Appwrite)
        .useValue({ tablesDB: {}, messaging: {} })
        .overrideProvider(TransactionService)
        .useValue({ runInTransaction: jest.fn() })
        .overrideProvider(OutboxService)
        .useValue({ registerHandler, enqueue: jest.fn(), enqueueImmediate: jest.fn() })
        .compile();

      await module.init();

      const reminderRegistrations = registerHandler.mock.calls.filter(
        ([type]) => type === GameplaySessionLifecycleService.REMINDER_EVENT,
      );
      expect(reminderRegistrations).toHaveLength(1);
      await module.close();
    });
  });
});

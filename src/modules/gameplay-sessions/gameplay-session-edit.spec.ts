import {
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import {
  MemoryRow,
  MemoryTablesDB,
  serializedTransactions,
} from '../../../test/support/memory-tables-db';
import { EmailTemplateService } from '../notifications/email-template.service';
import { GameplaySessionNotificationsService } from './gameplay-session-notifications.service';
import { GameplaySessionQueriesService } from './gameplay-session-queries.service';
import { GameplaySessionsService } from './gameplay-sessions.service';

const HOUR = 60 * 60_000;

describe('GameplaySessionsService — edição, link de voz, convites e listas', () => {
  let db: MemoryTablesDB;
  let service: GameplaySessionsService;
  let queries: GameplaySessionQueriesService;
  let outbox: { enqueueImmediate: jest.Mock; enqueue: jest.Mock };
  let createEmail: jest.Mock;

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
    outbox = {
      enqueueImmediate: jest.fn().mockResolvedValue(undefined),
      enqueue: jest.fn().mockResolvedValue(undefined),
    };
    createEmail = jest.fn().mockResolvedValue({});
    const appwrite = { tablesDB: db, messaging: { createEmail } };
    const blocks = {
      isBlockedBetween: jest.fn().mockResolvedValue(false),
      assertCanInteract: jest.fn().mockResolvedValue(undefined),
      hiddenForProfile: jest
        .fn()
        .mockResolvedValue({ hidesProfile: () => false }),
    };
    queries = new GameplaySessionQueriesService(appwrite as never);
    service = new GameplaySessionsService(
      appwrite as never,
      new EmailTemplateService(),
      outbox as never,
      serializedTransactions(db) as never,
      queries,
      new GameplaySessionNotificationsService(
        appwrite as never,
        blocks as never,
      ),
      blocks as never,
    );
  });

  const sessions = () => db.rows('gameplay_sessions');
  const participants = () => db.rows('gameplay_session_participants');
  const notifications = () => db.rows('notifications');

  async function create(
    overrides: Partial<Parameters<GameplaySessionsService['createSession']>[1]> = {},
  ) {
    return await service.createSession('host-user', {
      gameId: 'game-1',
      gameName: 'Game',
      title: 'Ranked',
      scheduledAt: new Date(Date.now() + 24 * HOUR).toISOString(),
      privacy: 'public',
      maxPlayers: 4,
      ...overrides,
    });
  }

  async function confirm(sessionId: string, userId: string) {
    const pending = await service.requestToJoin(userId, sessionId);
    await service.updateParticipant('host-user', sessionId, pending.$id, 'approve');
  }

  describe('edição pelo anfitrião', () => {
    it('atualiza título, descrição, vagas e tags sem avisar ninguém', async () => {
      const session = await create();
      await confirm(session.$id, 'guest-user');
      const before = notifications().length;

      const updated = await service.updateSession('host-user', session.$id, {
        title: '  Ranked de sábado ',
        description: 'Somente com microfone',
        maxPlayers: 6,
        tags: ['PVP', 'PVP', 'Casual'],
      });

      expect(updated).toEqual(
        expect.objectContaining({
          title: 'Ranked de sábado',
          description: 'Somente com microfone',
          maxPlayers: 6,
          tags: ['PVP', 'Casual'],
        }),
      );
      expect(notifications()).toHaveLength(before);
      expect(outbox.enqueueImmediate).toHaveBeenCalledWith({
        type: 'GAMEPLAY_SESSION_UPDATED',
        payload: expect.objectContaining({
          sessionId: session.$id,
          changedFields: expect.arrayContaining(['title', 'maxPlayers']),
        }),
      });
    });

    it('não grava nada quando a edição não muda valores', async () => {
      const session = await create();
      outbox.enqueueImmediate.mockClear();
      const result = await service.updateSession('host-user', session.$id, {
        title: 'Ranked',
        maxPlayers: 4,
      });
      expect(result.$updatedAt).toBe(session.$updatedAt);
      expect(outbox.enqueueImmediate).not.toHaveBeenCalled();
    });

    it('nega edição a quem não é anfitrião, inclusive confirmados', async () => {
      const session = await create();
      await confirm(session.$id, 'guest-user');
      await expect(
        service.updateSession('guest-user', session.$id, { title: 'Meu' }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        service.updateSession('other-user', session.$id, { title: 'Meu' }),
      ).rejects.toThrow(ForbiddenException);
      expect(sessions()[0].title).toBe('Ranked');
    });

    it.each([
      ['cancelada', { status: 'cancelled' }],
      ['ativa', { status: 'active' }],
      ['concluída', { status: 'completed' }],
      ['já iniciada', { scheduledAt: new Date(Date.now() - 60_000).toISOString() }],
    ])('só edita Jogatinas agendadas (recusa %s)', async (_label, patch) => {
      const session = await create();
      Object.assign(sessions()[0], patch);
      await expect(
        service.updateSession('host-user', session.$id, { title: 'Outra' }),
      ).rejects.toThrow(BadRequestException);
      expect(sessions()[0].title).toBe('Ranked');
    });

    it('não deixa as vagas ficarem abaixo dos confirmados', async () => {
      const session = await create();
      await confirm(session.$id, 'guest-user');
      await confirm(session.$id, 'other-user');

      await expect(
        service.updateSession('host-user', session.$id, { maxPlayers: 2 }),
      ).rejects.toThrow(/3 participantes confirmados/);
      await expect(
        service.updateSession('host-user', session.$id, { maxPlayers: 3 }),
      ).resolves.toEqual(expect.objectContaining({ maxPlayers: 3 }));
    });

    it('rejeita valores inválidos antes de gravar', async () => {
      const session = await create();
      await expect(
        service.updateSession('host-user', session.$id, { title: '   ' }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.updateSession('host-user', session.$id, {
          scheduledAt: new Date(Date.now() - HOUR).toISOString(),
        }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.updateSession('host-user', session.$id, { maxPlayers: 1 }),
      ).rejects.toThrow(BadRequestException);
    });

    it('ao mudar o horário avisa os envolvidos e rearma o lembrete', async () => {
      const session = await create({ privacy: 'public' });
      await confirm(session.$id, 'guest-user');
      await service.requestToJoin('other-user', session.$id); // pendente
      await service.inviteParticipants('host-user', session.$id, {
        invitedProfileIds: [fourth.$id],
      });
      sessions()[0].reminderSentAt = new Date().toISOString();
      const before = notifications().length;
      createEmail.mockClear();
      const nextStart = new Date(Date.now() + 48 * HOUR).toISOString();

      const updated = await service.updateSession('host-user', session.$id, {
        scheduledAt: nextStart,
      });

      expect(updated.scheduledAt).toBe(nextStart);
      expect(sessions()[0].reminderSentAt).toBeNull();
      const updates = notifications()
        .slice(before)
        .filter((row) => row.type === 'session_update');
      expect(updates.map((row) => row.recipientProfileId).sort()).toEqual(
        [fourth.$id, guest.$id, other.$id].sort(),
      );
      // E-mail para confirmados e convidados; pendente só recebe no app.
      const emailed = createEmail.mock.calls.map((call) => call[4][0]).sort();
      expect(emailed).toEqual(['fourth-user', 'guest-user']);
      expect(createEmail.mock.calls.every((call) => call.length <= 11)).toBe(
        true,
      );
    });

    it('normaliza o horário para UTC', async () => {
      const session = await create();
      const updated = await service.updateSession('host-user', session.$id, {
        scheduledAt: '2099-01-10T20:00:00-03:00',
      });
      expect(updated.scheduledAt).toBe('2099-01-10T23:00:00.000Z');
    });

    it('mantém vagas ≥ confirmados quando edição e aprovação disputam', async () => {
      const session = await create({ maxPlayers: 4 });
      await confirm(session.$id, 'guest-user');
      const pending = await service.requestToJoin('other-user', session.$id);

      const results = await Promise.allSettled([
        service.updateSession('host-user', session.$id, { maxPlayers: 2 }),
        service.updateParticipant('host-user', session.$id, pending.$id, 'approve'),
      ]);

      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      const row = sessions()[0];
      const confirmed = participants().filter(
        (participant) => participant.status === 'confirmed',
      ).length;
      expect(confirmed).toBeLessThanOrEqual(row.maxPlayers);
      expect(row.confirmedCount).toBe(confirmed);
    });

    it('recusa a edição que chega depois do cancelamento', async () => {
      const session = await create();
      const results = await Promise.allSettled([
        service.cancelSession('host-user', session.$id),
        service.updateSession('host-user', session.$id, { title: 'Tarde' }),
      ]);
      expect(results[0].status).toBe('fulfilled');
      expect(results[1].status).toBe('rejected');
      expect(sessions()[0]).toEqual(
        expect.objectContaining({ status: 'cancelled', title: 'Ranked' }),
      );
    });
  });

  describe('link de voz', () => {
    it('aceita apenas https e remove o link vazio', async () => {
      const session = await create({ voiceUrl: ' https://discord.gg/abc ' });
      expect(sessions()[0].voiceUrl).toBe('https://discord.gg/abc');

      for (const voiceUrl of [
        'http://discord.gg/abc',
        'javascript:alert(1)',
        'https://user:senha@discord.gg/abc',
        'discord.gg/abc',
      ]) {
        await expect(
          service.updateSession('host-user', session.$id, { voiceUrl }),
        ).rejects.toThrow(BadRequestException);
        await expect(create({ voiceUrl })).rejects.toThrow(BadRequestException);
      }

      await service.updateSession('host-user', session.$id, { voiceUrl: '' });
      expect(sessions()[0].voiceUrl).toBeNull();
    });

    it('não grava a coluna quando a Jogatina nasce sem link', async () => {
      await create();
      expect('voiceUrl' in sessions()[0]).toBe(false);
    });

    it('mostra o link só ao anfitrião e aos confirmados', async () => {
      const session = await create({
        privacy: 'closed',
        voiceUrl: 'https://discord.gg/abc',
      });
      await service.inviteParticipants('host-user', session.$id, {
        invitedProfileIds: [guest.$id, other.$id],
      });
      await service.respondToInvitation('guest-user', session.$id, 'accept');

      const forHost = await service.getSessionById('host-user', session.$id);
      const forConfirmed = await service.getSessionById('guest-user', session.$id);
      const forInvited = await service.getSessionById('other-user', session.$id);

      expect(forHost.voiceUrl).toBe('https://discord.gg/abc');
      expect(forConfirmed.voiceUrl).toBe('https://discord.gg/abc');
      expect('voiceUrl' in forInvited).toBe(false);
      expect('reminderSentAt' in forHost).toBe(false);
    });

    it('nunca expõe o link na página pública nem nas listas', async () => {
      const session = await create({ voiceUrl: 'https://discord.gg/abc' });
      await confirm(session.$id, 'guest-user');

      const publicDetail = await service.getPublicSessionById(
        'guest-user',
        session.$id,
      );
      const list = await service.listSessions('guest-user', { type: 'public' });
      const gameList = await service.listPublicUpcoming(undefined, {
        gameId: 'game-1',
      });

      expect('voiceUrl' in publicDetail).toBe(false);
      expect(list.rows.every((row) => !('voiceUrl' in row))).toBe(true);
      expect(gameList.rows.every((row) => !('voiceUrl' in row))).toBe(true);
    });
  });

  describe('convites na criação', () => {
    it.each(['public', 'closed'] as const)(
      'envia convites ao criar uma Jogatina %s',
      async (privacy) => {
        const session = await create({
          privacy,
          invitedProfileIds: [guest.$id, guest.$id, host.$id, other.$id],
        });
        expect(session.invitedCount).toBe(2);
        expect(
          participants()
            .filter((participant) => participant.status === 'invited')
            .map((participant) => participant.profileId)
            .sort(),
        ).toEqual([guest.$id, other.$id].sort());
        expect(
          notifications().filter((row) => row.type === 'session_invite'),
        ).toHaveLength(2);
      },
    );

    it('não cria a Jogatina quando um convidado não existe', async () => {
      await expect(
        create({ invitedProfileIds: [guest.$id, 'ghost-profile'] }),
      ).rejects.toThrow(BadRequestException);
      expect(sessions()).toHaveLength(0);
    });

    it('mantém a Jogatina criada se o envio dos convites falhar', async () => {
      jest
        .spyOn(service as any, 'inviteProfileIds')
        .mockRejectedValueOnce(new Error('Appwrite indisponível'));
      const session = await create({ invitedProfileIds: [guest.$id] });
      expect(session.invitationsFailed).toBe(true);
      expect(sessions()).toHaveLength(1);
    });

    it('não agenda e-mail de lembrete na criação', async () => {
      await create();
      expect(createEmail).not.toHaveBeenCalled();
    });
  });

  describe('listas separadas por próximas e passadas', () => {
    async function seedHistory() {
      const upcomingLate = await create({
        title: 'Depois',
        scheduledAt: new Date(Date.now() + 72 * HOUR).toISOString(),
      });
      const upcomingSoon = await create({
        title: 'Logo',
        scheduledAt: new Date(Date.now() + 2 * HOUR).toISOString(),
      });
      const past = await create({ title: 'Passada' });
      const cancelled = await create({ title: 'Cancelada' });
      const closed = await create({ title: 'Privada', privacy: 'closed' });
      Object.assign(db.rows('gameplay_sessions').find((s) => s.$id === past.$id)!, {
        status: 'completed',
        scheduledAt: new Date(Date.now() - 48 * HOUR).toISOString(),
      });
      Object.assign(
        db.rows('gameplay_sessions').find((s) => s.$id === cancelled.$id)!,
        {
          status: 'cancelled',
          scheduledAt: new Date(Date.now() - 24 * HOUR).toISOString(),
        },
      );
      return { upcomingLate, upcomingSoon, past, cancelled, closed };
    }

    it('separa próximas (ascendente) de passadas (descendente) e pagina', async () => {
      const seeded = await seedHistory();

      const upcoming = await service.listSessions('host-user', {
        type: 'hosted',
        when: 'upcoming',
        limit: 2,
        page: 1,
      });
      expect(upcoming.rows.map((row) => row.title)).toEqual(['Logo', 'Privada']);
      expect(upcoming).toEqual(
        expect.objectContaining({ total: 3, page: 1, limit: 2, hasMore: true }),
      );
      const second = await service.listSessions('host-user', {
        type: 'hosted',
        when: 'upcoming',
        limit: 2,
        page: 2,
      });
      expect(second.rows.map((row) => row.$id)).toEqual([seeded.upcomingLate.$id]);
      expect(second.hasMore).toBe(false);

      const past = await service.listSessions('host-user', {
        type: 'hosted',
        when: 'past',
      });
      expect(past.rows.map((row) => row.title)).toEqual(['Cancelada', 'Passada']);
    });

    it('distingue organizadas, participando, privadas e todas', async () => {
      const seeded = await seedHistory();
      await confirm(seeded.upcomingSoon.$id, 'guest-user');
      const othersPrivate = await service.createSession('other-user', {
        gameId: 'game-2',
        title: 'Privada de outra pessoa',
        scheduledAt: new Date(Date.now() + 5 * HOUR).toISOString(),
        privacy: 'closed',
        maxPlayers: 4,
      });

      const joined = await service.listSessions('guest-user', {
        type: 'joined',
        when: 'upcoming',
      });
      expect(joined.rows.map((row) => row.$id)).toEqual([seeded.upcomingSoon.$id]);

      const hostedByGuest = await service.listSessions('guest-user', {
        type: 'hosted',
        when: 'upcoming',
      });
      expect(hostedByGuest.total).toBe(0);

      const privateForHost = await service.listSessions('host-user', {
        type: 'private',
        when: 'upcoming',
      });
      expect(privateForHost.rows.map((row) => row.$id)).toEqual([seeded.closed.$id]);

      const allForHost = await service.listSessions('host-user', {
        type: 'all',
        when: 'upcoming',
      });
      const ids = allForHost.rows.map((row) => row.$id);
      expect(ids).toContain(seeded.closed.$id);
      expect(ids).toContain(seeded.upcomingSoon.$id);
      expect(ids).not.toContain(othersPrivate.$id);
      expect(ids).not.toContain(seeded.past.$id);
    });

    it('lista para visitantes só as próximas públicas do jogo', async () => {
      const seeded = await seedHistory();
      await service.createSession('other-user', {
        gameId: 'game-2',
        title: 'Outro jogo',
        scheduledAt: new Date(Date.now() + 3 * HOUR).toISOString(),
        privacy: 'public',
        maxPlayers: 4,
      });

      const result = await service.listPublicUpcoming(undefined, {
        gameId: 'game-1',
      });

      expect(result.rows.map((row) => row.$id)).toEqual([
        seeded.upcomingSoon.$id,
        seeded.upcomingLate.$id,
      ]);
      expect(result.rows[0].myParticipantStatus).toBeUndefined();
    });
  });
});

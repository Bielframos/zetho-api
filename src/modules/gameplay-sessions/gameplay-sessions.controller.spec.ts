import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppwriteSessionGuard } from 'src/common/guards/session.guard';
import { OptionalAppwriteSessionGuard } from 'src/common/guards/optional-session.guard';
import { GameplaySessionsController } from './gameplay-sessions.controller';
import { GameplaySessionsService } from './gameplay-sessions.service';

describe('GameplaySessionsController (rotas e validação)', () => {
  const service = {
    listSessions: jest.fn().mockResolvedValue({ rows: [] }),
    listPublicUpcoming: jest.fn().mockResolvedValue({ rows: [] }),
    getPublicSessionById: jest.fn().mockResolvedValue({}),
    getSessionById: jest.fn().mockResolvedValue({}),
    updateSession: jest.fn().mockResolvedValue({ $id: 's1' }),
    createSession: jest.fn().mockResolvedValue({ $id: 's1' }),
  };
  let app: INestApplication;

  beforeAll(async () => {
    const authenticate = (context: any) => {
      context.switchToHttp().getRequest().user = { $id: 'session-user' };
      return true;
    };
    const module = await Test.createTestingModule({
      controllers: [GameplaySessionsController],
      providers: [{ provide: GameplaySessionsService, useValue: service }],
    })
      .overrideGuard(AppwriteSessionGuard)
      .useValue({ canActivate: authenticate })
      .overrideGuard(OptionalAppwriteSessionGuard)
      .useValue({
        canActivate: (context: any) => {
          context.switchToHttp().getRequest().user = null;
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => jest.clearAllMocks());

  it('a lista pública por jogo não é capturada pela rota de detalhe', async () => {
    await request(app.getHttpServer())
      .get('/api/gameplay-sessions/public?gameId=game-1&limit=5')
      .expect(200);
    expect(service.listPublicUpcoming).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ gameId: 'game-1', limit: 5, page: 1 }),
    );
    expect(service.getSessionById).not.toHaveBeenCalled();
    expect(service.getPublicSessionById).not.toHaveBeenCalled();
  });

  it('valida tipo, período e paginação da listagem', async () => {
    await request(app.getHttpServer())
      .get('/api/gameplay-sessions?type=hosted&when=past&page=2&limit=10')
      .expect(200);
    expect(service.listSessions).toHaveBeenCalledWith(
      'session-user',
      expect.objectContaining({ type: 'hosted', when: 'past', page: 2, limit: 10 }),
    );
    for (const query of ['type=todas', 'when=ontem', 'limit=500', 'page=0']) {
      await request(app.getHttpServer())
        .get(`/api/gameplay-sessions?${query}`)
        .expect(400);
    }
  });

  it('valida a edição e descarta campos que não podem mudar', async () => {
    await request(app.getHttpServer())
      .patch('/api/gameplay-sessions/s1')
      .send({ title: 'Nova', privacy: 'closed', hostProfileId: 'x', voiceUrl: null })
      .expect(200);
    expect(service.updateSession).toHaveBeenCalledWith('session-user', 's1', {
      title: 'Nova',
      voiceUrl: null,
    });

    for (const body of [{ maxPlayers: 1 }, { title: '' }, { scheduledAt: 'amanhã' }]) {
      await request(app.getHttpServer())
        .patch('/api/gameplay-sessions/s1')
        .send(body)
        .expect(400);
    }
  });

  it('valida a criação antes de chegar ao serviço', async () => {
    await request(app.getHttpServer())
      .post('/api/gameplay-sessions')
      .send({ gameId: 'g', title: 'x', scheduledAt: 'amanhã', privacy: 'public', maxPlayers: 4 })
      .expect(400);
    expect(service.createSession).not.toHaveBeenCalled();
  });
});

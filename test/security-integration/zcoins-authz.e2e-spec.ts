import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  INestApplication,
  UnauthorizedException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { ZCoinsController } from '../../src/modules/zcoins/zcoins.controller';
import { ZCoinsService } from '../../src/modules/zcoins/zcoins.service';
import { RankingService } from '../../src/modules/ranking/ranking.service';
import { AppwriteSessionGuard } from '../../src/common/guards/session.guard';
import { Roles } from '../../src/common/guards/roles.decorator';

type GuardUser = {
  $id: string;
  labels: string[];
};

class SessionGuardStub implements CanActivate {
  canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest();
    const authHeader = req.headers.authorization as string | undefined;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Token de autorização não fornecido');
    }

    const token = authHeader.split(' ')[1];
    let user: GuardUser;

    if (token === 'regular-user') {
      user = { $id: 'session-user-1', labels: ['user'] };
    } else if (token === 'forbidden-user') {
      throw new ForbiddenException(
        'Usuário sem as roles necessárias para acessar este recurso',
      );
    } else if (token === 'guest-user') {
      user = { $id: 'session-user-2', labels: [] };
    } else {
      throw new UnauthorizedException(
        'Sessão do Appwrite inválida ou expirada',
      );
    }

    const requiredRoles = Reflect.getMetadata(Roles, context.getHandler()) as
      | string[]
      | undefined;

    if (requiredRoles?.length) {
      const userLabels = [...user.labels, 'user'];
      const hasRequiredRoles = requiredRoles.every((role) =>
        userLabels.includes(role),
      );

      if (!hasRequiredRoles) {
        throw new ForbiddenException(
          'Usuário sem as roles necessárias para acessar este recurso',
        );
      }
    }

    req.user = user;
    return true;
  }
}

describe('ZCoins authorization contract (e2e)', () => {
  let app: INestApplication;
  const zCoinsService = {
    claimClientReward: jest.fn(),
    applyOutput: jest.fn(),
    listTransactions: jest.fn(),
  };
  const rankingService = {
    getWeeklyZCoinsLeaderboard: jest.fn(),
    getConnectionsCompletedGamesLeaderboard: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const moduleBuilder = Test.createTestingModule({
      controllers: [ZCoinsController],
      providers: [
        {
          provide: ZCoinsService,
          useValue: zCoinsService,
        },
        {
          provide: RankingService,
          useValue: rankingService,
        },
      ],
    })
      .overrideGuard(AppwriteSessionGuard)
      .useClass(SessionGuardStub);

    const moduleRef = await moduleBuilder.compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  it('returns 401 for unauthenticated protected mutation', async () => {
    await request(app.getHttpServer())
      .post('/zcoins/input')
      .send({ reason: 'daily_login' })
      .expect(401);

    expect(zCoinsService.claimClientReward).not.toHaveBeenCalled();
  });

  it('returns explicit 403 when authenticated caller lacks required role', async () => {
    await request(app.getHttpServer())
      .post('/zcoins/output')
      .set('authorization', 'Bearer forbidden-user')
      .send({ reason: 'raffle' })
      .expect(403);

    expect(zCoinsService.applyOutput).not.toHaveBeenCalled();
  });

  it('binds actor identity to authenticated session and ignores body userId', async () => {
    zCoinsService.claimClientReward.mockResolvedValue({ credited: true });

    await request(app.getHttpServer())
      .post('/zcoins/input')
      .set('authorization', 'Bearer regular-user')
      .send({
        userId: 'spoofed-user-id',
        reason: 'create_list',
        targetId: 'list-1',
        bonusId: 'bonus-1',
      })
      .expect(201);

    expect(zCoinsService.claimClientReward).toHaveBeenCalledWith(
      'session-user-1',
      'create_list',
      'list-1',
    );
    expect(zCoinsService.claimClientReward).not.toHaveBeenCalledWith(
      'spoofed-user-id',
      expect.anything(),
      expect.anything(),
    );
  });

  it('keeps accepting the legacy daily login body without a target', async () => {
    zCoinsService.claimClientReward.mockResolvedValue({ credited: true });

    await request(app.getHttpServer())
      .post('/zcoins/input')
      .set('authorization', 'Bearer regular-user')
      .send({ reason: 'daily_login' })
      .expect(201);

    expect(zCoinsService.claimClientReward).toHaveBeenCalledWith(
      'session-user-1',
      'daily_login',
      undefined,
    );
  });

  it('rejects malformed reward requests before reaching the service', async () => {
    for (const body of [
      {},
      { reason: 42 },
      { reason: 'create_list', targetId: '../lists' },
      { reason: 'create_list', targetId: 'x'.repeat(37) },
    ]) {
      await request(app.getHttpServer())
        .post('/zcoins/input')
        .set('authorization', 'Bearer regular-user')
        .send(body)
        .expect(400);
    }

    expect(zCoinsService.claimClientReward).not.toHaveBeenCalled();
  });

  it('returns deterministic denial payload semantics for auth failures', async () => {
    const unauthenticated = await request(app.getHttpServer())
      .post('/zcoins/input')
      .send({ reason: 'daily_login' })
      .expect(401);

    expect(unauthenticated.body).toMatchObject({
      statusCode: 401,
      message: expect.any(String),
      error: 'Unauthorized',
    });
  });

  it('requires a session for the statement and reads only the session user', async () => {
    await request(app.getHttpServer())
      .get('/zcoins/me/transactions')
      .expect(401);
    expect(zCoinsService.listTransactions).not.toHaveBeenCalled();

    zCoinsService.listTransactions.mockResolvedValue({
      items: [],
      nextCursor: null,
    });
    const response = await request(app.getHttpServer())
      .get('/zcoins/me/transactions?limit=10&cursor=row-1&userId=spoofed')
      .set('authorization', 'Bearer regular-user')
      .expect(200);

    expect(response.headers['cache-control']).toBe('no-store');
    expect(zCoinsService.listTransactions).toHaveBeenCalledWith(
      'session-user-1',
      { limit: 10, cursor: 'row-1' },
    );
  });

  it('rejects malformed statement pages', async () => {
    for (const query of ['limit=0', 'limit=51', 'cursor=../x']) {
      await request(app.getHttpServer())
        .get(`/zcoins/me/transactions?${query}`)
        .set('authorization', 'Bearer regular-user')
        .expect(400);
    }
    expect(zCoinsService.listTransactions).not.toHaveBeenCalled();
  });

  it('serves the earning rules publicly', async () => {
    const response = await request(app.getHttpServer())
      .get('/zcoins/rules')
      .expect(200);

    expect(response.body.rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ reason: 'friend_joined', amount: 30 }),
      ]),
    );
  });
});

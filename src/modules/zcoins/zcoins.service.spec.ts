import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { TransactionService } from 'src/infra/appwrite/transaction.service';
import { FakeTablesDB } from '../../../test/support/fake-tables-db';
import SCORE_TABLE from './score-table';
import { CLIENT_REWARD_RULES } from './zcoin-rewards';
import { ZCoinsService } from './zcoins.service';

const NOW = '2026-11-30T15:00:00.000Z'; // 12h em São Paulo
const HOURS = 60 * 60 * 1000;

describe('ZCoinsService — créditos blindados', () => {
  let db: FakeTablesDB;
  let service: ZCoinsService;

  const balance = () =>
    Number(db.rows('user_profiles').find((p) => p.$id === 'p1')?.zcoinBalance);
  const ledger = () => db.rows('zcoin_transactions');
  const isoAgo = (ms: number) => new Date(Date.parse(NOW) - ms).toISOString();

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    jest.setSystemTime(new Date(NOW));
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    db = new FakeTablesDB();
    db.setNow(NOW);
    db.seed('user_profiles', {
      $id: 'p1',
      userId: 'u1',
      fingerprint: 'fp1',
      zcoinBalance: 0,
    });
    db.seed('user_profiles', {
      $id: 'p2',
      userId: 'u2',
      fingerprint: 'fp2',
      zcoinBalance: 0,
    });

    const appwrite = { tablesDB: db } as any;
    service = new ZCoinsService(
      appwrite,
      { trackLifecycle: (_l: unknown, _d: unknown, work: any) => work() } as any,
      new TransactionService(appwrite),
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('acesso negado', () => {
    it.each([
      'welcome_bonus',
      'friend_joined',
      'finished_game',
      'playing_game',
      'add_game_to_library',
      'write_review',
      'badge:reviews_5',
    ])('recusa o motivo exclusivo do servidor "%s"', async (reason) => {
      await expect(
        service.claimClientReward('u1', reason, 'qualquer'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(ledger()).toHaveLength(0);
      expect(balance()).toBe(0);
    });

    it.each(['special_bonus', '', '__proto__', 'toString'])(
      'recusa o motivo desconhecido "%s"',
      async (reason) => {
        await expect(
          service.claimClientReward('u1', reason),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(ledger()).toHaveLength(0);
      },
    );

    it('não tem mais valores infinitos ou não positivos na tabela', () => {
      for (const amount of Object.values(SCORE_TABLE.input)) {
        expect(Number.isFinite(amount)).toBe(true);
        expect(amount).toBeGreaterThan(0);
      }
      expect(SCORE_TABLE.input).not.toHaveProperty('special_bonus');
    });

    it('exige o item que gerou a recompensa', async () => {
      await expect(
        service.claimClientReward('u1', 'create_list'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('recusa lista de outra pessoa, lista do sistema, lista antiga e lista inexistente', async () => {
      db.seed('lists', { $id: 'alheia', ownerFingerprint: 'fp2' });
      db.seed('lists', {
        $id: 'sistema',
        ownerFingerprint: 'system:zetho',
        ownerType: 'system',
      });
      db.seed('lists', {
        $id: 'antiga',
        ownerFingerprint: 'fp1',
        $createdAt: isoAgo(25 * HOURS),
      });

      for (const target of ['alheia', 'sistema', 'antiga', 'nao-existe']) {
        await expect(
          service.claimClientReward('u1', 'create_list', target),
        ).rejects.toBeInstanceOf(ForbiddenException);
      }
      expect(ledger()).toHaveLength(0);
      expect(balance()).toBe(0);
    });

    it('recusa comentário de outra pessoa e item em lista alheia', async () => {
      db.seed('game_comments', { $id: 'c-alheio', userProfile: 'p2' });
      db.seed('lists', { $id: 'l-alheia', ownerFingerprint: 'fp2' });
      db.seed('list_items', { $id: 'i-alheio', list: 'l-alheia', game: 'g1' });

      await expect(
        service.claimClientReward('u1', 'engaged', 'c-alheio'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        service.claimClientReward('u1', 'add_game_to_list', 'i-alheio'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(balance()).toBe(0);
    });
  });

  describe('fluxos legítimos', () => {
    it('paga lista, item de lista, comentário e login diário com o valor da tabela', async () => {
      db.seed('lists', { $id: 'l1', ownerFingerprint: 'fp1' });
      db.seed('list_items', {
        $id: 'i1',
        list: { $id: 'l1' },
        game: { $id: 'g1' },
      });
      db.seed('game_comments', { $id: 'c1', userProfile: { $id: 'p1' } });

      const results = [
        await service.claimClientReward('u1', 'create_list', 'l1'),
        await service.claimClientReward('u1', 'add_game_to_list', 'i1'),
        await service.claimClientReward('u1', 'engaged', 'c1'),
        await service.claimClientReward('u1', 'daily_login'),
      ];

      expect(results.map((r) => r.amount)).toEqual([2, 1, 1, 5]);
      expect(results.at(-1)).toMatchObject({
        userId: 'u1',
        type: 'input',
        reason: 'daily_login',
        balance: 9,
        credited: true,
      });
      expect(balance()).toBe(9);
      expect(ledger().map((row) => row.reason).sort()).toEqual([
        'add_game_to_list',
        'create_list',
        'daily_login',
        'engaged',
      ]);
    });
  });

  describe('repetição', () => {
    it('o mesmo item não paga duas vezes', async () => {
      db.seed('lists', { $id: 'l1', ownerFingerprint: 'fp1' });
      await service.claimClientReward('u1', 'create_list', 'l1');

      await expect(
        service.claimClientReward('u1', 'create_list', 'l1'),
      ).rejects.toThrow(new ConflictException('Recompensa já concedida para este item'));
      expect(balance()).toBe(2);
      expect(ledger()).toHaveLength(1);
    });

    it('tirar e recolocar o mesmo jogo na lista não paga de novo', async () => {
      db.seed('lists', { $id: 'l1', ownerFingerprint: 'fp1' });
      db.seed('list_items', { $id: 'i1', list: 'l1', game: 'g1' });
      db.seed('list_items', { $id: 'i2', list: 'l1', game: 'g1' });
      db.seed('list_items', { $id: 'i3', list: 'l1', game: 'g2' });

      await service.claimClientReward('u1', 'add_game_to_list', 'i1');
      await expect(
        service.claimClientReward('u1', 'add_game_to_list', 'i2'),
      ).rejects.toBeInstanceOf(ConflictException);
      await service.claimClientReward('u1', 'add_game_to_list', 'i3');

      expect(balance()).toBe(2);
    });

    it('login diário paga uma vez por dia e volta a pagar no dia seguinte', async () => {
      await service.claimClientReward('u1', 'daily_login');
      await expect(
        service.claimClientReward('u1', 'daily_login'),
      ).rejects.toThrow('Bônus de login diário já concedido hoje');

      jest.setSystemTime(new Date('2026-12-01T12:00:00.000Z'));
      db.setNow('2026-12-01T12:00:00.000Z');
      await service.claimClientReward('u1', 'daily_login');

      expect(balance()).toBe(10);
    });

    it('respeita o login diário já pago antes desta versão', async () => {
      db.seed('zcoin_transactions', {
        $id: 'legado',
        userId: 'u1',
        amount: 5,
        type: 'input',
        reason: 'daily_login',
        $createdAt: '2026-11-30T10:00:00.000Z',
      });

      await expect(
        service.claimClientReward('u1', 'daily_login'),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(balance()).toBe(0);
    });

    it('aplica o teto diário por motivo', async () => {
      const cap = CLIENT_REWARD_RULES.create_list.dailyCap;
      for (let i = 0; i <= cap; i += 1) {
        db.seed('lists', { $id: `l${i}`, ownerFingerprint: 'fp1' });
      }
      for (let i = 0; i < cap; i += 1) {
        await service.claimClientReward('u1', 'create_list', `l${i}`);
      }

      await expect(
        service.claimClientReward('u1', 'create_list', `l${cap}`),
      ).rejects.toThrow('Limite diário desta recompensa atingido');
      expect(balance()).toBe(cap * SCORE_TABLE.input.create_list);
    });

    it('o teto de um usuário não afeta outro', async () => {
      db.seed('game_comments', { $id: 'c1', userProfile: 'p1' });
      db.seed('game_comments', { $id: 'c2', userProfile: 'p2' });

      await service.claimClientReward('u1', 'engaged', 'c1');
      await expect(
        service.claimClientReward('u2', 'engaged', 'c2'),
      ).resolves.toMatchObject({ credited: true, balance: 1 });
    });

    it('recompensa do servidor com a mesma chave paga uma única vez', async () => {
      const first = await service.awardServerReward(
        'u1',
        'write_review',
        'rating:g1',
      );
      const second = await service.awardServerReward(
        'u1',
        'engaged',
        'rating:g1',
      );

      expect(first.credited).toBe(true);
      expect(second.credited).toBe(false);
      expect(balance()).toBe(SCORE_TABLE.input.write_review);
    });
  });

  describe('concorrência', () => {
    it('pedidos simultâneos para o mesmo item pagam uma vez', async () => {
      db.seed('lists', { $id: 'l1', ownerFingerprint: 'fp1' });
      db.holdCommits(3);

      const results = await Promise.allSettled([
        service.claimClientReward('u1', 'create_list', 'l1'),
        service.claimClientReward('u1', 'create_list', 'l1'),
        service.claimClientReward('u1', 'create_list', 'l1'),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(rejected).toHaveLength(2);
      rejected.forEach((r) =>
        expect(r.reason).toBeInstanceOf(ConflictException),
      );
      expect(balance()).toBe(2);
      expect(ledger()).toHaveLength(1);
    });

    it('logins diários simultâneos pagam uma vez', async () => {
      db.holdCommits(2);
      const results = await Promise.allSettled([
        service.claimClientReward('u1', 'daily_login'),
        service.claimClientReward('u1', 'daily_login'),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(balance()).toBe(5);
    });

    it('pedidos simultâneos para itens diferentes não ultrapassam o teto', async () => {
      const cap = CLIENT_REWARD_RULES.create_list.dailyCap;
      for (let i = 0; i < cap + 2; i += 1) {
        db.seed('lists', { $id: `l${i}`, ownerFingerprint: 'fp1' });
      }
      for (let i = 0; i < cap - 1; i += 1) {
        await service.claimClientReward('u1', 'create_list', `l${i}`);
      }

      // Restam uma vaga e três pedidos que leem o mesmo contador.
      db.holdCommits(3);
      const results = await Promise.allSettled([
        service.claimClientReward('u1', 'create_list', `l${cap - 1}`),
        service.claimClientReward('u1', 'create_list', `l${cap}`),
        service.claimClientReward('u1', 'create_list', `l${cap + 1}`),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(balance()).toBe(cap * SCORE_TABLE.input.create_list);
      expect(
        ledger().filter((row) => row.reason === 'create_list'),
      ).toHaveLength(cap);
    });

    it('uma colisão de vaga tenta a próxima quando ainda há espaço', async () => {
      db.seed('lists', { $id: 'a', ownerFingerprint: 'fp1' });
      db.seed('lists', { $id: 'b', ownerFingerprint: 'fp1' });
      db.holdCommits(2);

      const results = await Promise.allSettled([
        service.claimClientReward('u1', 'create_list', 'a'),
        service.claimClientReward('u1', 'create_list', 'b'),
      ]);

      expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
      expect(balance()).toBe(4);
    });
  });

  describe('extrato', () => {
    const seedLedger = () => {
      const rows = [
        { $id: 'a', userId: 'u1', amount: 25, reason: 'welcome_bonus', $createdAt: '2026-11-28T10:00:00.000Z' },
        { $id: 'b', userId: 'u1', amount: 6, reason: 'finished_game', $createdAt: '2026-11-29T10:00:00.000Z' },
        { $id: 'c', userId: 'u1', amount: -50, reason: 'purchase_theme', $createdAt: '2026-11-30T10:00:00.000Z' },
        { $id: 'd', userId: 'u1', amount: 30, reason: 'badge:soulslike_3', $createdAt: '2026-11-30T11:00:00.000Z' },
        { $id: 'e', userId: 'u2', amount: 30, reason: 'friend_joined', $createdAt: '2026-11-30T12:00:00.000Z' },
      ];
      rows.forEach((row) =>
        db.seed('zcoin_transactions', { ...row, type: row.amount < 0 ? 'output' : 'input' }),
      );
    };

    it('mostra só os lançamentos do próprio usuário, do mais recente ao mais antigo', async () => {
      seedLedger();
      const page = await service.listTransactions('u1', { limit: 10 });

      expect(page.items.map((item) => item.id)).toEqual(['d', 'c', 'b', 'a']);
      expect(page.nextCursor).toBeNull();
      expect(page.items.map((item) => item.label)).toEqual([
        'Insígnia Desbravador de Soulslike',
        'Compra de tema',
        'Zerou um jogo',
        'Bônus de boas-vindas',
      ]);
      expect(page.items[1]).toMatchObject({ amount: -50, type: 'output' });
    });

    it('pagina por cursor sem repetir nem pular lançamentos', async () => {
      seedLedger();
      const first = await service.listTransactions('u1', { limit: 3 });
      const second = await service.listTransactions('u1', {
        limit: 3,
        cursor: first.nextCursor,
      });

      expect(first.items.map((item) => item.id)).toEqual(['d', 'c', 'b']);
      expect(first.nextCursor).toBe('b');
      expect(second.items.map((item) => item.id)).toEqual(['a']);
      expect(second.nextCursor).toBeNull();
    });

    it('limita o tamanho da página', async () => {
      seedLedger();
      const page = await service.listTransactions('u1', { limit: 500 });
      expect(page.items.length).toBeLessThanOrEqual(50);
    });
  });
});

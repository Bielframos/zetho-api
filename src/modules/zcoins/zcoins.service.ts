import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { UserProfiles } from 'src/infra/appwrite/appwrite';
import { ID, Models, Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { TransactionService } from 'src/infra/appwrite/transaction.service';
import { LoggerContextService } from 'src/common/observability/logger-context.service';
import { isSystemList, type ListState } from '../lists/list-policy';
import SCORE_TABLE from './score-table';
import { reasonLabel } from './zcoin-catalog';
import {
  CLIENT_REWARD_RULES,
  CLIENT_REWARD_TARGET_MAX_AGE_MS,
  ClientRewardTarget,
  isClientRewardReason,
  isKnownInputReason,
  rewardDailySlotId,
  rewardDailySlotType,
  rewardLedgerId,
  ZCoinInputReason,
} from './zcoin-rewards';

type ZCoinTransactionType = 'input' | 'output';
type Row = Models.Row & Record<string, any>;
type BrazilDay = { key: string; startISO: string };
type CreditOutcome =
  | { status: 'credited'; balance: number }
  | { status: 'duplicate' | 'capped' };

const relationId = (value: unknown): string | undefined =>
  typeof value === 'string'
    ? value
    : ((value as { $id?: string } | null | undefined)?.$id ?? undefined);

@Injectable()
export class ZCoinsService {
  private static readonly DB_ID = 'app';
  private static readonly MAX_CREDIT_ATTEMPTS = 4;
  private readonly logger = new Logger(ZCoinsService.name);

  private readonly tablesDB: Appwrite['tablesDB'];

  constructor(
    private readonly appwrite: Appwrite,
    private readonly loggerContext: LoggerContextService,
    private readonly transactionService: TransactionService,
  ) {
    this.tablesDB = this.appwrite.tablesDB;
  }

  /**
   * Crédito avulso para código de servidor. Não deduplica: prefira
   * `awardServerReward`, que paga uma única vez por fato recompensado.
   * Nunca exponha este método a motivos vindos do cliente.
   */
  async applyInput(userId: string, reason: string) {
    return this.applyTransaction(userId, 'input', reason);
  }

  /**
   * Recompensa pedida pelo aplicativo. Aceita apenas os motivos de
   * CLIENT_REWARD_RULES, confere no servidor o item que a gerou, paga uma única
   * vez por item e respeita o teto diário do motivo.
   */
  async claimClientReward(
    userId: string,
    reason: string,
    targetId?: string | null,
  ) {
    return this.loggerContext.trackLifecycle(
      this.logger,
      {
        component: ZCoinsService.name,
        operation: 'zcoins.claim',
        metadata: { userId, reason, targetId: targetId ?? null },
      },
      async () => {
        const safeUserId = this.requireUserId(userId);
        const safeReason = typeof reason === 'string' ? reason.trim() : '';

        if (!isClientRewardReason(safeReason)) {
          if (safeReason && isKnownInputReason(safeReason)) {
            throw new ForbiddenException(
              'Essa recompensa é concedida apenas pelo servidor',
            );
          }
          throw new BadRequestException(
            'reason inválido para o tipo informado',
          );
        }

        const rule = CLIENT_REWARD_RULES[safeReason];
        const profile = await this.getProfileByUserId(safeUserId);
        const day = this.brazilDay();

        if (
          safeReason === 'daily_login' &&
          (await this.hasReceivedDailyLoginBonusToday(safeUserId, day))
        ) {
          throw new ConflictException('Bônus de login diário já concedido hoje');
        }

        const rewardKey =
          rule.target === 'day'
            ? `daily_login:${day.key}`
            : await this.verifyClientTarget(rule.target, profile, targetId);
        const amount = SCORE_TABLE.input[safeReason];
        const outcome = await this.creditOnce({
          userId: safeUserId,
          profileId: profile.$id,
          reason: safeReason,
          amount,
          rewardKey,
          daily: { cap: rule.dailyCap, day },
        });

        if (outcome.status !== 'credited') {
          throw new ConflictException(
            safeReason === 'daily_login'
              ? 'Bônus de login diário já concedido hoje'
              : outcome.status === 'duplicate'
                ? 'Recompensa já concedida para este item'
                : 'Limite diário desta recompensa atingido',
          );
        }

        return {
          userId: safeUserId,
          type: 'input' as const,
          reason: safeReason,
          amount,
          balance: outcome.balance,
          credited: true as const,
        };
      },
    );
  }

  /**
   * Recompensa decidida pelo próprio servidor. `rewardKey` identifica o fato
   * recompensado (ex.: `rating:<gameId>`); repetir a chave não paga de novo.
   */
  async awardServerReward(
    userId: string,
    reason: ZCoinInputReason,
    rewardKey: string,
  ) {
    const safeUserId = this.requireUserId(userId);
    const profile = await this.getProfileByUserId(safeUserId);
    const amount = SCORE_TABLE.input[reason];
    const outcome = await this.creditOnce({
      userId: safeUserId,
      profileId: profile.$id,
      reason,
      amount,
      rewardKey,
    });

    return {
      userId: safeUserId,
      reason,
      amount,
      credited: outcome.status === 'credited',
    };
  }

  async applyOutput(userId: string, reason: string) {
    return this.applyTransaction(userId, 'output', reason);
  }

  /**
   * Extrato do próprio usuário, do mais recente para o mais antigo, paginado
   * por cursor (id do último lançamento exibido).
   */
  async listTransactions(
    userId: string,
    options: { limit?: number; cursor?: string | null } = {},
  ) {
    const safeUserId = this.requireUserId(userId);
    const limit = Math.min(
      Math.max(Math.floor(Number(options.limit) || 20), 1),
      50,
    );
    const queries = [
      Query.equal('userId', safeUserId),
      Query.orderDesc('$createdAt'),
      Query.orderDesc('$id'),
      Query.limit(limit + 1),
    ];
    if (options.cursor) queries.push(Query.cursorAfter(options.cursor));

    let page: Models.RowList<
      Models.Row & { amount?: number; type?: string; reason?: string }
    >;
    try {
      page = await this.tablesDB.listRows({
        databaseId: ZCoinsService.DB_ID,
        tableId: 'zcoin_transactions',
        queries,
      });
    } catch (error) {
      if (options.cursor && (error as { code?: number })?.code === 400) {
        throw new BadRequestException('Página do extrato inválida');
      }
      throw error;
    }

    const rows = page.rows.slice(0, limit);
    return {
      items: rows.map((row) => {
        const amount = Number(row.amount ?? 0);
        const reason = String(row.reason ?? '');
        return {
          id: row.$id,
          amount,
          type: amount < 0 ? ('output' as const) : ('input' as const),
          reason,
          label: reasonLabel(reason, amount),
          createdAt: row.$createdAt,
        };
      }),
      nextCursor: page.rows.length > limit ? (rows.at(-1)?.$id ?? null) : null,
    };
  }

  async applyCustomOutput(userId: string, reason: string, amount: number) {
    return this.applyTransaction(userId, 'output', reason, amount);
  }

  async applyCustomInput(userId: string, reason: string, amount: number) {
    return this.applyTransaction(userId, 'input', reason, amount);
  }

  private async applyTransaction(
    userId: string,
    type: ZCoinTransactionType,
    reason: string,
    customAmount?: number,
  ) {
    return this.loggerContext.trackLifecycle(
      this.logger,
      {
        component: ZCoinsService.name,
        operation: `zcoins.${type}`,
        metadata: {
          userId,
          reason,
        },
      },
      async () => {
        const safeUserId = this.requireUserId(userId);

        if (type === 'input' && reason === 'daily_login') {
          const alreadyReceived =
            await this.hasReceivedDailyLoginBonusToday(safeUserId);

          if (alreadyReceived) {
            throw new ConflictException(
              'Bônus de login diário já concedido hoje',
            );
          }
        }

        const amount = customAmount ?? this.resolveAmount(type, reason);
        const profile = await this.getProfileByUserId(safeUserId);

        if (type === 'output') {
          const current = await this.tablesDB.getRow<
            Models.Row & { zcoinBalance?: number }
          >({
            databaseId: ZCoinsService.DB_ID,
            tableId: 'user_profiles',
            rowId: profile.$id,
          });

          const currentBalance = Number(current.zcoinBalance ?? 0);
          if (currentBalance < amount) {
            throw new BadRequestException('Saldo insuficiente para essa ação');
          }
        }

        const transactionId = ID.unique();

        await this.transactionService.runInTransaction(async (ctx) => {
          await this.tablesDB.createOperations({
            transactionId: ctx.txId,
            operations: [
              {
                action: type === 'input' ? 'increment' : 'decrement',
                databaseId: ZCoinsService.DB_ID,
                tableId: 'user_profiles',
                rowId: profile.$id,
                data: { value: amount, column: 'zcoinBalance' },
              },
            ],
          });

          await this.tablesDB.createRow({
            transactionId: ctx.txId,
            databaseId: ZCoinsService.DB_ID,
            tableId: 'zcoin_transactions',
            rowId: transactionId,
            data: {
              userId: safeUserId,
              amount: type === 'input' ? amount : -amount,
              type,
              reason,
            },
          });
        });

        const updated = await this.tablesDB.getRow<
          Models.Row & { zcoinBalance?: number }
        >({
          databaseId: ZCoinsService.DB_ID,
          tableId: 'user_profiles',
          rowId: profile.$id,
        });

        return {
          userId: safeUserId,
          type,
          reason,
          amount: type === 'input' ? amount : -amount,
          balance: Number(updated.zcoinBalance ?? 0),
        };
      },
    );
  }

  private resolveAmount(type: ZCoinTransactionType, reason: string) {
    const safeReason = reason?.trim();

    if (!safeReason) {
      throw new BadRequestException('reason é obrigatório');
    }

    const reasonValues =
      type === 'input'
        ? (SCORE_TABLE.input as Record<string, number>)
        : (SCORE_TABLE.output as Record<string, number>);

    const amount = Object.prototype.hasOwnProperty.call(
      reasonValues,
      safeReason,
    )
      ? reasonValues[safeReason]
      : undefined;

    if (!amount || !Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('reason inválido para o tipo informado');
    }

    return amount;
  }

  private async getProfileByUserId(userId: string): Promise<UserProfiles> {
    const result = await this.tablesDB.listRows<UserProfiles>({
      databaseId: ZCoinsService.DB_ID,
      tableId: 'user_profiles',
      queries: [Query.equal('userId', userId), Query.limit(1)],
    });

    const profile = result.rows[0];

    if (!profile) {
      throw new NotFoundException('Perfil do usuário não encontrado');
    }

    return profile;
  }

  private async hasReceivedDailyLoginBonusToday(
    userId: string,
    day: BrazilDay = this.brazilDay(),
  ) {
    const result = await this.tablesDB.listRows<Models.Row>({
      databaseId: ZCoinsService.DB_ID,
      tableId: 'zcoin_transactions',
      queries: [
        Query.equal('userId', userId),
        Query.equal('reason', 'daily_login'),
        Query.greaterThanEqual('$createdAt', day.startISO),
        Query.limit(1),
      ],
    });

    return result.total > 0;
  }

  /** Dia corrente no fuso de São Paulo (sem horário de verão desde 2019). */
  private brazilDay(now = new Date()): BrazilDay {
    const key = now.toLocaleDateString('sv-SE', {
      timeZone: 'America/Sao_Paulo',
    });
    return {
      key,
      startISO: new Date(`${key}T00:00:00-03:00`).toISOString(),
    };
  }

  private requireUserId(userId: string) {
    const safeUserId = typeof userId === 'string' ? userId.trim() : '';
    if (!safeUserId) {
      throw new BadRequestException('userId é obrigatório');
    }
    return safeUserId;
  }

  /**
   * Confere o item apontado pelo cliente e devolve a chave do fato
   * recompensado. Item inexistente, de outra pessoa ou antigo não paga.
   */
  private async verifyClientTarget(
    target: Exclude<ClientRewardTarget, 'day'>,
    profile: UserProfiles,
    targetId?: string | null,
  ): Promise<string> {
    const id = typeof targetId === 'string' ? targetId.trim() : '';
    if (!id) {
      throw new BadRequestException('Informe o item que gerou a recompensa');
    }

    const denied = () =>
      new ForbiddenException('Recompensa indisponível para este item');
    const ownsList = (list: Row | null) =>
      Boolean(
        list &&
          !isSystemList(list as ListState) &&
          list.ownerFingerprint === profile.fingerprint,
      );

    if (target === 'list') {
      const list = await this.findRow('lists', id);
      if (!list || !ownsList(list) || !this.isFresh(list.$createdAt)) {
        throw denied();
      }
      return `list:${id}`;
    }

    if (target === 'list_item') {
      const item = await this.findRow('list_items', id);
      const listId = relationId(item?.list);
      const gameId = relationId(item?.game);
      if (!item || !listId || !gameId || !this.isFresh(item.$createdAt)) {
        throw denied();
      }
      if (!ownsList(await this.findRow('lists', listId))) {
        throw denied();
      }
      // Tirar e recolocar o mesmo jogo na mesma lista não paga de novo.
      return `list_item:${listId}:${gameId}`;
    }

    const comment = await this.findRow('game_comments', id);
    if (
      !comment ||
      relationId(comment.userProfile) !== profile.$id ||
      !this.isFresh(comment.$createdAt)
    ) {
      throw denied();
    }
    return `comment:${id}`;
  }

  private isFresh(createdAt: unknown, now = Date.now()) {
    const time = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
    return (
      Number.isFinite(time) &&
      time >= now - CLIENT_REWARD_TARGET_MAX_AGE_MS &&
      time <= now + 5 * 60 * 1000
    );
  }

  private async findRow(tableId: string, rowId: string): Promise<Row | null> {
    try {
      return await this.tablesDB.getRow<Row>({
        databaseId: ZCoinsService.DB_ID,
        tableId,
        rowId,
      });
    } catch (error) {
      if ((error as { code?: number })?.code === 404) return null;
      throw error;
    }
  }

  /**
   * Paga uma recompensa uma única vez. O lançamento tem id derivado do fato
   * recompensado, então repetições e pedidos simultâneos para o mesmo fato
   * colidem no banco. Com teto diário, cada crédito também ocupa uma vaga
   * numerada do dia (id determinístico), o que impede ultrapassar o teto mesmo
   * com pedidos em paralelo. Saldo, vaga e lançamento entram na mesma transação.
   */
  private async creditOnce(params: {
    userId: string;
    profileId: string;
    reason: string;
    amount: number;
    rewardKey: string;
    daily?: { cap: number; day: BrazilDay };
  }): Promise<CreditOutcome> {
    const { userId, profileId, reason, amount, rewardKey, daily } = params;
    const ledgerId = rewardLedgerId(userId, rewardKey);
    let nextSlot = 0;

    for (
      let attempt = 0;
      attempt < ZCoinsService.MAX_CREDIT_ATTEMPTS;
      attempt += 1
    ) {
      if (await this.findRow('zcoin_transactions', ledgerId)) {
        return { status: 'duplicate' };
      }

      let slot: number | null = null;
      if (daily) {
        slot = Math.max(
          await this.countDailySlots(userId, reason, daily.day),
          nextSlot,
        );
        if (slot >= daily.cap) return { status: 'capped' };
      }

      try {
        await this.transactionService.runInTransaction(async ({ txId }) => {
          if (daily && slot !== null) {
            await this.tablesDB.createRow({
              transactionId: txId,
              databaseId: ZCoinsService.DB_ID,
              tableId: 'app_logs',
              rowId: rewardDailySlotId(userId, reason, daily.day.key, slot),
              data: {
                type: rewardDailySlotType(reason),
                relatedUserId: userId,
                metadata: JSON.stringify({
                  reason,
                  day: daily.day.key,
                  slot,
                  ledgerId,
                }),
              },
            });
          }

          await this.tablesDB.createOperations({
            transactionId: txId,
            operations: [
              {
                action: 'increment',
                databaseId: ZCoinsService.DB_ID,
                tableId: 'user_profiles',
                rowId: profileId,
                data: { value: amount, column: 'zcoinBalance' },
              },
            ],
          });

          await this.tablesDB.createRow({
            transactionId: txId,
            databaseId: ZCoinsService.DB_ID,
            tableId: 'zcoin_transactions',
            rowId: ledgerId,
            data: { userId, amount, type: 'input', reason },
          });
        });
      } catch (error) {
        if ((error as { code?: number })?.code !== 409) throw error;
        // Colisão: ou o mesmo fato já foi pago (detectado no início do laço)
        // ou outra requisição ocupou a vaga; tenta a próxima.
        nextSlot = (slot ?? 0) + 1;
        continue;
      }

      const updated = await this.tablesDB.getRow<
        Models.Row & { zcoinBalance?: number }
      >({
        databaseId: ZCoinsService.DB_ID,
        tableId: 'user_profiles',
        rowId: profileId,
      });
      return { status: 'credited', balance: Number(updated.zcoinBalance ?? 0) };
    }

    if (await this.findRow('zcoin_transactions', ledgerId)) {
      return { status: 'duplicate' };
    }
    throw new ConflictException(
      'Não foi possível registrar a recompensa agora. Tente novamente.',
    );
  }

  private async countDailySlots(
    userId: string,
    reason: string,
    day: BrazilDay,
  ) {
    const result = await this.tablesDB.listRows<Models.Row>({
      databaseId: ZCoinsService.DB_ID,
      tableId: 'app_logs',
      queries: [
        Query.equal('type', rewardDailySlotType(reason)),
        Query.equal('relatedUserId', userId),
        Query.greaterThanEqual('$createdAt', day.startISO),
        Query.limit(1),
      ],
    });
    return result.total;
  }
}

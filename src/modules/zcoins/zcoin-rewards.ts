import { createHash } from 'crypto';
import SCORE_TABLE from './score-table';

export type ZCoinInputReason = keyof typeof SCORE_TABLE.input;

export type ClientRewardTarget = 'day' | 'list' | 'list_item' | 'comment';

/**
 * Únicos motivos que o aplicativo pode pedir em `POST /zcoins/input`.
 *
 * Cada pedido aponta para o item que gerou a recompensa (`targetId`), que o
 * servidor confere (dono, recência) antes de pagar. O mesmo item paga uma única
 * vez e cada motivo tem um teto diário, contado no fuso de São Paulo.
 * Todo o resto (boas-vindas, convite, insígnias, status de jogo, avaliações)
 * é concedido somente por código de servidor.
 */
export const CLIENT_REWARD_RULES = {
  daily_login: { target: 'day', dailyCap: 1 },
  create_list: { target: 'list', dailyCap: 5 },
  add_game_to_list: { target: 'list_item', dailyCap: 20 },
  engaged: { target: 'comment', dailyCap: 10 },
} as const satisfies Partial<
  Record<ZCoinInputReason, { target: ClientRewardTarget; dailyCap: number }>
>;

export type ClientRewardReason = keyof typeof CLIENT_REWARD_RULES;

/**
 * Motivos que medem atividade no app e contam no ranking semanal: registrar,
 * jogar e zerar jogos, avaliar, interagir (curtir, comentar, nota sem texto) e
 * montar listas. Bônus (boas-vindas, login diário, convite, insígnias),
 * reembolsos e débitos ficam de fora.
 */
export const RANKING_ACTIVITY_REASONS = [
  'add_game_to_library',
  'playing_game',
  'finished_game',
  'write_review',
  'engaged',
  'create_list',
  'add_game_to_list',
] as const satisfies readonly ZCoinInputReason[];

/** Itens mais antigos que isso não geram recompensa pedida pelo cliente. */
export const CLIENT_REWARD_TARGET_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function isClientRewardReason(
  reason: unknown,
): reason is ClientRewardReason {
  return (
    typeof reason === 'string' &&
    Object.prototype.hasOwnProperty.call(CLIENT_REWARD_RULES, reason)
  );
}

export function isKnownInputReason(reason: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(SCORE_TABLE.input, reason) ||
    reason.startsWith('badge:')
  );
}

/** Id determinístico do lançamento: o mesmo fato recompensado gera o mesmo id. */
export function rewardLedgerId(userId: string, rewardKey: string) {
  return createHash('sha256')
    .update(`zcoin_reward:${userId}:${rewardKey}`)
    .digest('hex')
    .slice(0, 32);
}

/** Id determinístico da vaga diária `slot` de um motivo. */
export function rewardDailySlotId(
  userId: string,
  reason: string,
  day: string,
  slot: number,
) {
  return createHash('sha256')
    .update(`zcoin_slot:${userId}:${reason}:${day}:${slot}`)
    .digest('hex')
    .slice(0, 32);
}

export const rewardDailySlotType = (reason: string) => `zcoin_slot:${reason}`;

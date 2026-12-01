import { BADGE_COPY, BADGES, isProgressBadge } from '../achievements/badge-catalog';
import SCORE_TABLE from './score-table';
import {
  CLIENT_REWARD_RULES,
  RANKING_ACTIVITY_REASONS,
  ZCoinInputReason,
} from './zcoin-rewards';

export type ZCoinEarningCategory = 'activity' | 'bonus' | 'badge';

export interface ZCoinEarningRule {
  /** Motivo gravado no extrato (`badge:<id>` para insígnias). */
  reason: string;
  category: ZCoinEarningCategory;
  title: string;
  description: string;
  amount: number;
  limit: string;
  countsForRanking: boolean;
}

const counts = (reason: string) =>
  (RANKING_ACTIVITY_REASONS as readonly string[]).includes(reason);

const RULE_COPY: Record<
  ZCoinInputReason,
  {
    category: Exclude<ZCoinEarningCategory, 'badge'>;
    title: string;
    description: string;
    limit: string;
  }
> = {
  welcome_bonus: {
    category: 'bonus',
    title: 'Criar sua conta',
    description: 'Bônus de boas-vindas ao entrar no Zetho.',
    limit: 'Uma vez',
  },
  daily_login: {
    category: 'bonus',
    title: 'Entrar no Zetho',
    description: 'Abra o Zetho logado em qualquer dia.',
    limit: 'Uma vez por dia',
  },
  add_game_to_library: {
    category: 'activity',
    title: 'Adicionar um jogo ao backlog',
    description: 'Marque um jogo como "Quero jogar" pela primeira vez.',
    limit: 'Uma vez por jogo',
  },
  playing_game: {
    category: 'activity',
    title: 'Começar a jogar',
    description: 'Marque um jogo como "Jogando" pela primeira vez.',
    limit: 'Uma vez por jogo',
  },
  finished_game: {
    category: 'activity',
    title: 'Zerar um jogo',
    description: 'Marque um jogo como "Zerei" pela primeira vez.',
    limit: 'Uma vez por jogo',
  },
  write_review: {
    category: 'activity',
    title: 'Escrever uma review',
    description: 'Avalie um jogo com um texto de mais de 100 caracteres.',
    limit: 'Uma vez por jogo',
  },
  engaged: {
    category: 'activity',
    title: 'Interagir',
    description:
      'Curta um jogo pela primeira vez, dê uma nota sem texto ou comente em um jogo ou no fórum.',
    limit: `Comentários: até ${CLIENT_REWARD_RULES.engaged.dailyCap} por dia`,
  },
  create_list: {
    category: 'activity',
    title: 'Criar uma lista',
    description: 'Monte uma lista nova com os seus jogos.',
    limit: `Até ${CLIENT_REWARD_RULES.create_list.dailyCap} por dia`,
  },
  add_game_to_list: {
    category: 'activity',
    title: 'Adicionar um jogo a uma lista',
    description: 'Cada jogo novo em uma das suas listas.',
    limit: `Uma vez por jogo em cada lista, até ${CLIENT_REWARD_RULES.add_game_to_list.dailyCap} por dia`,
  },
  friend_joined: {
    category: 'bonus',
    title: 'Convidar um amigo',
    description: 'Quando alguém cria a conta usando o seu código de convite.',
    limit: 'Por amigo que entrar',
  },
};

/**
 * "Como ganhar": montado a partir das mesmas tabelas que pagam (SCORE_TABLE,
 * tetos de CLIENT_REWARD_RULES e insígnias), para a tela nunca divergir.
 */
export function buildEarningRules(): ZCoinEarningRule[] {
  const order: ZCoinInputReason[] = [
    'add_game_to_library',
    'playing_game',
    'finished_game',
    'write_review',
    'engaged',
    'create_list',
    'add_game_to_list',
    'daily_login',
    'friend_joined',
    'welcome_bonus',
  ];
  const base = order.map((reason) => ({
    reason,
    ...RULE_COPY[reason],
    amount: SCORE_TABLE.input[reason],
    countsForRanking: counts(reason),
  }));
  const badges = (Object.keys(BADGES) as (keyof typeof BADGES)[]).map(
    (id) => ({
      reason: `badge:${id}`,
      category: 'badge' as const,
      title: `Insígnia ${BADGE_COPY[id].name}`,
      description: BADGE_COPY[id].description,
      amount: BADGES[id].amount,
      limit: 'Uma vez',
      countsForRanking: counts(`badge:${id}`),
    }),
  );
  return [...base, ...badges];
}

const OTHER_LABELS: Record<string, string> = {
  purchase_theme: 'Compra de tema',
  refund_purchase_theme: 'Reembolso de tema',
  raffle_ticket_purchase: 'Bilhetes de sorteio',
  game_recommendation: 'Recomendação de jogo',
  game_recommendation_refund: 'Reembolso de recomendação',
};

const INPUT_LABELS: Record<ZCoinInputReason, string> = {
  welcome_bonus: 'Bônus de boas-vindas',
  daily_login: 'Login diário',
  add_game_to_library: 'Jogo adicionado ao backlog',
  playing_game: 'Começou a jogar',
  finished_game: 'Zerou um jogo',
  write_review: 'Escreveu uma review',
  engaged: 'Interação',
  create_list: 'Criou uma lista',
  add_game_to_list: 'Adicionou um jogo a uma lista',
  friend_joined: 'Amigo entrou pelo seu convite',
};

/** Texto legível do motivo de um lançamento, sem expor o código interno. */
export function reasonLabel(reason: string, amount = 0): string {
  if (Object.prototype.hasOwnProperty.call(INPUT_LABELS, reason))
    return INPUT_LABELS[reason as ZCoinInputReason];
  if (Object.prototype.hasOwnProperty.call(OTHER_LABELS, reason))
    return OTHER_LABELS[reason];
  if (reason.startsWith('badge:')) {
    const id = reason.slice('badge:'.length);
    return isProgressBadge(id)
      ? `Insígnia ${BADGE_COPY[id].name}`
      : 'Insígnia desbloqueada';
  }
  return amount < 0 ? 'Gasto na loja' : 'Recompensa';
}

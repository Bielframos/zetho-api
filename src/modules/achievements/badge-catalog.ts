/**
 * Insígnias por progresso: limiar, recompensa em Z-Coins e textos. É a mesma
 * fonte usada para conceder a insígnia, montar o catálogo e explicar na loja
 * como ganhar moedas.
 */
export const BADGES = {
  soulslike_3: { threshold: 3, amount: 30 },
  reviews_5: { threshold: 5, amount: 25 },
  sessions_3: { threshold: 3, amount: 20 },
} as const;

export const BADGE_COPY = {
  soulslike_3: {
    name: 'Desbravador de Soulslike',
    description: 'Conclua 3 jogos classificados como Soulslike.',
  },
  reviews_5: {
    name: 'Crítico Ativo',
    description: 'Escreva 5 reviews com mais de 300 caracteres visíveis.',
  },
  sessions_3: {
    name: 'Líder de Esquadrão',
    description: 'Crie e conclua 3 Jogatinas.',
  },
} as const;

export type Badge = keyof typeof BADGES;

export const isProgressBadge = (id: unknown): id is Badge =>
  typeof id === 'string' && Object.prototype.hasOwnProperty.call(BADGES, id);

/**
 * Tipo da notificação no app criada ao desbloquear uma insígnia de progresso
 * (`entityId` = id da insígnia). Fundador não gera esse aviso.
 */
export const BADGE_UNLOCKED_NOTIFICATION = 'badge_unlocked';

import { BADGES } from '../achievements/badge-catalog';
import SCORE_TABLE from './score-table';
import { buildEarningRules, reasonLabel } from './zcoin-catalog';
import { CLIENT_REWARD_RULES, RANKING_ACTIVITY_REASONS } from './zcoin-rewards';

describe('Como ganhar Z-Coins', () => {
  const rules = buildEarningRules();
  const byReason = new Map(rules.map((rule) => [rule.reason, rule]));

  it('usa os mesmos valores que pagam as recompensas', () => {
    for (const [reason, amount] of Object.entries(SCORE_TABLE.input)) {
      expect(byReason.get(reason)?.amount).toBe(amount);
    }
    for (const [id, badge] of Object.entries(BADGES)) {
      expect(byReason.get(`badge:${id}`)?.amount).toBe(badge.amount);
    }
    expect(byReason.get('friend_joined')?.amount).toBe(30);
  });

  it('mostra os tetos diários aplicados pelo servidor', () => {
    expect(byReason.get('create_list')?.limit).toContain(
      String(CLIENT_REWARD_RULES.create_list.dailyCap),
    );
    expect(byReason.get('add_game_to_list')?.limit).toContain(
      String(CLIENT_REWARD_RULES.add_game_to_list.dailyCap),
    );
  });

  it('marca o que conta no ranking semanal com a mesma lista do ranking', () => {
    for (const rule of rules) {
      expect(rule.countsForRanking).toBe(
        (RANKING_ACTIVITY_REASONS as readonly string[]).includes(rule.reason),
      );
    }
  });

  it('traduz motivos sem expor códigos internos', () => {
    expect(reasonLabel('refund_purchase_theme', 100)).toBe('Reembolso de tema');
    expect(reasonLabel('badge:desconhecida', 10)).toBe('Insígnia desbloqueada');
    expect(reasonLabel('motivo_novo', -3)).toBe('Gasto na loja');
    expect(reasonLabel('motivo_novo', 3)).toBe('Recompensa');
  });
});

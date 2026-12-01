import { Logger } from '@nestjs/common';
import { TransactionService } from 'src/infra/appwrite/transaction.service';
import { FakeTablesDB } from '../../../test/support/fake-tables-db';
import { AchievementsService } from './achievements.service';
import { BADGE_UNLOCKED_NOTIFICATION } from './badge-catalog';

describe('AchievementsService celebração ao desbloquear', () => {
  const build = () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const db = new FakeTablesDB();
    db.seed('user_profiles', {
      $id: 'p1',
      userId: 'u1',
      fingerprint: 'fp1',
      zcoinBalance: 0,
    });
    for (const id of ['s1', 's2', 's3'])
      db.seed('gameplay_sessions', {
        $id: id,
        hostProfileId: 'p1',
        status: 'completed',
      });
    const appwrite = { tablesDB: db } as any;
    const outbox = { registerHandler: jest.fn() };
    const service = new AchievementsService(
      appwrite,
      new TransactionService(appwrite),
      outbox as any,
      { forUser: jest.fn().mockResolvedValue(null) } as any,
    );
    service.onModuleInit();
    const handler = (type: string) =>
      outbox.registerHandler.mock.calls.find(([name]) => name === type)?.[1];
    return { db, service, handler };
  };

  afterEach(() => jest.restoreAllMocks());

  it('o evento de Jogatina concluída gera exatamente uma notificação, mesmo reprocessado', async () => {
    const { db, handler } = build();
    const onSessionCompleted = handler('GAMEPLAY_SESSION_COMPLETED');

    await onSessionCompleted({ hostProfileId: 'p1' });
    await onSessionCompleted({ hostProfileId: 'p1' });

    const notifications = db.rows('notifications');
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      recipientProfileId: 'p1',
      type: BADGE_UNLOCKED_NOTIFICATION,
      entityId: 'sessions_3',
      title: 'Insígnia desbloqueada: Líder de Esquadrão',
      body: 'Você ganhou +20 Z-Coins. Veja suas conquistas.',
      read: false,
    });
    expect(db.rows('user_badges')).toHaveLength(1);
    expect(db.rows('zcoin_transactions')).toHaveLength(1);
    expect(
      db.rows('user_profiles').find((p) => p.$id === 'p1')?.zcoinBalance,
    ).toBe(20);
  });

  it('desbloqueios simultâneos também geram um único aviso', async () => {
    const { db, service } = build();
    db.holdCommits(2);

    await Promise.all([
      service.reconcile('p1', 'sessions_3'),
      service.reconcile('p1', 'sessions_3'),
    ]);

    expect(db.rows('notifications')).toHaveLength(1);
    expect(
      db.rows('user_profiles').find((p) => p.$id === 'p1')?.zcoinBalance,
    ).toBe(20);
  });

  it('sem atingir o limiar não há insígnia nem aviso', async () => {
    const { db, service } = build();
    db.tables.get('gameplay_sessions')?.delete('s3');

    await service.reconcile('p1', 'sessions_3');

    expect(db.rows('notifications')).toHaveLength(0);
    expect(db.rows('user_badges')).toHaveLength(0);
  });
});

import { BadRequestException, ForbiddenException } from '@nestjs/common';
import {
  immediateTransactions,
  memoryCache,
  SafetyTablesDB,
} from '../../../test/support/safety-tables-db';
import { UserBlocksService } from './user-blocks.service';

describe('UserBlocksService', () => {
  const ana = { $id: 'p-ana', userId: 'u-ana', gamertag: 'ana', fingerprint: 'f-ana' };
  const bia = { $id: 'p-bia', userId: 'u-bia', gamertag: 'bia', fingerprint: 'f-bia' };
  const caio = { $id: 'p-caio', userId: 'u-caio', gamertag: 'caio', fingerprint: 'f-caio' };

  const setup = () => {
    const db = new SafetyTablesDB()
      .seed('user_profiles', [ana, bia, caio])
      .seed('user_blocks', [])
      .seed('notifications', [])
      .seed('connections', [
        { $id: 'c-ana-bia', requesterProfileId: ana.$id, targetProfileId: bia.$id },
        { $id: 'c-bia-ana', requesterProfileId: bia.$id, targetProfileId: ana.$id },
        { $id: 'c-ana-caio', requesterProfileId: ana.$id, targetProfileId: caio.$id },
      ]);
    const outbox = {
      enqueue: jest.fn().mockResolvedValue(undefined),
      enqueueImmediate: jest.fn().mockResolvedValue(undefined),
      processOutbox: jest.fn().mockResolvedValue(undefined),
    };
    const transactions = immediateTransactions();
    const cache = memoryCache();
    const service = new UserBlocksService(
      { tablesDB: db } as any,
      transactions as any,
      outbox as any,
      cache as any,
    );
    return { db, outbox, transactions, cache, service };
  };

  it('desfaz o seguir nos dois sentidos na mesma transação do bloqueio', async () => {
    const { db, outbox, service } = setup();

    await expect(service.block(ana.userId, bia.$id)).resolves.toEqual({
      profileId: bia.$id,
      blocked: true,
    });

    expect(db.rows('connections').map((row) => row.$id)).toEqual(['c-ana-caio']);
    expect(db.rows('user_blocks')).toEqual([
      expect.objectContaining({
        $id: UserBlocksService.rowId(ana.$id, bia.$id),
        blockerProfileId: ana.$id,
        blockedProfileId: bia.$id,
      }),
    ]);
    const transactional = db.writes.filter((write) => write.transactionId);
    expect(new Set(transactional.map((write) => write.transactionId)).size).toBe(1);
    expect(transactional.map((write) => write.tableId).sort()).toEqual([
      'connections',
      'connections',
      'user_blocks',
    ]);
    expect(outbox.enqueue).toHaveBeenCalledTimes(2);
    expect(outbox.enqueue).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        type: 'SOCIAL_CONNECTION',
        payload: expect.objectContaining({ action: 'delete' }),
      }),
    );
  });

  it('não avisa o bloqueado', async () => {
    const { db, service } = setup();
    await service.block(ana.userId, bia.$id);
    expect(db.rows('notifications')).toEqual([]);
    expect(db.createRow).not.toHaveBeenCalledWith(
      expect.objectContaining({ tableId: 'notifications' }),
    );
  });

  it('repetir o bloqueio não cria um segundo registro', async () => {
    const { db, service } = setup();
    await service.block(ana.userId, bia.$id);
    await service.block(ana.userId, bia.$id);
    expect(db.rows('user_blocks')).toHaveLength(1);
  });

  it('trata o bloqueio simultâneo (chave já gravada) como sucesso', async () => {
    const { db, service } = setup();
    db.createRow.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 409 }));
    await expect(service.block(ana.userId, bia.$id)).resolves.toEqual(
      expect.objectContaining({ blocked: true }),
    );
  });

  it('não permite bloquear o próprio perfil', async () => {
    const { service } = setup();
    await expect(service.block(ana.userId, ana.$id)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('oculta perfis nos dois sentidos, com fingerprint, e usa o cache', async () => {
    const { db, service } = setup();
    await service.block(ana.userId, bia.$id);

    const forAna = await service.hiddenForUser(ana.userId);
    const forBia = await service.hiddenForUser(bia.userId);
    expect([...forAna.profileIds]).toEqual([bia.$id]);
    expect(forAna.hidesFingerprint('f-bia')).toBe(true);
    expect([...forBia.profileIds]).toEqual([ana.$id]);
    expect(forBia.hidesProfile(caio.$id)).toBe(false);

    const reads = db.listRows.mock.calls.length;
    await service.hiddenForUser(ana.userId);
    expect(db.listRows.mock.calls.length).toBe(reads);
  });

  it('visitante sem sessão não tem filtro', async () => {
    const { db, service } = setup();
    const hidden = await service.hiddenForUser(undefined);
    expect(hidden.isEmpty).toBe(true);
    expect(db.listRows).not.toHaveBeenCalled();
  });

  it('desbloquear restaura a visibilidade imediatamente para os dois', async () => {
    const { service } = setup();
    await service.block(ana.userId, bia.$id);
    expect((await service.hiddenForUser(ana.userId)).isEmpty).toBe(false);
    expect((await service.hiddenForUser(bia.userId)).isEmpty).toBe(false);

    await service.unblock(ana.userId, bia.$id);

    expect((await service.hiddenForUser(ana.userId)).isEmpty).toBe(true);
    expect((await service.hiddenForUser(bia.userId)).isEmpty).toBe(true);
    await expect(service.isBlockedBetween(ana.$id, bia.$id)).resolves.toBe(false);
  });

  it('só quem bloqueou consegue desbloquear', async () => {
    const { service } = setup();
    await service.block(ana.userId, bia.$id);
    await service.unblock(bia.userId, ana.$id);
    await expect(service.isBlockedBetween(ana.$id, bia.$id)).resolves.toBe(true);
  });

  it('recusa interação nos dois sentidos com mensagem genérica', async () => {
    const { service } = setup();
    await service.block(ana.userId, bia.$id);
    for (const [actor, target] of [
      [bia.$id, ana.$id],
      [ana.$id, bia.$id],
    ])
      await expect(
        service.assertCanInteract(actor, target, 'Não foi possível seguir este perfil.'),
      ).rejects.toThrow(new ForbiddenException('Não foi possível seguir este perfil.'));
    await expect(service.assertCanInteract(caio.$id, ana.$id)).resolves.toBeUndefined();
  });

  it('lista só os bloqueios da própria sessão, sem expor quem bloqueou você', async () => {
    const { service } = setup();
    await service.block(ana.userId, bia.$id);
    await expect(service.list(ana.userId)).resolves.toEqual({
      items: [
        expect.objectContaining({ profileId: bia.$id, gamertag: 'bia' }),
      ],
    });
    await expect(service.list(bia.userId)).resolves.toEqual({ items: [] });
  });
});

import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { normalizeListItemNote } from '../lists/list-item-note';
import { ItemNoteInput } from './social.dto';
import { SocialService } from './social.service';

describe('SocialService list item notes', () => {
  const lists: Record<string, any> = {
    mine: { $id: 'mine', ownerFingerprint: 'fp-owner', ownerType: 'user' },
    other: { $id: 'other', ownerFingerprint: 'fp-other', ownerType: 'user' },
    system: {
      $id: 'system',
      ownerFingerprint: 'system:zetho',
      ownerType: 'system',
      status: 'draft',
    },
  };
  const items: Record<string, any> = {
    'item-1': { $id: 'item-1', list: 'mine', orderKey: 'a0', reason: null },
    'item-x': { $id: 'item-x', list: 'other', orderKey: 'a0' },
  };

  const setup = () => {
    const getRow = jest.fn().mockImplementation(async ({ tableId, rowId }) => {
      const row = tableId === 'lists' ? lists[rowId] : items[rowId];
      if (!row) throw { code: 404 };
      return row;
    });
    const updateRow = jest
      .fn()
      .mockImplementation(async ({ rowId, data }) => ({
        ...items[rowId],
        ...data,
      }));
    const listRows = jest
      .fn()
      .mockResolvedValue({ rows: [{ $id: 'p1', fingerprint: 'fp-owner' }] });
    const outbox = {
      enqueue: jest.fn().mockResolvedValue(undefined),
      processOutbox: jest.fn().mockResolvedValue(undefined),
    };
    const service = new SocialService(
      { tablesDB: { getRow, updateRow, listRows } } as any,
      { runInTransaction: async (fn: any) => fn({ txId: 'tx-1' }) } as any,
      outbox as any,
      { invalidate: jest.fn() } as any,
      { assertCanInteract: jest.fn() } as any,
    );
    return { service, updateRow, outbox };
  };

  it('lets the owner save a trimmed note, writing only the note column', async () => {
    const { service, updateRow, outbox } = setup();
    const row = await service.updateItemNote(
      'u1',
      'mine',
      'item-1',
      '  Zerei com meu pai em 1998.\r\n\r\n\r\nInesquecível.  ',
    );
    expect(updateRow).toHaveBeenCalledWith(
      expect.objectContaining({
        tableId: 'list_items',
        rowId: 'item-1',
        data: { note: 'Zerei com meu pai em 1998.\n\nInesquecível.' },
        transactionId: 'tx-1',
      }),
    );
    expect(row).toMatchObject({ orderKey: 'a0', note: expect.any(String) });
    expect(outbox.enqueue).toHaveBeenCalledWith(
      'tx-1',
      expect.objectContaining({ type: 'SOCIAL_TIMELINE' }),
    );
  });

  it('removes the note when it is empty or null', async () => {
    const { service, updateRow } = setup();
    await service.updateItemNote('u1', 'mine', 'item-1', '   ');
    await service.updateItemNote('u1', 'mine', 'item-1', null);
    expect(updateRow.mock.calls.map(([call]) => call.data)).toEqual([
      { note: null },
      { note: null },
    ]);
  });

  it('refuses other people lists, items from another list and system lists', async () => {
    const { service, updateRow } = setup();
    await expect(
      service.updateItemNote('u1', 'other', 'item-x', 'nota'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.updateItemNote('u1', 'mine', 'item-x', 'nota'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.updateItemNote('u1', 'system', 'item-1', 'nota'),
    ).rejects.toThrow('justificativa editorial');
    expect(updateRow).not.toHaveBeenCalled();
  });

  it('rejects notes above the limit', async () => {
    const { service, updateRow } = setup();
    await expect(
      service.updateItemNote('u1', 'mine', 'item-1', 'a'.repeat(281)),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(normalizeListItemNote('a'.repeat(280))).toHaveLength(280);
    expect(updateRow).not.toHaveBeenCalled();
  });

  it('validates the request body', async () => {
    const ok = await validate(plainToInstance(ItemNoteInput, { note: 'ok' }));
    const cleared = await validate(
      plainToInstance(ItemNoteInput, { note: null }),
    );
    const tooLong = await validate(
      plainToInstance(ItemNoteInput, { note: 'a'.repeat(281) }),
    );
    const wrongType = await validate(
      plainToInstance(ItemNoteInput, { note: 42 }),
    );
    expect(ok).toHaveLength(0);
    expect(cleared).toHaveLength(0);
    expect(tooLong.length).toBeGreaterThan(0);
    expect(wrongType.length).toBeGreaterThan(0);
  });

  it('keeps the note when an item is reordered', async () => {
    const { service, updateRow } = setup();
    items['item-1'].note = 'Minha nota';
    (service as any).db.listRows = jest
      .fn()
      .mockImplementation(async ({ tableId }) =>
        tableId === 'user_profiles'
          ? { rows: [{ $id: 'p1', fingerprint: 'fp-owner' }] }
          : { rows: [] },
      );
    await service.updateItem('u1', 'mine', 'item-1', { orderKey: 'b0' });
    const itemWrite = updateRow.mock.calls.find(
      ([call]) => call.tableId === 'list_items',
    )?.[0];
    expect(itemWrite.data).toEqual({ orderKey: 'b0' });
    delete items['item-1'].note;
  });
});

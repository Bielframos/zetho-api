import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { Query } from 'node-appwrite';
import { ENTRY_NOTES_TABLE, EntryDetailsService } from './entry-details.service';
import { EntryDetailsInput, EntryInput } from './social.dto';

const NOW = new Date('2026-11-30T15:00:00.000Z');

function harness(
  opts: {
    read?: Record<string, unknown> | null;
    history?: Record<string, unknown>[];
    noteRow?: Record<string, unknown> | null;
    noteRows?: Record<string, unknown>[];
  } = {},
) {
  const tablesDB = {
    listRows: jest.fn(async ({ tableId }: { tableId: string }) => {
      if (tableId === 'user_profiles')
        return { rows: [{ $id: 'p1', userId: 'u1', fingerprint: 'f1' }] };
      if (tableId === 'z_entries') return { rows: opts.history ?? [] };
      if (tableId === 'z_entries_read')
        return { rows: opts.read ? [opts.read] : [] };
      if (tableId === ENTRY_NOTES_TABLE) return { rows: opts.noteRows ?? [] };
      return { rows: [] };
    }),
    getRow: jest.fn(
      async ({ tableId, rowId }: { tableId: string; rowId: string }) => {
        if (tableId === 'games') return { $id: rowId };
        if (tableId === 'game_platforms' && rowId === 'ps5')
          return { $id: 'ps5', name: 'PlayStation 5' };
        if (tableId === ENTRY_NOTES_TABLE && opts.noteRow)
          return opts.noteRow;
        throw { code: 404 };
      },
    ),
    createRow: jest.fn(async ({ rowId, data }: any) => ({ $id: rowId, ...data })),
    upsertRow: jest.fn(async ({ rowId, data }: any) => ({ $id: rowId, ...data })),
    deleteRow: jest.fn(async () => ({})),
  };
  const outbox = {
    enqueue: jest.fn().mockResolvedValue(undefined),
    processOutbox: jest.fn().mockResolvedValue(undefined),
  };
  const transactions = {
    runInTransaction: async (work: any) => work({ txId: 'tx-1' }),
  };
  const service = new EntryDetailsService(
    { tablesDB } as any,
    transactions as any,
    outbox as any,
  );
  return { service, tablesDB, outbox };
}

const completed = {
  status: 'completed',
  liked: true,
  hyped: false,
  playedPlatform: null,
  playedPlatformId: 'ps5',
  completionType: 'Campanha Principal',
  playtimeMinutes: 600,
  finishedAt: '2026-11-30T00:00:00.000+00:00',
  startedAt: null,
  replays: null,
};

const entryWrites = (tablesDB: ReturnType<typeof harness>['tablesDB']) =>
  tablesDB.createRow.mock.calls
    .map(([call]) => call)
    .filter((call: any) => call.tableId === 'z_entries');

describe('EntryDetailsService', () => {
  it('saves dates, replays and the private note in one call, never in public tables', async () => {
    const { service, tablesDB, outbox } = harness({
      read: completed,
      history: [{ $id: 'e1', processedAt: '2026-11-30T10:00:00.000Z' }],
    });

    const result = await service.saveDetails(
      'u1',
      'g1',
      {
        startedAt: '2026-10-01',
        finishedAt: '2026-11-20',
        replays: 1,
        note: '  Zerei com meu irmão\r\nno sofá  ',
      },
      NOW,
    );

    const [write] = entryWrites(tablesDB);
    expect(write.transactionId).toBe('tx-1');
    expect(write.data).toEqual({
      ...completed,
      startedAt: '2026-10-01T00:00:00.000Z',
      finishedAt: '2026-11-20T00:00:00.000Z',
      replays: 1,
      gameId: 'g1',
      ownerFingerprint: 'f1',
    });
    expect(write.data).not.toHaveProperty('note');
    expect(tablesDB.upsertRow).toHaveBeenCalledWith(
      expect.objectContaining({
        tableId: ENTRY_NOTES_TABLE,
        transactionId: 'tx-1',
        data: {
          ownerFingerprint: 'f1',
          gameId: 'g1',
          note: 'Zerei com meu irmão\nno sofá',
        },
      }),
    );
    expect(outbox.enqueue).toHaveBeenCalledWith(
      'tx-1',
      expect.objectContaining({ type: 'SOCIAL_ENTRY_SYNC' }),
    );
    // Completing the diary must not resurface the game in followers' feeds.
    expect(outbox.enqueue).not.toHaveBeenCalledWith(
      'tx-1',
      expect.objectContaining({ type: 'SOCIAL_TIMELINE' }),
    );
    expect(JSON.stringify(outbox.enqueue.mock.calls)).not.toContain('irmão');
    expect(result.note).toBe('Zerei com meu irmão\nno sofá');
    expect(result.entry).toMatchObject({ status: 'completed', replays: 1 });
  });

  it('rejects a start after the saved finish date without writing', async () => {
    const { service, tablesDB } = harness({
      read: { ...completed, finishedAt: '2026-03-10T00:00:00.000+00:00' },
    });
    await expect(
      service.saveDetails('u1', 'g1', { startedAt: '2026-04-01' }, NOW),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tablesDB.createRow).not.toHaveBeenCalled();
    expect(tablesDB.upsertRow).not.toHaveBeenCalled();
  });

  it('rejects future and impossible dates before touching the database', async () => {
    const { service, tablesDB } = harness({ read: completed });
    await expect(
      service.saveDetails('u1', 'g1', { finishedAt: '2027-01-01' }, NOW),
    ).rejects.toThrow('A data não pode estar no futuro.');
    await expect(
      service.saveDetails('u1', 'g1', { startedAt: '2026-02-30' }, NOW),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.saveDetails('u1', 'g1', { replays: 1000 }, NOW),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tablesDB.listRows).not.toHaveBeenCalled();
    expect(tablesDB.createRow).not.toHaveBeenCalled();
  });

  it('requires a status: details never create or change the status', async () => {
    const { service, tablesDB } = harness({ read: { status: null } });
    await expect(
      service.saveDetails('u1', 'g1', { note: 'oi' }, NOW),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tablesDB.createRow).not.toHaveBeenCalled();
    expect(tablesDB.upsertRow).not.toHaveBeenCalled();
  });

  it('builds on a status saved a moment ago that is not projected yet', async () => {
    const { service, tablesDB } = harness({
      read: { ...completed, status: 'playing', completionType: null },
      history: [
        {
          $id: 'e2',
          ...completed,
          finishedAt: null,
          processedAt: null,
        },
      ],
    });
    await service.saveDetails('u1', 'g1', { finishedAt: '2026-11-29' }, NOW);
    const [write] = entryWrites(tablesDB);
    expect(write.data).toMatchObject({
      status: 'completed',
      completionType: 'Campanha Principal',
      finishedAt: '2026-11-29T00:00:00.000Z',
    });
  });

  it('a note-only change creates no public entry event', async () => {
    const { service, tablesDB, outbox } = harness({ read: completed });
    await service.saveDetails('u1', 'g1', { note: 'Só para mim' }, NOW);
    expect(tablesDB.createRow).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
    expect(tablesDB.upsertRow).toHaveBeenCalledWith(
      expect.objectContaining({ tableId: ENTRY_NOTES_TABLE }),
    );
  });

  it('an unchanged form writes nothing', async () => {
    const { service, tablesDB, outbox } = harness({ read: completed });
    await service.saveDetails(
      'u1',
      'g1',
      { finishedAt: '2026-11-30', playtimeMinutes: 600 },
      NOW,
    );
    expect(tablesDB.createRow).not.toHaveBeenCalled();
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });

  it('clearing the note deletes the private row', async () => {
    const { service, tablesDB } = harness({
      read: completed,
      noteRow: { $id: 'n1', ownerFingerprint: 'f1', gameId: 'g1', note: 'x' },
    });
    const result = await service.saveDetails('u1', 'g1', { note: '   ' }, NOW);
    expect(tablesDB.deleteRow).toHaveBeenCalledWith(
      expect.objectContaining({
        tableId: ENTRY_NOTES_TABLE,
        transactionId: 'tx-1',
      }),
    );
    expect(result.note).toBeNull();
  });

  it('keeps the completion type only for completed games', async () => {
    const { service, tablesDB } = harness({
      read: { ...completed, status: 'playing', completionType: null },
    });
    await service.saveDetails(
      'u1',
      'g1',
      { completionType: 'Campanha Principal', playtimeMinutes: 90 },
      NOW,
    );
    const [write] = entryWrites(tablesDB);
    expect(write.data).toMatchObject({
      completionType: null,
      playtimeMinutes: 90,
    });
  });

  it('rejects an unknown catalog platform', async () => {
    const { service, tablesDB } = harness({ read: completed });
    await expect(
      service.saveDetails('u1', 'g1', { playedPlatformId: 'nope' }, NOW),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(tablesDB.createRow).not.toHaveBeenCalled();
  });

  it('keeps legacy entries without the diary columns valid', async () => {
    const legacy = { ...completed } as Record<string, unknown>;
    delete legacy.startedAt;
    delete legacy.finishedAt;
    delete legacy.replays;
    const { service, tablesDB } = harness({ read: legacy });
    await service.saveDetails('u1', 'g1', { playtimeMinutes: 60 }, NOW);
    const [write] = entryWrites(tablesDB);
    expect(write.data).toMatchObject({
      startedAt: null,
      finishedAt: null,
      replays: null,
      playtimeMinutes: 60,
    });
  });

  it('retries a transaction conflict', async () => {
    const { service, tablesDB } = harness({ read: completed });
    tablesDB.createRow.mockRejectedValueOnce({ code: 409 });
    await service.saveDetails('u1', 'g1', { replays: 2 }, NOW);
    expect(entryWrites(tablesDB)).toHaveLength(2);
  });

  describe('notes', () => {
    it("returns only the caller's own notes", async () => {
      const { service, tablesDB } = harness({
        noteRows: [
          { gameId: 'g1', ownerFingerprint: 'f1', note: 'minha' },
          { gameId: 'g2', ownerFingerprint: 'f2', note: 'de outra pessoa' },
        ],
      });
      await expect(service.notes('u1', 'g1,g2,g1')).resolves.toEqual({
        notes: { g1: 'minha' },
      });
      const query = tablesDB.listRows.mock.calls.find(
        ([call]: any) => call.tableId === ENTRY_NOTES_TABLE,
      )![0] as any;
      expect(query.queries).toEqual(
        expect.arrayContaining([
          Query.equal('ownerFingerprint', 'f1'),
          Query.equal('gameId', ['g1', 'g2']),
        ]),
      );
    });

    it('rejects empty, malformed or oversized requests', async () => {
      const { service } = harness();
      await expect(service.notes('u1', '')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(service.notes('u1', 'a b')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      const many = Array.from({ length: 101 }, (_, i) => `g${i}`).join(',');
      await expect(service.notes('u1', many)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('HTTP contract', () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    const validate = (metatype: any, value: unknown) =>
      pipe.transform(value, { type: 'body', metatype });

    it('accepts the diary fields and rejects oversize notes or bad formats', async () => {
      await expect(
        validate(EntryDetailsInput, {
          startedAt: '2026-01-02',
          finishedAt: null,
          replays: 0,
          note: 'ok',
        }),
      ).resolves.toBeDefined();
      await expect(
        validate(EntryDetailsInput, { note: 'x'.repeat(501) }),
      ).rejects.toBeDefined();
      await expect(
        validate(EntryDetailsInput, { startedAt: '02/01/2026' }),
      ).rejects.toBeDefined();
      await expect(
        validate(EntryDetailsInput, { status: 'completed' }),
      ).rejects.toBeDefined();
    });

    it('keeps the toggle endpoint contract unchanged', async () => {
      await expect(
        validate(EntryInput, { gameId: 'g1', status: 'completed' }),
      ).resolves.toBeDefined();
      await expect(
        validate(EntryInput, { gameId: 'g1', note: 'privada' }),
      ).rejects.toBeDefined();
    });
  });
});

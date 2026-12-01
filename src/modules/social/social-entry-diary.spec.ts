import { SocialService } from './social.service';
import { ZethoHandler } from '../webhook/handlers/zetho.handler';

/** One-tap status writes keep the diary columns and fill today's date. */
describe('SocialService.createEntry diary dates', () => {
  const make = (prior: Record<string, unknown> | null) => {
    const createRow = jest
      .fn()
      .mockImplementation(async ({ data, rowId }) => ({ $id: rowId, ...data }));
    const listRows = jest.fn().mockImplementation(async ({ tableId }) => ({
      rows:
        tableId === 'user_profiles'
          ? [{ $id: 'p1', fingerprint: 'f1' }]
          : tableId === 'z_entries_read' && prior
            ? [prior]
            : [],
    }));
    const getRow = jest.fn().mockRejectedValue({ code: 404 });
    const service = new SocialService(
      { tablesDB: { listRows, createRow, getRow } } as any,
      { runInTransaction: async (fn: any) => fn({ txId: 'tx-1' }) } as any,
      {
        enqueue: jest.fn().mockResolvedValue(undefined),
        processOutbox: jest.fn().mockResolvedValue(undefined),
      } as any,
      { invalidate: jest.fn() } as any,
      { assertCanInteract: jest.fn() } as any,
    );
    const entryData = () =>
      createRow.mock.calls
        .map(([call]) => call)
        .filter((call) => call.tableId === 'z_entries')
        .at(-1)?.data;
    return { service, entryData };
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-11-30T15:00:00.000Z') });
  });
  afterEach(() => jest.useRealTimers());

  it('fills the finish date with today when marking "Zerei" without one', async () => {
    const { service, entryData } = make({ status: 'playing' });
    await service.createEntry('u1', { gameId: 'g1', status: 'completed' });
    expect(entryData()).toMatchObject({
      status: 'completed',
      finishedAt: '2026-11-30T00:00:00.000Z',
    });
  });

  it('keeps an informed finish date, replays and start through status changes', async () => {
    const dates = {
      startedAt: '2026-01-02T00:00:00.000+00:00',
      finishedAt: '2026-02-03T00:00:00.000+00:00',
      replays: 2,
    };
    const { service, entryData } = make({ status: 'dropped', ...dates });
    await service.createEntry('u1', { gameId: 'g1', status: 'completed' });
    expect(entryData()).toMatchObject({ status: 'completed', ...dates });
  });

  it('toggling the status off keeps the diary dates', async () => {
    const dates = { finishedAt: '2026-02-03T00:00:00.000+00:00', replays: 0 };
    const { service, entryData } = make({ status: 'completed', ...dates });
    await service.createEntry('u1', { gameId: 'g1', status: 'completed' });
    expect(entryData()).toMatchObject(dates);
    expect(entryData().status).toBeUndefined();
  });

  it('fills the start date when marking "Jogando" on a fresh entry', async () => {
    const { service, entryData } = make(null);
    await service.createEntry('u1', { gameId: 'g1', status: 'playing' });
    expect(entryData()).toMatchObject({
      status: 'playing',
      startedAt: '2026-11-30T00:00:00.000Z',
    });
    expect(entryData().finishedAt).toBeUndefined();
  });

  it('likes and other statuses do not invent dates', async () => {
    const { service, entryData } = make({ status: 'backlog' });
    await service.createEntry('u1', { gameId: 'g1', liked: true });
    expect(entryData().startedAt).toBeUndefined();
    expect(entryData().finishedAt).toBeUndefined();
    await service.createEntry('u1', { gameId: 'g1', status: 'dropped' });
    expect(entryData().finishedAt).toBeUndefined();
  });
});

describe('ZethoHandler read model diary columns', () => {
  const handler = new ZethoHandler(
    { tablesDB: {} } as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const build = (entry: Record<string, unknown>) =>
    (handler as any).buildReadModelData(
      { gameId: 'g1', ownerFingerprint: 'f1', status: 'completed', ...entry },
      { likedEver: false, maxStatusReached: 'completed', statusChangedAt: null },
    );

  it('projects start, finish and replays', () => {
    expect(
      build({
        startedAt: '2026-01-02T00:00:00.000+00:00',
        finishedAt: null,
        replays: 3,
      }),
    ).toMatchObject({
      startedAt: '2026-01-02T00:00:00.000+00:00',
      finishedAt: null,
      replays: 3,
    });
  });

  it('events written before the columns existed do not erase them', () => {
    const data = build({});
    expect(data).not.toHaveProperty('startedAt');
    expect(data).not.toHaveProperty('finishedAt');
    expect(data).not.toHaveProperty('replays');
  });
});

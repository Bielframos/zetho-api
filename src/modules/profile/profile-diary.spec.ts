import { ValidationPipe } from '@nestjs/common';
import { ProfileDiaryQuery } from './profile-entries.dto';
import { diaryMoment, ProfileEntriesService } from './profile-entries.service';

describe('ProfileEntriesService.diary', () => {
  let entries: any[];
  let games: any[];
  let ratings: any[];
  let platforms: any[];
  const listRows = jest.fn();
  const service = new ProfileEntriesService({ tablesDB: { listRows } } as never);
  const query = (options: Partial<ProfileDiaryQuery> = {}) =>
    Object.assign(new ProfileDiaryQuery(), options);
  const entry = (id: string, fields: Record<string, unknown>) => ({
    $id: id,
    gameId: id,
    ownerFingerprint: 'owner',
    status: 'completed',
    $updatedAt: '2026-09-01T00:00:00Z',
    statusChangedAt: null,
    ...fields,
  });

  beforeEach(() => {
    games = [];
    ratings = [];
    platforms = [];
    listRows.mockReset().mockImplementation(({ tableId, queries }) => {
      const parsed = queries.map((q: string) => JSON.parse(q));
      const equals = (field: string) =>
        parsed.find((q: any) => q.method === 'equal' && q.attribute === field)
          ?.values ?? [];
      if (tableId === 'games')
        return { rows: games.filter((g) => equals('$id').includes(g.$id)) };
      if (tableId === 'ratings')
        return {
          rows: ratings.filter(
            (r) =>
              equals('ownerFingerprint').includes(r.ownerFingerprint) &&
              equals('gameId').includes(r.gameId),
          ),
        };
      if (tableId === 'game_platforms')
        return { rows: platforms.filter((p) => equals('$id').includes(p.$id)) };
      const filtered = entries.filter(
        (e) =>
          equals('ownerFingerprint').includes(e.ownerFingerprint) &&
          equals('status').includes(e.status),
      );
      return { rows: filtered, total: filtered.length };
    });
  });

  it('orders finished and started games by their diary day with month keys', async () => {
    entries = [
      entry('a', { finishedAt: '2026-03-10T00:00:00.000+00:00' }),
      entry('b', { status: 'playing', startedAt: '2026-05-02T00:00:00.000+00:00' }),
      // Sem data própria: usa o dia (São Paulo) em que o status mudou.
      entry('c', { statusChangedAt: '2026-04-01T01:00:00.000Z' }),
      entry('d', {}),
      entry('x', { status: 'backlog', statusChangedAt: '2026-06-01T00:00:00Z' }),
    ];
    games = ['a', 'b', 'c', 'd', 'x'].map((id) => ({ $id: id, name: id, slug: id }));
    const page = await service.diary('owner', query());
    expect(page.total).toBe(4);
    expect(
      page.rows.map((row) => [row.gameId, row.kind, row.date, row.dateSource, row.monthKey]),
    ).toEqual([
      ['b', 'started', '2026-05-02', 'started', '2026-05'],
      ['c', 'completed', '2026-03-31', 'status', '2026-03'],
      ['a', 'completed', '2026-03-10', 'finished', '2026-03'],
      ['d', 'completed', null, null, 'unknown'],
    ]);
    expect(listRows).toHaveBeenCalledWith(
      expect.objectContaining({ tableId: 'z_entries_read' }),
    );
  });

  it('paginates the full ordered set and adds rating and platform name', async () => {
    entries = Array.from({ length: 5 }, (_, i) =>
      entry(`g${i}`, {
        finishedAt: `2026-0${i + 1}-15T00:00:00.000+00:00`,
        playedPlatformId: i === 3 ? 'ps5' : null,
        playedPlatform: i === 2 ? 'PC/Steam' : null,
        replays: i === 3 ? 2 : null,
      }),
    );
    games = entries.map((e) => ({ $id: e.gameId, name: e.gameId, slug: e.gameId }));
    ratings = [
      { gameId: 'g3', ownerFingerprint: 'owner', rating: 4.5 },
      { gameId: 'g3', ownerFingerprint: 'someone-else', rating: 1 },
    ];
    platforms = [{ $id: 'ps5', name: 'PlayStation 5' }];
    const first = await service.diary('owner', query({ limit: 2, offset: 0 }));
    const second = await service.diary('owner', query({ limit: 2, offset: 2 }));
    expect(first.rows.map((r) => r.gameId)).toEqual(['g4', 'g3']);
    expect(second.rows.map((r) => r.gameId)).toEqual(['g2', 'g1']);
    expect(first.rows[1]).toMatchObject({
      rating: 4.5,
      platformName: 'PlayStation 5',
      replays: 2,
      finishedAt: '2026-04-15',
    });
    expect(second.rows[0]).toMatchObject({ platformName: 'PC/Steam', rating: null });
  });

  it('never exposes the private note or reads the notes table', async () => {
    entries = [entry('a', { finishedAt: '2026-03-10T00:00:00.000+00:00', note: 'vazou?' })];
    games = [{ $id: 'a', name: 'a', slug: 'a' }];
    const page = await service.diary('owner', query());
    expect(JSON.stringify(page)).not.toContain('vazou');
    expect(listRows).not.toHaveBeenCalledWith(
      expect.objectContaining({ tableId: 'z_entry_notes' }),
    );
  });

  it('rejects an invalid fingerprint', async () => {
    await expect(service.diary('a b', query())).rejects.toThrow('Perfil inválido');
  });

  it('validates the public query', async () => {
    const pipe = new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    const meta = { type: 'query' as const, metatype: ProfileDiaryQuery };
    await expect(pipe.transform({ limit: '10', offset: '20' }, meta)).resolves.toMatchObject({
      limit: 10,
      offset: 20,
    });
    await expect(pipe.transform({ limit: '500' }, meta)).rejects.toBeDefined();
  });

  it('uses the São Paulo day of a status change late at night', () => {
    expect(
      diaryMoment({ status: 'playing', statusChangedAt: '2026-12-01T02:00:00.000Z' }),
    ).toEqual({ kind: 'started', day: '2026-11-30', source: 'status' });
  });
});

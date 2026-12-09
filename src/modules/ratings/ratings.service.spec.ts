import { NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Query } from 'node-appwrite';
import { ProfileRatingsQueryDto } from './ratings.dto';
import { RatingsService } from './ratings.service';

describe('RatingsService achievement outbox', () => {
  it('reports an outbox failure after a persisted review deletion', async () => {
    const listRows = jest.fn().mockImplementation(({ tableId }) => {
      if (tableId === 'user_profiles')
        return Promise.resolve({
          rows: [{ $id: 'profile-1', fingerprint: 'fingerprint-1' }],
          total: 1,
        });
      if (tableId === 'ratings')
        return Promise.resolve({
          rows: [{ $id: 'rating-1', rating: 4 }],
          total: 1,
        });
      if (tableId === 'games') return Promise.resolve({ rows: [], total: 0 });
      throw new Error(tableId);
    });
    const deleteRow = jest.fn().mockResolvedValue({});
    const enqueueImmediate = jest
      .fn()
      .mockRejectedValue(new Error('outbox unavailable'));
    const createTransaction = jest.fn().mockResolvedValue({ $id: 'tx-1' });
    const updateTransaction = jest.fn().mockResolvedValue({});
    const service = new RatingsService(
      {
        tablesDB: { listRows, deleteRow, createTransaction, updateTransaction },
      } as any,
      {} as any,
      {
        enqueueImmediate,
        enqueue: jest.fn().mockRejectedValue(new Error('outbox unavailable')),
      } as any,
      { del: jest.fn() } as any,
    );

    await expect(service.deleteRating('user-1', 'game-1')).rejects.toThrow(
      'outbox unavailable',
    );
    expect(deleteRow).toHaveBeenCalledWith(
      expect.objectContaining({ tableId: 'ratings', rowId: 'rating-1' }),
    );
    expect(updateTransaction).toHaveBeenCalledWith({
      transactionId: 'tx-1',
      rollback: true,
    });
  });
});

describe('RatingsService.getRatingsFeed', () => {
  const createService = (listRows: jest.Mock) =>
    new RatingsService(
      { tablesDB: { listRows } } as any,
      {} as any,
      { enqueueImmediate: jest.fn() } as any,
      { del: jest.fn() } as any,
    );

  it('filters out ratings without content before paginating and hydrating the feed', async () => {
    const ratings = [
      {
        $id: 'rating-1',
        $createdAt: '2026-08-18T12:00:00.000Z',
        gameId: 'game-1',
        ownerFingerprint: 'fingerprint-1',
        rating: 4.5,
        content: '<p>Ótima trilha sonora.</p>',
      },
      {
        $id: 'rating-2',
        $createdAt: '2026-08-18T12:00:00.000Z',
        gameId: 'missing-game',
        ownerFingerprint: 'missing-author',
        rating: 3,
        content: '<p>Gostei do combate.</p>',
      },
    ];
    const listRows = jest.fn().mockImplementation(({ tableId }) => {
      if (tableId === 'ratings') {
        return Promise.resolve({ rows: ratings, total: 5 });
      }
      if (tableId === 'games') {
        return Promise.resolve({
          rows: [
            {
              $id: 'game-1',
              name: 'Jogo Um',
              slug: 'jogo-um',
              coverUrl: 'https://example.com/game-1.webp',
            },
          ],
          total: 1,
        });
      }
      return Promise.resolve({
        rows: [
          {
            $id: 'profile-1',
            fingerprint: 'fingerprint-1',
            gamertag: 'player-one',
            avatarUrl: 'https://example.com/avatar.webp',
          },
        ],
        total: 1,
      });
    });
    const service = createService(listRows);

    const result = await service.getRatingsFeed(2, 2);

    expect(listRows).toHaveBeenCalledTimes(3);
    expect(listRows).toHaveBeenNthCalledWith(1, {
      databaseId: 'app',
      tableId: 'ratings',
      queries: [
        Query.isNotNull('content'),
        Query.notEqual('content', ''),
        Query.orderDesc('$createdAt'),
        Query.orderDesc('$id'),
        Query.limit(2),
        Query.offset(2),
      ],
    });

    const gameRequest = listRows.mock.calls.find(
      ([request]) => request.tableId === 'games',
    )?.[0];
    const profileRequest = listRows.mock.calls.find(
      ([request]) => request.tableId === 'user_profiles',
    )?.[0];
    expect(gameRequest).toEqual({
      databaseId: 'app',
      tableId: 'games',
      queries: [Query.equal('$id', ['game-1', 'missing-game']), Query.limit(2)],
    });
    expect(profileRequest).toEqual({
      databaseId: 'app',
      tableId: 'user_profiles',
      queries: [
        Query.equal('fingerprint', ['fingerprint-1', 'missing-author']),
        Query.limit(2),
      ],
    });
    expect(result).toEqual({
      items: [
        {
          ...ratings[0],
          game: {
            $id: 'game-1',
            name: 'Jogo Um',
            slug: 'jogo-um',
            coverUrl: 'https://example.com/game-1.webp',
          },
          author: {
            $id: 'profile-1',
            gamertag: 'player-one',
            avatarUrl: 'https://example.com/avatar.webp',
          },
        },
        { ...ratings[1], game: null, author: null },
      ],
      total: 5,
      page: 2,
      pageSize: 2,
      totalPages: 3,
    });
  });

  it('bounds invalid pagination values before querying', async () => {
    const listRows = jest.fn().mockResolvedValue({ rows: [], total: 0 });
    const service = createService(listRows);

    const result = await service.getRatingsFeed(-4, 999);

    expect(listRows).toHaveBeenCalledWith({
      databaseId: 'app',
      tableId: 'ratings',
      queries: [
        Query.isNotNull('content'),
        Query.notEqual('content', ''),
        Query.orderDesc('$createdAt'),
        Query.orderDesc('$id'),
        Query.limit(50),
        Query.offset(0),
      ],
    });
    expect(result).toMatchObject({ page: 1, pageSize: 50 });
  });

  it('returns empty metadata without issuing hydration queries', async () => {
    const listRows = jest.fn().mockResolvedValue({ rows: [], total: 0 });
    const service = createService(listRows);

    await expect(service.getRatingsFeed(3, 12)).resolves.toEqual({
      items: [],
      total: 0,
      page: 3,
      pageSize: 12,
      totalPages: 0,
    });
    expect(listRows).toHaveBeenCalledTimes(1);
  });
});

describe('RatingsService spoiler flag', () => {
  const setup = (prior: Record<string, unknown> | null) => {
    const listRows = jest.fn().mockImplementation(({ tableId }) => {
      if (tableId === 'games')
        return Promise.resolve({
          rows: [{ $id: 'game-1', releaseDate: '2020-01-01', ratingCount: 1 }],
          total: 1,
        });
      if (tableId === 'user_profiles')
        return Promise.resolve({
          rows: [{ $id: 'profile-1', fingerprint: 'fp-1', gamertag: 'ana' }],
          total: 1,
        });
      if (tableId === 'ratings')
        return Promise.resolve({
          rows: prior ? [prior] : [],
          total: prior ? 1 : 0,
        });
      throw new Error(tableId);
    });
    const createRow = jest
      .fn()
      .mockImplementation(async ({ rowId, data }) => ({ $id: rowId, ...data }));
    const updateRow = jest
      .fn()
      .mockImplementation(async ({ rowId, data }) => ({ $id: rowId, ...data }));
    const service = new RatingsService(
      {
        tablesDB: {
          listRows,
          createRow,
          updateRow,
          createTransaction: jest.fn().mockResolvedValue({ $id: 'tx-1' }),
          updateTransaction: jest.fn().mockResolvedValue({}),
        },
      } as any,
      {
        applyInput: jest.fn().mockResolvedValue(undefined),
        awardServerReward: jest.fn().mockResolvedValue(undefined),
      } as any,
      {
        enqueue: jest.fn().mockResolvedValue(undefined),
        processOutbox: jest.fn().mockResolvedValue(undefined),
      } as any,
      { del: jest.fn() } as any,
    );
    const ratingWrite = (mock: jest.Mock) =>
      mock.mock.calls.find(([request]) => request.tableId === 'ratings')?.[0]
        ?.data;
    return { service, createRow, updateRow, ratingWrite };
  };

  it('stores the flag on a new review with text', async () => {
    const { service, createRow, ratingWrite } = setup(null);
    await service.upsertRating('user-1', 'game-1', {
      rating: 4,
      title: 'O final',
      content: '<p>Detalhes do final</p>',
      containsSpoilers: true,
    });
    expect(ratingWrite(createRow)).toMatchObject({ containsSpoilers: true });
  });

  it('omits the column on a new review without spoilers, so old schemas keep working', async () => {
    const { service, createRow, ratingWrite } = setup(null);
    await service.upsertRating('user-1', 'game-1', {
      rating: 4,
      content: '<p>Sem spoilers</p>',
    });
    expect(ratingWrite(createRow)).not.toHaveProperty('containsSpoilers');
  });

  it('keeps the existing flag when a client does not send it', async () => {
    const { service, updateRow, ratingWrite } = setup({
      $id: 'rating-1',
      rating: 3,
      containsSpoilers: true,
    });
    await service.upsertRating('user-1', 'game-1', {
      rating: 4.5,
      title: 'Revisão',
      content: '<p>Texto</p>',
    });
    expect(ratingWrite(updateRow)).toMatchObject({ containsSpoilers: true });
  });

  it('clears the flag when the review no longer has a title or text', async () => {
    const { service, updateRow, ratingWrite } = setup({
      $id: 'rating-1',
      rating: 3,
      containsSpoilers: true,
    });
    await service.upsertRating('user-1', 'game-1', { rating: 2 });
    expect(ratingWrite(updateRow)).toMatchObject({ containsSpoilers: false });
  });

  it('lets the author remove the flag explicitly', async () => {
    const { service, updateRow, ratingWrite } = setup({
      $id: 'rating-1',
      rating: 3,
      containsSpoilers: true,
    });
    await service.upsertRating('user-1', 'game-1', {
      rating: 3,
      content: '<p>Texto</p>',
      containsSpoilers: false,
    });
    expect(ratingWrite(updateRow)).toMatchObject({ containsSpoilers: false });
  });
});

describe('RatingsService.getRatingsByProfile', () => {
  const profile = {
    $id: 'profile-1',
    fingerprint: 'fp-1',
    gamertag: 'ana',
    avatarUrl: null,
  };
  const setup = (rows: any[], total = rows.length) => {
    const getRow = jest.fn().mockImplementation(({ rowId }) =>
      rowId === 'profile-1'
        ? Promise.resolve(profile)
        : Promise.reject({ code: 404 }),
    );
    const listRows = jest.fn().mockImplementation(({ tableId }) => {
      if (tableId === 'ratings') return Promise.resolve({ rows, total });
      if (tableId === 'games')
        return Promise.resolve({
          rows: [{ $id: 'g1', name: 'Jogo', slug: 'jogo', coverUrl: null }],
          total: 1,
        });
      throw new Error(tableId);
    });
    const service = new RatingsService(
      { tablesDB: { getRow, listRows } } as any,
      {} as any,
      {} as any,
      { del: jest.fn() } as any,
    );
    return { service, listRows };
  };

  it('lists only the profile reviews with text, newest first by default', async () => {
    const { service, listRows } = setup([
      { $id: 'r1', gameId: 'g1', ownerFingerprint: 'fp-1', rating: 4, content: '<p>a</p>' },
    ]);
    const result = await service.getRatingsByProfile('profile-1', 1, 12);
    expect(listRows).toHaveBeenNthCalledWith(1, {
      databaseId: 'app',
      tableId: 'ratings',
      queries: [
        Query.equal('ownerFingerprint', 'fp-1'),
        Query.or([Query.isNotNull('content'), Query.isNotNull('title')]),
        Query.orderDesc('$createdAt'),
        Query.orderDesc('$id'),
        Query.limit(12),
        Query.offset(0),
      ],
    });
    expect(result.items[0]).toMatchObject({
      $id: 'r1',
      containsSpoilers: false,
      game: { slug: 'jogo' },
      author: { $id: 'profile-1', gamertag: 'ana' },
    });
    expect(result).toMatchObject({ total: 1, page: 1, totalPages: 1, sort: 'recent' });
  });

  it('orders by votes with stable tie-breakers and keeps the spoiler flag', async () => {
    const { service, listRows } = setup(
      [{ $id: 'r2', gameId: 'g1', ownerFingerprint: 'fp-1', rating: 5, title: 'x', containsSpoilers: true }],
      30,
    );
    const result = await service.getRatingsByProfile('profile-1', 2, 10, 'top');
    expect(listRows.mock.calls[0][0].queries).toEqual([
      Query.equal('ownerFingerprint', 'fp-1'),
      Query.or([Query.isNotNull('content'), Query.isNotNull('title')]),
      Query.orderDesc('voteCount'),
      Query.orderDesc('$createdAt'),
      Query.orderDesc('$id'),
      Query.limit(10),
      Query.offset(10),
    ]);
    expect(result.items[0].containsSpoilers).toBe(true);
    expect(result).toMatchObject({ page: 2, totalPages: 3, sort: 'top' });
  });

  it('answers 404 for an unknown profile without listing reviews', async () => {
    const { service, listRows } = setup([]);
    await expect(
      service.getRatingsByProfile('missing', 1, 12),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(listRows).not.toHaveBeenCalled();
  });

  it('validates the sort option of the query', async () => {
    const ok = plainToInstance(ProfileRatingsQueryDto, { sort: 'top', page: '2' });
    await expect(validate(ok)).resolves.toHaveLength(0);
    expect(ok).toMatchObject({ sort: 'top', page: 2, pageSize: 12 });
    expect(plainToInstance(ProfileRatingsQueryDto, {}).sort).toBe('recent');
    const bad = plainToInstance(ProfileRatingsQueryDto, { sort: 'oldest' });
    expect((await validate(bad)).length).toBeGreaterThan(0);
  });
});

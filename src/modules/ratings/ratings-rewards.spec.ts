import { RatingsService } from './ratings.service';

describe('RatingsService Z-Coins da primeira avaliação', () => {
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
    const zCoins = {
      applyInput: jest.fn(),
      awardServerReward: jest.fn().mockResolvedValue({ credited: true }),
    };
    const service = new RatingsService(
      {
        tablesDB: {
          listRows,
          createRow: jest
            .fn()
            .mockImplementation(async ({ rowId, data }) => ({
              $id: rowId,
              ...data,
            })),
          updateRow: jest
            .fn()
            .mockImplementation(async ({ rowId, data }) => ({
              $id: rowId,
              ...data,
            })),
          createTransaction: jest.fn().mockResolvedValue({ $id: 'tx-1' }),
          updateTransaction: jest.fn().mockResolvedValue({}),
        },
      } as any,
      zCoins as any,
      {
        enqueue: jest.fn().mockResolvedValue(undefined),
        processOutbox: jest.fn().mockResolvedValue(undefined),
      } as any,
      { del: jest.fn() } as any,
    );
    return { service, zCoins };
  };

  it('paga a review longa uma vez por jogo, com chave estável', async () => {
    const { service, zCoins } = setup(null);
    await service.upsertRating('user-1', 'game-1', {
      rating: 4,
      content: `<p>${'texto '.repeat(30)}</p>`,
    });

    expect(zCoins.awardServerReward).toHaveBeenCalledWith(
      'user-1',
      'write_review',
      'rating:game-1',
    );
    expect(zCoins.applyInput).not.toHaveBeenCalled();
  });

  it('usa a mesma chave para nota sem texto, impedindo pagar de novo ao refazer', async () => {
    const { service, zCoins } = setup(null);
    await service.upsertRating('user-1', 'game-1', { rating: 3 });

    expect(zCoins.awardServerReward).toHaveBeenCalledWith(
      'user-1',
      'engaged',
      'rating:game-1',
    );
  });

  it('não paga ao editar uma avaliação existente', async () => {
    const { service, zCoins } = setup({ $id: 'rating-1', rating: 2 });
    await service.upsertRating('user-1', 'game-1', { rating: 5 });

    expect(zCoins.awardServerReward).not.toHaveBeenCalled();
  });
});

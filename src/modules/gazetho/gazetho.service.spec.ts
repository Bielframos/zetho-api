import { NotFoundException } from '@nestjs/common';
import { Query } from 'node-appwrite';
import { PostsStatus } from 'src/infra/appwrite/appwrite.enums';
import { GazethoService } from './gazetho.service';

describe('GazethoService public news', () => {
  const tablesDB = { listRows: jest.fn() };
  const service = new GazethoService({ tablesDB } as never);

  beforeEach(() => jest.clearAllMocks());

  it('lists only published news with parsed main images', async () => {
    tablesDB.listRows.mockResolvedValue({
      total: 1,
      rows: [
        {
          $id: 'post-1',
          $createdAt: '2026-01-01',
          $updatedAt: '2026-01-01',
          title: 'Título',
          slug: 'titulo',
          tags: ['rpg'],
          author: { name: 'Zetho' },
          mainImage: JSON.stringify({
            url: 'https://cdn.zetho.com.br/news/post-1.jpg',
          }),
        },
      ],
    });

    const result = await service.listPublishedNews({
      gameId: 'game-1',
      page: 1,
      pageSize: 20,
    });

    expect(result.items[0].mainImage).toEqual({
      url: 'https://cdn.zetho.com.br/news/post-1.jpg',
    });
    expect(tablesDB.listRows).toHaveBeenCalledWith(
      expect.objectContaining({
        queries: expect.arrayContaining([expect.stringContaining('status')]),
      }),
    );
  });

  it('filters published news by an exact tag', async () => {
    tablesDB.listRows.mockResolvedValue({ total: 0, rows: [] });
    await service.listPublishedNews({ tag: ' Nintendo ', page: 1 });
    const queries: string[] = tablesDB.listRows.mock.calls[0][0].queries;
    expect(queries[0]).toBe(
      Query.and([
        Query.equal('status', PostsStatus.PUBLISHED),
        Query.contains('tags', 'Nintendo'),
      ]),
    );
  });

  it('counts popular tags over recent published news and reuses the result', async () => {
    const listRows = jest
      .fn()
      .mockResolvedValueOnce({
        rows: [
          { tags: ['RPG', ' Nintendo '] },
          { tags: ['Nintendo', ''] },
          { tags: null },
        ],
      });
    const fresh = new GazethoService({ tablesDB: { listRows } } as never);

    const first = await fresh.getPublicPopularTags(2);
    expect(first.items).toEqual([
      { tag: 'Nintendo', count: 2 },
      { tag: 'RPG', count: 1 },
    ]);
    expect(listRows).toHaveBeenCalledTimes(1);
    expect(listRows.mock.calls[0][0].queries).toEqual(
      expect.arrayContaining([
        Query.equal('status', PostsStatus.PUBLISHED),
        Query.orderDesc('$createdAt'),
        Query.limit(100),
      ]),
    );

    const again = await fresh.getPublicPopularTags(1);
    expect(again.items).toEqual([{ tag: 'Nintendo', count: 2 }]);
    expect(listRows).toHaveBeenCalledTimes(1);
  });

  it('does not reveal drafts through slug lookup', async () => {
    tablesDB.listRows.mockResolvedValue({ rows: [] });
    await expect(
      service.findPublishedNewsBySlug('draft'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

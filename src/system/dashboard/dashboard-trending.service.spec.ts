import { DashboardTrendingService } from './dashboard-trending.service';
import { DashboardProfilesService } from './dashboard-profiles.service';
import {
  type HiddenProfiles,
  NO_HIDDEN_PROFILES,
} from 'src/modules/safety/user-blocks.service';

type Row = Record<string, any>;
type Tables = Record<string, Row[]>;

const NOW = Date.parse('2026-11-30T12:00:00.000Z');
const hoursAgo = (hours: number) =>
  new Date(NOW - hours * 3_600_000).toISOString();

/** Fake mínimo do TablesDB: aplica só os filtros `equal` por coluna. */
function fakeTablesDB(tables: Tables) {
  return {
    listRows: jest.fn(async ({ tableId, queries = [] }: any) => {
      let rows = [...(tables[tableId] ?? [])];
      for (const raw of queries as string[]) {
        const query = JSON.parse(raw);
        if (query.method !== 'equal') continue;
        if (!['$id', 'fingerprint', 'entryId', 'userId'].includes(query.attribute))
          continue;
        rows = rows.filter((row) => query.values.includes(row[query.attribute]));
      }
      return { rows, total: rows.length };
    }),
  };
}

function memoryCache() {
  const store = new Map<string, unknown>();
  return {
    store,
    get: jest.fn(async (key: string) => store.get(key)),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    del: jest.fn(async (key: string) => {
      store.delete(key);
    }),
  };
}

const hiddenOf = (fingerprints: string[], profileIds: string[] = []): HiddenProfiles => ({
  profileIds: new Set(profileIds),
  fingerprints: new Set(fingerprints),
  isEmpty: fingerprints.length === 0 && profileIds.length === 0,
  hidesProfile: (id) => !!id && profileIds.includes(id),
  hidesFingerprint: (fp) => !!fp && fingerprints.includes(fp),
});

const profile = (n: string) => ({
  $id: `profile-${n}`,
  userId: `user-${n}`,
  fingerprint: `fp-${n}`,
  gamertag: `jogador${n}`,
  avatarUrl: null,
});

function baseTables(): Tables {
  return {
    user_profiles: ['a', 'b', 'c', 'd'].map(profile),
    games: [
      { $id: 'g1', name: 'Hades', slug: 'hades', coverUrl: 'https://img/h.jpg' },
      { $id: 'g2', name: 'Celeste', slug: 'celeste', coverUrl: null },
    ],
    ratings: [
      {
        $id: 'r-hot',
        $createdAt: hoursAgo(5),
        ownerFingerprint: 'fp-a',
        gameId: 'g1',
        rating: 4.5,
        title: 'Obra-prima',
        content: '<p>Final incrível</p>',
        voteCount: 12,
        containsSpoilers: true,
      },
      {
        $id: 'r-new',
        $createdAt: hoursAgo(1),
        ownerFingerprint: 'fp-b',
        gameId: 'g2',
        rating: 3,
        title: 'Bom',
        content: null,
        voteCount: 0,
      },
      {
        $id: 'r-empty',
        $createdAt: hoursAgo(1),
        ownerFingerprint: 'fp-c',
        gameId: 'g2',
        rating: 2,
        title: '',
        content: '<p> </p>',
        voteCount: 30,
      },
    ],
    lists: [
      {
        $id: 'l-pub',
        $createdAt: hoursAgo(10),
        ownerFingerprint: 'fp-c',
        title: 'Roguelites',
        slug: 'roguelites',
        isPublic: true,
        status: 'published',
        itemCount: 4,
        likeCount: 6,
        saveCount: 2,
        latestAdditions: [],
      },
      {
        $id: 'l-private',
        $createdAt: hoursAgo(2),
        ownerFingerprint: 'fp-c',
        title: 'Privada',
        slug: 'privada',
        isPublic: false,
        itemCount: 3,
        likeCount: 50,
      },
      {
        $id: 'l-system',
        $createdAt: hoursAgo(2),
        ownerFingerprint: 'system:zetho',
        ownerType: 'system',
        title: 'Oficial',
        slug: 'oficial',
        isPublic: true,
        status: 'published',
        itemCount: 10,
        likeCount: 99,
      },
    ],
    z_entries: [
      {
        $id: 'e-liked',
        $createdAt: hoursAgo(3),
        ownerFingerprint: 'fp-d',
        gameId: 'g1',
        status: 'completed',
        likeCount: 3,
        commentCount: 1,
      },
      {
        $id: 'e-quiet',
        $createdAt: hoursAgo(1),
        ownerFingerprint: 'fp-d',
        gameId: 'g2',
        status: 'playing',
        likeCount: 0,
        commentCount: 0,
      },
      {
        $id: 'e-wishlist',
        $createdAt: hoursAgo(1),
        ownerFingerprint: 'fp-b',
        gameId: 'g2',
        status: 'wishlist',
        likeCount: 8,
      },
    ],
    z_entry_likes: [{ entryId: 'e-liked', userId: 'viewer' }],
  };
}

function makeService(tables: Tables, hidden: HiddenProfiles = NO_HIDDEN_PROFILES) {
  const tablesDB = fakeTablesDB(tables);
  const appwrite = { tablesDB } as any;
  const cache = memoryCache();
  const blocks = { hiddenForUser: jest.fn().mockResolvedValue(hidden) };
  const service = new DashboardTrendingService(
    appwrite,
    new DashboardProfilesService(appwrite),
    blocks as any,
    cache as any,
  );
  return { service, tablesDB, cache, blocks };
}

describe('DashboardTrendingService', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
  });
  afterEach(() => jest.useRealTimers());

  it('mostra atividade pública da comunidade a quem não segue ninguém, sem depender de conexões', async () => {
    const { service, tablesDB } = makeService(baseTables());

    const page = await service.getTrendingFeed('viewer', 1, 12);

    expect(page.items.map((item: any) => `${item.type}:${item.$id}`)).toEqual([
      'rating:r-hot',
      'status:e-liked',
      'list:l-pub',
      'rating:r-new',
    ]);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
    const tablesRead = tablesDB.listRows.mock.calls.map(([args]: any) => args.tableId);
    expect(tablesRead).not.toContain('connections');
    expect(tablesRead).not.toContain('feed_events');
  });

  it('entrega o formato do feed, com marcação de spoiler e curtida de quem lê', async () => {
    const { service } = makeService(baseTables());
    const { items } = await service.getTrendingFeed('viewer', 1, 12);
    const review: any = items.find((item: any) => item.$id === 'r-hot');
    const status: any = items.find((item: any) => item.$id === 'e-liked');
    const list: any = items.find((item: any) => item.$id === 'l-pub');

    expect(review).toMatchObject({
      type: 'rating',
      containsSpoilers: true,
      voteCount: 12,
      game: { $id: 'g1', slug: 'hades' },
      userProfile: { $id: 'profile-a', gamertag: 'jogadora', avatarUrl: null },
    });
    expect(review.ownerFingerprint).toBeUndefined();
    expect(status).toMatchObject({ type: 'status', status: 'completed', likedByMe: true, likeCount: 3 });
    expect(list).toMatchObject({ type: 'list', slug: 'roguelites', itemCount: 4, userProfile: { gamertag: 'jogadorc' } });
  });

  it('visitante recebe o mesmo conteúdo sem estado pessoal', async () => {
    const { service, tablesDB, blocks } = makeService(baseTables());
    const { items } = await service.getTrendingFeed(undefined, 1, 12);

    expect(blocks.hiddenForUser).toHaveBeenCalledWith(undefined);
    expect(items.find((item: any) => item.$id === 'e-liked')).toMatchObject({ likedByMe: false });
    expect(
      tablesDB.listRows.mock.calls.some(([args]: any) => args.tableId === 'z_entry_likes'),
    ).toBe(false);
  });

  it('não mostra conteúdo de perfis bloqueados (nos dois sentidos) e pagina só o que é visível', async () => {
    const { service } = makeService(baseTables(), hiddenOf(['fp-a', 'fp-d'], ['profile-a', 'profile-d']));

    const first = await service.getTrendingFeed('viewer', 1, 1);
    const second = await service.getTrendingFeed('viewer', 1, 1, first.nextCursor!);

    expect(first.items.map((item: any) => item.$id)).toEqual(['l-pub']);
    expect(second.items.map((item: any) => item.$id)).toEqual(['r-new']);
    expect(second.hasMore).toBe(false);
  });

  it('pagina pelo cursor sem repetir itens mesmo se o ranking mudar no meio', async () => {
    const tables = baseTables();
    const { service } = makeService(tables);

    const first = await service.getTrendingFeed('viewer', 1, 2);
    expect(first.items.map((item: any) => item.$id)).toEqual(['r-hot', 'e-liked']);
    expect(first.nextCursor).toMatch(/^[a-f0-9]{12}\.2$/);

    // Uma review nova e muito votada chega entre uma página e outra.
    tables.ratings.push({
      $id: 'r-late',
      $createdAt: hoursAgo(0),
      ownerFingerprint: 'fp-b',
      gameId: 'g1',
      rating: 5,
      title: 'Chegou agora',
      voteCount: 500,
    });
    const second = await service.getTrendingFeed('viewer', 1, 2, first.nextCursor!);

    expect(second.items.map((item: any) => item.$id)).toEqual(['l-pub', 'r-new']);
    expect(second.hasMore).toBe(false);
  });

  it('relê o conteúdo da página: item apagado ou despublicado depois do retrato some', async () => {
    const tables = baseTables();
    const { service } = makeService(tables);
    await service.getTrendingFeed('viewer', 1, 12);

    tables.ratings = tables.ratings.filter((row) => row.$id !== 'r-hot');
    tables.lists[0].isPublic = false;
    const again = await service.getTrendingFeed('viewer', 1, 12);

    expect(again.items.map((item: any) => item.$id)).toEqual(['e-liked', 'r-new']);
  });

  it('reaproveita o retrato atual em pedidos seguidos e monta outro quando o cursor expirou', async () => {
    const { service, tablesDB, cache } = makeService(baseTables());
    await service.getTrendingFeed('viewer', 1, 2);
    const ratingQueries = () =>
      tablesDB.listRows.mock.calls.filter(
        ([args]: any) =>
          args.tableId === 'ratings' &&
          args.queries.some((q: string) => q.includes('"limit"') && !q.includes('"$id"')) &&
          !args.queries.some((q: string) => q.includes('"equal","attribute":"$id"')),
      ).length;
    const afterFirst = ratingQueries();
    await service.getTrendingFeed('viewer', 1, 2);
    expect(ratingQueries()).toBe(afterFirst);

    cache.store.clear();
    const page = await service.getTrendingFeed('viewer', 1, 2, 'abcdefabcdef.2');
    expect(ratingQueries()).toBeGreaterThan(afterFirst);
    expect(page.items.map((item: any) => item.$id)).toEqual(['l-pub', 'r-new']);
  });

  it('limita a presença de um mesmo autor no ranking', async () => {
    const tables = baseTables();
    for (let i = 0; i < 6; i++)
      tables.ratings.push({
        $id: `r-flood-${i}`,
        $createdAt: hoursAgo(1),
        ownerFingerprint: 'fp-c',
        gameId: 'g1',
        rating: 4,
        title: `Review ${i}`,
        voteCount: 40,
      });
    const { service } = makeService(tables);
    const ranked = await service.rankCandidates(new Date(NOW));

    expect(ranked.filter((item) => item.fingerprint === 'fp-c').length).toBe(
      DashboardTrendingService.MAX_PER_AUTHOR,
    );
  });

  it('ignora cursor malformado e respeita o tamanho máximo de página', async () => {
    const { service } = makeService(baseTables());
    const page = await service.getTrendingFeed('viewer', 1, 500, 'nao-e-cursor');
    expect(page.items.length).toBe(4);
  });
});

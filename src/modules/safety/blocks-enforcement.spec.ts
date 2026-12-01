import { ForbiddenException } from '@nestjs/common';
import {
  immediateTransactions,
  memoryCache,
  SafetyTablesDB,
} from '../../../test/support/safety-tables-db';
import { SocialService } from '../social/social.service';
import { ForumController } from '../social/forum.controller';
import { RatingsController } from '../ratings/ratings.controller';
import { DashboardEntrySocialService } from 'src/system/dashboard/dashboard-entry-social.service';
import { DashboardProfilesService } from 'src/system/dashboard/dashboard-profiles.service';
import { DashboardService } from 'src/system/dashboard/dashboard.service';
import { UserBlocksService } from './user-blocks.service';

/**
 * Ana bloqueou Bia. Os testes conferem que o bloqueio vale no servidor nos
 * dois sentidos para escrever e que as leituras pela API escondem o outro lado.
 */
describe('Bloqueio aplicado nas superfícies da API', () => {
  const ana = { $id: 'p-ana', userId: 'u-ana', gamertag: 'ana', fingerprint: 'f-ana' };
  const bia = { $id: 'p-bia', userId: 'u-bia', gamertag: 'bia', fingerprint: 'f-bia' };
  const caio = { $id: 'p-caio', userId: 'u-caio', gamertag: 'caio', fingerprint: 'f-caio' };

  const setup = () => {
    const db = new SafetyTablesDB()
      .seed('user_profiles', [ana, bia, caio])
      .seed('user_blocks', [
        {
          $id: UserBlocksService.rowId(ana.$id, bia.$id),
          blockerProfileId: ana.$id,
          blockedProfileId: bia.$id,
        },
      ])
      .seed('connections', [])
      .seed('games', [{ $id: 'g1', slug: 'hades', name: 'Hades' }])
      .seed('game_comments', [
        { $id: 'post-ana', gameId: 'g1', userProfile: ana.$id, content: '<p>post</p>', depth: 0 },
      ])
      .seed('z_entries', [
        { $id: 'entry-ana', ownerFingerprint: 'f-ana', gameId: 'g1', status: 'completed', commentCount: 0 },
      ])
      .seed('z_entry_comments', [
        { $id: 'ec-bia', entryId: 'entry-ana', profileId: bia.$id, content: 'oi', parentId: null, depth: 0 },
        { $id: 'ec-caio', entryId: 'entry-ana', profileId: caio.$id, content: 'boa', parentId: null, depth: 0 },
      ]);
    const appwrite = { tablesDB: db } as any;
    const outbox = {
      enqueue: jest.fn().mockResolvedValue(undefined),
      enqueueImmediate: jest.fn().mockResolvedValue(undefined),
      processOutbox: jest.fn().mockResolvedValue(undefined),
    };
    const blocks = new UserBlocksService(
      appwrite,
      immediateTransactions() as any,
      outbox as any,
      memoryCache() as any,
    );
    return { db, appwrite, outbox, blocks };
  };

  describe('escritas', () => {
    const social = (ctx: ReturnType<typeof setup>) =>
      new SocialService(
        ctx.appwrite,
        immediateTransactions() as any,
        ctx.outbox as any,
        { invalidate: jest.fn() } as any,
        ctx.blocks,
      );

    it('bloqueado não consegue voltar a seguir, e quem bloqueou também não', async () => {
      const ctx = setup();
      await expect(social(ctx).follow(bia.userId, ana.$id)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(social(ctx).follow(ana.userId, bia.$id)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(ctx.db.rows('connections')).toEqual([]);
    });

    it('bloqueado não responde a publicação de quem bloqueou', async () => {
      const ctx = setup();
      await expect(
        social(ctx).createComment(bia.userId, {
          gameId: 'g1',
          parentId: 'post-ana',
          content: '<p>resposta</p>',
        }),
      ).rejects.toThrow('Não é possível responder a esta publicação.');
      expect(ctx.db.rows('game_comments')).toHaveLength(1);
    });

    it('bloqueado não comenta no registro de quem bloqueou', async () => {
      const ctx = setup();
      const profiles = new DashboardProfilesService(ctx.appwrite);
      const entrySocial = new DashboardEntrySocialService(
        ctx.appwrite,
        ctx.outbox as any,
        profiles,
        ctx.blocks,
      );
      await expect(
        entrySocial.createEntryComment(bia.userId, 'entry-ana', 'oi de novo'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(ctx.db.rows('z_entry_comments')).toHaveLength(2);
    });

    it('desbloquear devolve a possibilidade de seguir', async () => {
      const ctx = setup();
      await ctx.blocks.unblock(ana.userId, bia.$id);
      await expect(social(ctx).follow(bia.userId, ana.$id)).resolves.toEqual(
        expect.objectContaining({ requesterProfileId: bia.$id }),
      );
    });
  });

  describe('leituras', () => {
    it('comentários de registro escondem o perfil bloqueado de quem bloqueou', async () => {
      const ctx = setup();
      const entrySocial = new DashboardEntrySocialService(
        ctx.appwrite,
        ctx.outbox as any,
        new DashboardProfilesService(ctx.appwrite),
        ctx.blocks,
      );
      const forAna = await entrySocial.getEntryComments('entry-ana', 1, 20, undefined, ana.userId);
      expect(forAna.items.map((c: any) => c.$id)).toEqual(['ec-caio']);
      const forCaio = await entrySocial.getEntryComments('entry-ana', 1, 20, undefined, caio.userId);
      expect(forCaio.items).toHaveLength(2);
    });

    it('fórum esconde publicações e respostas nos dois sentidos', async () => {
      const ctx = setup();
      const page = {
        items: [
          { $id: 'a', author: { $id: ana.$id } },
          { $id: 'b', author: { $id: bia.$id } },
          { $id: 'c', author: { $id: caio.$id } },
        ],
        total: 3,
      };
      const forum = {
        listPosts: jest.fn().mockResolvedValue(page),
        getReplies: jest.fn().mockResolvedValue(page),
      };
      const controller = new ForumController(forum as any, ctx.blocks);
      const forAna = await controller.listPosts({ user: { $id: ana.userId } }, {} as any);
      expect(forAna.items.map((i: any) => i.$id)).toEqual(['a', 'c']);
      const forBia = await controller.getReplies({ user: { $id: bia.userId } }, 'x', {} as any);
      expect(forBia.items.map((i: any) => i.$id)).toEqual(['b', 'c']);
      const visitor = await controller.listPosts({ user: null }, {} as any);
      expect(visitor.items).toHaveLength(3);
    });

    it('reviews de perfil bloqueado não saem para quem está logado', async () => {
      const ctx = setup();
      const ratings = {
        getRatingsByGame: jest.fn().mockResolvedValue({
          items: [
            { $id: 'r-bia', ownerFingerprint: 'f-bia' },
            { $id: 'r-caio', ownerFingerprint: 'f-caio' },
          ],
          total: 2,
        }),
      };
      const controller = new RatingsController(ratings as any, ctx.blocks);
      const forAna = await controller.getRatings({ user: { $id: ana.userId } }, 'g1');
      expect(forAna.items.map((r: any) => r.$id)).toEqual(['r-caio']);
      const visitor = await controller.getRatings({ user: null }, 'g1');
      expect(visitor.items).toHaveLength(2);
    });

    it('feed tira a citação do comentário de perfil bloqueado', async () => {
      const ctx = setup();
      const timeline = {
        page: jest.fn().mockResolvedValue({
          items: [
            {
              $id: 'reply-caio',
              type: 'comment',
              userProfile: { $id: caio.$id },
              parentComment: { $id: 'c-bia', userProfile: { $id: bia.$id } },
            },
            { $id: 'leftover', type: 'rating', userProfile: { $id: bia.$id } },
          ],
          hasMore: false,
          nextCursor: null,
        }),
      };
      const profiles = new DashboardProfilesService(ctx.appwrite);
      const service = new DashboardService(
        ctx.appwrite,
        timeline as any,
        ctx.outbox as any,
        {} as any,
        {} as any,
        profiles,
        ctx.blocks,
      );
      const feed: any = await service.getPersonalFeed(ana.userId);
      expect(feed.items).toEqual([
        expect.objectContaining({ $id: 'reply-caio', parentComment: null }),
      ]);
    });
  });
});

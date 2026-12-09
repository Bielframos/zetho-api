import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import crypto from 'node:crypto';
import { Models, Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { TransactionService } from 'src/infra/appwrite/transaction.service';
import { OutboxService } from 'src/infra/events/outbox.service';
import type { UserBlocks } from 'src/infra/appwrite/appwrite';
import { SAFETY_DB_ID, USER_BLOCKS_TABLE } from './safety.constants';

/**
 * Perfis que um leitor não deve ver, nos dois sentidos: quem ele bloqueou e
 * quem o bloqueou. Use para filtrar leituras; para autorizar escritas use
 * `UserBlocksService.isBlockedBetween`, que não passa pelo cache.
 */
export type HiddenProfiles = {
  readonly profileIds: ReadonlySet<string>;
  readonly fingerprints: ReadonlySet<string>;
  readonly isEmpty: boolean;
  hidesProfile(profileId?: string | null): boolean;
  hidesFingerprint(fingerprint?: string | null): boolean;
};

export type BlockedProfileSummary = {
  profileId: string;
  gamertag: string;
  avatarUrl: string | null;
  blockedAt: string;
};

type CachedHidden = { profileIds: string[]; fingerprints: string[] };
type ProfileRow = Models.Row & {
  userId?: string;
  gamertag?: string;
  avatarUrl?: string | null;
  fingerprint?: string;
};
type ConnectionRow = Models.Row & {
  requesterProfileId: string;
  targetProfileId: string;
};

const toHidden = (value: CachedHidden): HiddenProfiles => {
  const profileIds = new Set(value.profileIds);
  const fingerprints = new Set(value.fingerprints);
  return {
    profileIds,
    fingerprints,
    isEmpty: profileIds.size === 0 && fingerprints.size === 0,
    hidesProfile: (profileId) => !!profileId && profileIds.has(profileId),
    hidesFingerprint: (fingerprint) =>
      !!fingerprint && fingerprints.has(fingerprint),
  };
};

export const NO_HIDDEN_PROFILES: HiddenProfiles = toHidden({
  profileIds: [],
  fingerprints: [],
});

@Injectable()
export class UserBlocksService {
  private static readonly HIDDEN_TTL_MS = 60_000;
  private static readonly PROFILE_TTL_MS = 10 * 60_000;
  private static readonly PAGE = 100;
  private static readonly MAX_PAGES = 10;

  constructor(
    private readonly appwrite: Appwrite,
    private readonly transactions: TransactionService,
    private readonly outbox: OutboxService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  private get db() {
    return this.appwrite.tablesDB;
  }

  /** Um registro por par ordenado: a chave determinística impede duplicatas. */
  static rowId(blockerProfileId: string, blockedProfileId: string) {
    return crypto
      .createHash('sha256')
      .update(`block:${blockerProfileId}:${blockedProfileId}`)
      .digest('hex')
      .slice(0, 32);
  }

  async list(userId: string): Promise<{ items: BlockedProfileSummary[] }> {
    const me = await this.profileByUserId(userId);
    const rows = await this.listAll([Query.equal('blockerProfileId', me.$id)]);
    const profiles = await this.profilesByIds(
      rows.map((row) => row.blockedProfileId),
    );
    const byId = new Map(profiles.map((profile) => [profile.$id, profile]));
    const items = rows
      .map((row) => {
        const profile = byId.get(row.blockedProfileId);
        if (!profile?.gamertag) return null;
        return {
          profileId: profile.$id,
          gamertag: profile.gamertag,
          avatarUrl: profile.avatarUrl ?? null,
          blockedAt: row.$createdAt,
        };
      })
      .filter((item): item is BlockedProfileSummary => item !== null)
      .sort((a, b) => b.blockedAt.localeCompare(a.blockedAt));
    return { items };
  }

  /**
   * Bloqueia sem avisar o bloqueado. Desfaz o seguir nos dois sentidos na
   * mesma transação; a repetição devolve o mesmo resultado.
   */
  async block(userId: string, targetProfileId: string) {
    const me = await this.profileByUserId(userId);
    if (me.$id === targetProfileId)
      throw new BadRequestException('Não é possível bloquear o próprio perfil');
    await this.requireProfile(targetProfileId);
    const rowId = UserBlocksService.rowId(me.$id, targetProfileId);
    if (!(await this.optionalBlock(rowId))) {
      const connections = await this.connectionsBetween(
        me.$id,
        targetProfileId,
      );
      try {
        await this.transactions.runInTransaction(async ({ txId }) => {
          await this.db.createRow({
            databaseId: SAFETY_DB_ID,
            tableId: USER_BLOCKS_TABLE,
            rowId,
            transactionId: txId,
            data: {
              blockerProfileId: me.$id,
              blockedProfileId: targetProfileId,
            },
          });
          for (const connection of connections) {
            await this.db.deleteRow({
              databaseId: SAFETY_DB_ID,
              tableId: 'connections',
              rowId: connection.$id,
              transactionId: txId,
            });
            await this.outbox.enqueue(txId, {
              type: 'SOCIAL_CONNECTION',
              payload: { connection, action: 'delete' },
            });
          }
        });
      } catch (error) {
        if ((error as { code?: number }).code !== 409) throw error;
      }
      // Um seguir concorrente pode ter passado entre a leitura e o commit.
      await this.removeStragglerConnections(me.$id, targetProfileId);
      void this.outbox.processOutbox().catch(() => undefined);
    }
    await this.forget(me.$id, targetProfileId);
    return { profileId: targetProfileId, blocked: true as const };
  }

  /** Remove só o bloqueio; quem deixou de seguir continua sem seguir. */
  async unblock(userId: string, targetProfileId: string) {
    const me = await this.profileByUserId(userId);
    try {
      await this.db.deleteRow({
        databaseId: SAFETY_DB_ID,
        tableId: USER_BLOCKS_TABLE,
        rowId: UserBlocksService.rowId(me.$id, targetProfileId),
      });
    } catch (error) {
      if ((error as { code?: number }).code !== 404) throw error;
    }
    await this.forget(me.$id, targetProfileId);
    return { profileId: targetProfileId, blocked: false as const };
  }

  /** Consulta direta, sem cache: use antes de permitir uma interação. */
  async isBlockedBetween(
    profileA?: string | null,
    profileB?: string | null,
  ): Promise<boolean> {
    if (!profileA || !profileB || profileA === profileB) return false;
    const [forward, backward] = await Promise.all([
      this.optionalBlock(UserBlocksService.rowId(profileA, profileB)),
      this.optionalBlock(UserBlocksService.rowId(profileB, profileA)),
    ]);
    return Boolean(forward || backward);
  }

  /** A mensagem é genérica de propósito: não revela quem bloqueou quem. */
  async assertCanInteract(
    actorProfileId: string | null | undefined,
    targetProfileId: string | null | undefined,
    message = 'Não é possível interagir com este perfil.',
  ) {
    if (await this.isBlockedBetween(actorProfileId, targetProfileId))
      throw new ForbiddenException(message);
  }

  /** Perfis ocultos para a sessão atual; visitantes não têm filtro. */
  async hiddenForUser(userId?: string | null): Promise<HiddenProfiles> {
    if (!userId) return NO_HIDDEN_PROFILES;
    const profileId = await this.profileIdForUser(userId);
    return profileId ? this.hiddenForProfile(profileId) : NO_HIDDEN_PROFILES;
  }

  async hiddenForProfile(profileId: string): Promise<HiddenProfiles> {
    const key = this.hiddenKey(profileId);
    const cached = await this.cache
      .get<CachedHidden>(key)
      .catch(() => undefined);
    if (cached) return toHidden(cached);
    const [outgoing, incoming] = await Promise.all([
      this.listAll([Query.equal('blockerProfileId', profileId)]),
      this.listAll([Query.equal('blockedProfileId', profileId)]),
    ]);
    const profileIds = [
      ...new Set([
        ...outgoing.map((row) => row.blockedProfileId),
        ...incoming.map((row) => row.blockerProfileId),
      ]),
    ].filter(Boolean);
    const profiles = await this.profilesByIds(profileIds);
    const value: CachedHidden = {
      profileIds,
      fingerprints: profiles
        .map((profile) => profile.fingerprint)
        .filter((fingerprint): fingerprint is string => !!fingerprint),
    };
    await this.cache
      .set(key, value, UserBlocksService.HIDDEN_TTL_MS)
      .catch(() => undefined);
    return toHidden(value);
  }

  private hiddenKey(profileId: string) {
    return `safety:hidden:${profileId}`;
  }

  private async forget(...profileIds: string[]) {
    await Promise.all(
      profileIds.map((id) =>
        this.cache.del(this.hiddenKey(id)).catch(() => undefined),
      ),
    );
  }

  private async profileIdForUser(userId: string) {
    const key = `safety:profile:${userId}`;
    const cached = await this.cache.get<string>(key).catch(() => undefined);
    if (cached) return cached;
    const result = await this.db.listRows<ProfileRow>({
      databaseId: SAFETY_DB_ID,
      tableId: 'user_profiles',
      queries: [
        Query.equal('userId', userId),
        Query.select(['$id']),
        Query.limit(1),
      ],
    });
    const profileId = result.rows[0]?.$id ?? null;
    if (profileId)
      await this.cache
        .set(key, profileId, UserBlocksService.PROFILE_TTL_MS)
        .catch(() => undefined);
    return profileId;
  }

  private async profileByUserId(userId: string): Promise<ProfileRow> {
    const result = await this.db.listRows<ProfileRow>({
      databaseId: SAFETY_DB_ID,
      tableId: 'user_profiles',
      queries: [Query.equal('userId', userId), Query.limit(1)],
    });
    const profile = result.rows[0];
    if (!profile) throw new NotFoundException('Perfil não encontrado');
    return profile;
  }

  private async requireProfile(profileId: string) {
    try {
      return await this.db.getRow<ProfileRow>({
        databaseId: SAFETY_DB_ID,
        tableId: 'user_profiles',
        rowId: profileId,
      });
    } catch {
      throw new NotFoundException('Perfil não encontrado');
    }
  }

  private async optionalBlock(rowId: string) {
    try {
      return await this.db.getRow<UserBlocks>({
        databaseId: SAFETY_DB_ID,
        tableId: USER_BLOCKS_TABLE,
        rowId,
      });
    } catch (error) {
      if ((error as { code?: number }).code === 404) return null;
      throw error;
    }
  }

  private async listAll(filters: string[]): Promise<UserBlocks[]> {
    const rows: UserBlocks[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < UserBlocksService.MAX_PAGES; page += 1) {
      const result = await this.db.listRows<UserBlocks>({
        databaseId: SAFETY_DB_ID,
        tableId: USER_BLOCKS_TABLE,
        queries: [
          ...filters,
          Query.orderAsc('$id'),
          Query.limit(UserBlocksService.PAGE),
          ...(cursor ? [Query.cursorAfter(cursor)] : []),
        ],
      });
      rows.push(...result.rows);
      if (result.rows.length < UserBlocksService.PAGE) break;
      cursor = result.rows.at(-1)?.$id;
    }
    return rows;
  }

  private async profilesByIds(ids: string[]): Promise<ProfileRow[]> {
    const unique = [...new Set(ids.filter(Boolean))];
    const profiles: ProfileRow[] = [];
    for (let offset = 0; offset < unique.length; offset += 100) {
      const chunk = unique.slice(offset, offset + 100);
      const result = await this.db.listRows<ProfileRow>({
        databaseId: SAFETY_DB_ID,
        tableId: 'user_profiles',
        queries: [
          Query.equal('$id', chunk),
          Query.select(['$id', 'gamertag', 'avatarUrl', 'fingerprint']),
          Query.limit(chunk.length),
        ],
      });
      profiles.push(...result.rows);
    }
    return profiles;
  }

  private async connectionsBetween(a: string, b: string) {
    const [forward, backward] = await Promise.all(
      [
        [a, b],
        [b, a],
      ].map(([requester, target]) =>
        this.db.listRows<ConnectionRow>({
          databaseId: SAFETY_DB_ID,
          tableId: 'connections',
          queries: [
            Query.equal('requesterProfileId', requester),
            Query.equal('targetProfileId', target),
            Query.limit(5),
          ],
        }),
      ),
    );
    return [...forward.rows, ...backward.rows];
  }

  private async removeStragglerConnections(a: string, b: string) {
    const stragglers = await this.connectionsBetween(a, b).catch(() => []);
    for (const connection of stragglers) {
      await this.db
        .deleteRow({
          databaseId: SAFETY_DB_ID,
          tableId: 'connections',
          rowId: connection.$id,
        })
        .catch(() => undefined);
      await this.outbox
        .enqueueImmediate({
          type: 'SOCIAL_CONNECTION',
          payload: { connection, action: 'delete' },
        })
        .catch(() => undefined);
    }
  }
}

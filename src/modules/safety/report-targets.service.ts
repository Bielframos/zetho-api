import { Injectable } from '@nestjs/common';
import { Models, Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { extractPlainTextFromHtml } from 'src/common/utils/sanitize-rich-text';
import {
  isPublishedList,
  isSystemList,
  type ListState,
} from '../lists/list-policy';
import {
  REPORT_EXCERPT_MAX_LENGTH,
  SAFETY_DB_ID,
  type ReportTargetType,
} from './safety.constants';

type AnyRow = Models.Row & Record<string, any>;

export type ReportTargetOwner = {
  $id: string;
  userId: string | null;
  gamertag: string;
  avatarUrl: string | null;
};

/** Contexto mínimo de um conteúdo denunciável, lido na hora. */
export type ReportTarget = {
  type: ReportTargetType;
  id: string;
  owner: ReportTargetOwner | null;
  title: string | null;
  excerpt: string;
  /** Caminho no frontend para ver o conteúdo no contexto original. */
  url: string | null;
  /** Visível ao público agora (listas privadas deixam de ser). */
  publiclyVisible: boolean;
  /** Registro de diário que contém o comentário, para a rotina de exclusão. */
  entryId?: string;
};

const relationId = (value: unknown): string | null => {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && '$id' in value)
    return String((value as { $id: unknown }).$id);
  return null;
};

export const toExcerpt = (value?: string | null, html = false) => {
  const text = (html ? extractPlainTextFromHtml(value ?? '') : (value ?? ''))
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > REPORT_EXCERPT_MAX_LENGTH
    ? `${text.slice(0, REPORT_EXCERPT_MAX_LENGTH - 1).trimEnd()}…`
    : text;
};

@Injectable()
export class ReportTargetsService {
  constructor(private readonly appwrite: Appwrite) {}

  private get db() {
    return this.appwrite.tablesDB;
  }

  /** `null` quando o conteúdo não existe mais. */
  async resolve(
    type: ReportTargetType,
    id: string,
  ): Promise<ReportTarget | null> {
    if (!/^[a-zA-Z0-9_-]{1,36}$/.test(id)) return null;
    switch (type) {
      case 'review':
        return this.review(id);
      case 'comment':
        return this.comment(id);
      case 'entry_comment':
        return this.entryComment(id);
      case 'list':
        return this.list(id);
      case 'profile':
        return this.profile(id);
      default:
        return null;
    }
  }

  private async review(id: string): Promise<ReportTarget | null> {
    const row = await this.optional('ratings', id);
    if (!row) return null;
    const [owner, game] = await Promise.all([
      this.ownerByFingerprint(row.ownerFingerprint),
      row.gameId ? this.optional('games', row.gameId) : null,
    ]);
    return {
      type: 'review',
      id,
      owner,
      title: row.title ?? null,
      excerpt: toExcerpt(row.content, true) || toExcerpt(row.title),
      url: game?.slug ? `/jogo/${game.slug}` : null,
      publiclyVisible: true,
    };
  }

  private async comment(id: string): Promise<ReportTarget | null> {
    const row = await this.optional('game_comments', id);
    if (!row) return null;
    const [owner, root] = await Promise.all([
      this.ownerById(relationId(row.userProfile)),
      this.rootComment(row),
    ]);
    let url: string | null = null;
    const focus = root.$id === row.$id ? '' : `?commentId=${row.$id}`;
    if (root.slug) url = `/forum/${encodeURIComponent(root.slug)}${focus}`;
    else if (row.gameId) {
      const game = await this.optional('games', row.gameId);
      if (game?.slug) url = `/jogo/${game.slug}?commentId=${row.$id}`;
    }
    return {
      type: 'comment',
      id,
      owner,
      title: row.title ?? null,
      excerpt: toExcerpt(row.content, true),
      url,
      publiclyVisible: true,
    };
  }

  private async entryComment(id: string): Promise<ReportTarget | null> {
    const row = await this.optional('z_entry_comments', id);
    if (!row) return null;
    const owner = await this.ownerById(row.profileId);
    return {
      type: 'entry_comment',
      id,
      owner,
      title: null,
      excerpt: toExcerpt(row.content),
      url: owner ? `/player/${encodeURIComponent(owner.gamertag)}` : null,
      publiclyVisible: true,
      entryId: row.entryId,
    };
  }

  private async list(id: string): Promise<ReportTarget | null> {
    const row = await this.optional('lists', id);
    if (!row || isSystemList(row as ListState)) return null;
    const owner = await this.ownerByFingerprint(row.ownerFingerprint);
    return {
      type: 'list',
      id,
      owner,
      title: row.title ?? null,
      excerpt: toExcerpt(row.description) || toExcerpt(row.title),
      url:
        owner && row.slug
          ? `/player/${encodeURIComponent(owner.gamertag)}/listas/${row.slug}`
          : null,
      publiclyVisible: isPublishedList(row as ListState),
    };
  }

  private async profile(id: string): Promise<ReportTarget | null> {
    const row = await this.optional('user_profiles', id);
    if (!row?.gamertag) return null;
    const owner = this.toOwner(row);
    return {
      type: 'profile',
      id,
      owner,
      title: row.gamertag,
      excerpt: toExcerpt(row.bio),
      url: `/player/${encodeURIComponent(row.gamertag)}`,
      publiclyVisible: row.status !== 'pending_deletion',
    };
  }

  private async rootComment(row: AnyRow) {
    let current = row;
    const visited = new Set([row.$id]);
    for (let hop = 0; hop < 5; hop += 1) {
      const parentId = relationId(current.parentId);
      if (!parentId || visited.has(parentId)) break;
      visited.add(parentId);
      const parent = await this.optional('game_comments', parentId);
      if (!parent) break;
      current = parent;
    }
    return current;
  }

  private async ownerById(profileId: string | null | undefined) {
    if (!profileId) return null;
    const row = await this.optional('user_profiles', profileId);
    return row ? this.toOwner(row) : null;
  }

  private async ownerByFingerprint(fingerprint: string | null | undefined) {
    if (!fingerprint) return null;
    const result = await this.db.listRows<AnyRow>({
      databaseId: SAFETY_DB_ID,
      tableId: 'user_profiles',
      queries: [Query.equal('fingerprint', fingerprint), Query.limit(1)],
    });
    return result.rows[0] ? this.toOwner(result.rows[0]) : null;
  }

  private toOwner(row: AnyRow): ReportTargetOwner {
    return {
      $id: row.$id,
      userId: row.userId ?? null,
      gamertag: row.gamertag ?? 'Jogador',
      avatarUrl: row.avatarUrl ?? null,
    };
  }

  private async optional(tableId: string, rowId: string) {
    try {
      return await this.db.getRow<AnyRow>({
        databaseId: SAFETY_DB_ID,
        tableId,
        rowId,
      });
    } catch (error) {
      if ((error as { code?: number }).code === 404) return null;
      throw error;
    }
  }
}

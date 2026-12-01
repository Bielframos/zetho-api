import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ID, Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { TransactionService } from 'src/infra/appwrite/transaction.service';
import type { ContentReports } from 'src/infra/appwrite/appwrite';
import { SocialService } from '../social/social.service';
import { RatingsService } from '../ratings/ratings.service';
import { ProfileService } from '../profile/profile.service';
import { DashboardEntrySocialService } from 'src/system/dashboard/dashboard-entry-social.service';
import { ReportTarget, ReportTargetsService } from './report-targets.service';
import {
  CONTENT_REPORTS_TABLE,
  SAFETY_DB_ID,
  type ModerationAction,
  type ReportReason,
  type ReportStatus,
  type ReportTargetType,
} from './safety.constants';

export type ModerationQueueItem = {
  targetType: ReportTargetType;
  targetId: string;
  status: ReportStatus;
  reportCount: number;
  reasons: { reason: ReportReason; count: number }[];
  /** Observações enviadas, sem identificar quem denunciou. */
  notes: string[];
  firstReportedAt: string;
  lastReportedAt: string;
  /** Trecho guardado na primeira denúncia, útil se o conteúdo mudou. */
  reportedExcerpt: string | null;
  decision: {
    status: Exclude<ReportStatus, 'open'>;
    decidedAt: string | null;
    decidedBy: { gamertag: string } | null;
  } | null;
  content: {
    exists: boolean;
    publiclyVisible: boolean;
    title: string | null;
    excerpt: string | null;
    url: string | null;
    author: { $id: string; gamertag: string; avatarUrl: string | null } | null;
  };
};

const STATUS_BY_ACTION: Record<ModerationAction, Exclude<ReportStatus, 'open'>> =
  { dismiss: 'dismissed', remove: 'removed', resolve: 'resolved' };

@Injectable()
export class ModerationService {
  private static readonly MAX_REPORTS_SCANNED = 500;
  private static readonly DECISION_BATCH = 50;

  constructor(
    private readonly appwrite: Appwrite,
    private readonly transactions: TransactionService,
    private readonly targets: ReportTargetsService,
    private readonly social: SocialService,
    private readonly ratings: RatingsService,
    private readonly profiles: ProfileService,
    private readonly entrySocial: DashboardEntrySocialService,
  ) {}

  private get db() {
    return this.appwrite.tablesDB;
  }

  /** Fila agrupada por item: um conteúdo aparece uma vez, com a contagem. */
  async queue(status: 'open' | 'closed', page = 1, pageSize = 20) {
    const reports = await this.scan(status);
    const groups = new Map<string, ContentReports[]>();
    for (const report of reports) {
      const key = `${report.targetType}:${report.targetId}`;
      groups.set(key, [...(groups.get(key) ?? []), report]);
    }
    const sorted = [...groups.values()].sort((a, b) =>
      status === 'open'
        ? b.length - a.length ||
          this.earliest(a).localeCompare(this.earliest(b))
        : this.latestDecision(b).localeCompare(this.latestDecision(a)),
    );
    const safeSize = Math.max(1, Math.min(pageSize, 50));
    const safePage = Math.max(1, page);
    const slice = sorted.slice((safePage - 1) * safeSize, safePage * safeSize);
    const deciders = await this.deciderNames(
      slice.flatMap((group) => group.map((report) => report.decidedByUserId)),
    );
    const items = await Promise.all(
      slice.map(async (group) =>
        this.toItem(
          group,
          await this.targets
            .resolve(group[0].targetType, group[0].targetId)
            .catch(() => null),
          deciders,
        ),
      ),
    );
    return {
      items,
      total: sorted.length,
      page: safePage,
      pageSize: safeSize,
      hasMore: safePage * safeSize < sorted.length,
      truncated: reports.length >= ModerationService.MAX_REPORTS_SCANNED,
    };
  }

  /**
   * Fecha todas as denúncias abertas do item com o autor e a data da decisão.
   * Remover usa a rotina de exclusão do próprio domínio; repetir depois de
   * uma falha parcial é seguro, porque conteúdo já apagado conta como removido.
   */
  async decide(
    adminUserId: string,
    input: {
      targetType: ReportTargetType;
      targetId: string;
      action: ModerationAction;
    },
  ) {
    const open = await this.db.listRows<ContentReports>({
      databaseId: SAFETY_DB_ID,
      tableId: CONTENT_REPORTS_TABLE,
      queries: [
        Query.equal('targetType', input.targetType),
        Query.equal('targetId', input.targetId),
        Query.equal('status', 'open'),
        Query.limit(100),
      ],
    });
    if (!open.rows.length)
      throw new NotFoundException('Não há denúncias abertas para este item');
    if (input.action === 'remove')
      await this.removeContent(adminUserId, input.targetType, input.targetId);
    const status = STATUS_BY_ACTION[input.action];
    const decidedAt = new Date().toISOString();
    for (
      let offset = 0;
      offset < open.rows.length;
      offset += ModerationService.DECISION_BATCH
    ) {
      const batch = open.rows.slice(
        offset,
        offset + ModerationService.DECISION_BATCH,
      );
      await this.transactions.runInTransaction(async ({ txId }) => {
        for (const report of batch)
          await this.db.updateRow({
            databaseId: SAFETY_DB_ID,
            tableId: CONTENT_REPORTS_TABLE,
            rowId: report.$id,
            transactionId: txId,
            data: { status, decidedByUserId: adminUserId, decidedAt },
          });
        if (offset === 0)
          await this.db.createRow({
            databaseId: SAFETY_DB_ID,
            tableId: 'app_logs',
            rowId: ID.unique(),
            transactionId: txId,
            data: {
              type: 'moderation_decision',
              relatedUserId: adminUserId,
              metadata: JSON.stringify({
                targetType: input.targetType,
                targetId: input.targetId,
                action: input.action,
                reports: open.rows.length,
                decidedAt,
              }),
            },
          });
      });
    }
    return {
      targetType: input.targetType,
      targetId: input.targetId,
      status,
      decidedAt,
      reports: open.rows.length,
    };
  }

  private async removeContent(
    adminUserId: string,
    type: ReportTargetType,
    id: string,
  ) {
    // Conteúdo que já não existe conta como removido: repetir é seguro.
    const target = await this.targets.resolve(type, id);
    if (!target) return;
    switch (type) {
      case 'review':
        await this.ratings.deleteRatingAsModerator(id);
        return;
      case 'comment':
        await this.social.deleteComment(adminUserId, id, true);
        return;
      case 'list':
        await this.social.deleteListAsModerator(id);
        return;
      case 'entry_comment':
        if (!target.entryId)
          throw new BadRequestException('Comentário sem registro vinculado');
        await this.entrySocial.deleteEntryComment(
          adminUserId,
          target.entryId,
          id,
          true,
        );
        return;
      case 'profile':
        if (!target.owner?.userId)
          throw new BadRequestException('Perfil sem conta vinculada');
        // A rotina de edição do perfil limpa o que a moderação pode tirar do
        // ar; o gamertag é a identidade da conta e continua.
        await this.profiles.updateMe(target.owner.userId, {
          bio: null,
          avatarUrl: null,
        });
        return;
    }
  }

  private async scan(status: 'open' | 'closed') {
    const rows: ContentReports[] = [];
    let cursor: string | undefined;
    while (rows.length < ModerationService.MAX_REPORTS_SCANNED) {
      const result = await this.db.listRows<ContentReports>({
        databaseId: SAFETY_DB_ID,
        tableId: CONTENT_REPORTS_TABLE,
        queries: [
          status === 'open'
            ? Query.equal('status', 'open')
            : Query.notEqual('status', 'open'),
          Query.orderDesc('$createdAt'),
          Query.orderDesc('$id'),
          Query.limit(100),
          ...(cursor ? [Query.cursorAfter(cursor)] : []),
        ],
      });
      rows.push(...result.rows);
      if (result.rows.length < 100) break;
      cursor = result.rows.at(-1)?.$id;
    }
    return rows;
  }

  private toItem(
    group: ContentReports[],
    target: ReportTarget | null,
    deciders: Map<string, string>,
  ): ModerationQueueItem {
    const counts = new Map<ReportReason, number>();
    for (const report of group)
      counts.set(report.reason, (counts.get(report.reason) ?? 0) + 1);
    const byDate = [...group].sort((a, b) =>
      a.$createdAt.localeCompare(b.$createdAt),
    );
    const open = group.some((report) => report.status === 'open');
    const decided = [...group]
      .filter((report) => report.status !== 'open')
      .sort((a, b) => (b.decidedAt ?? '').localeCompare(a.decidedAt ?? ''))[0];
    return {
      targetType: group[0].targetType,
      targetId: group[0].targetId,
      status: open ? 'open' : (decided?.status ?? 'open'),
      reportCount: group.length,
      reasons: [...counts.entries()]
        .map(([reason, count]) => ({ reason, count }))
        .sort((a, b) => b.count - a.count),
      notes: [...byDate]
        .reverse()
        .map((report) => report.note?.trim())
        .filter((note): note is string => !!note)
        .slice(0, 5),
      firstReportedAt: byDate[0].$createdAt,
      lastReportedAt: byDate.at(-1)!.$createdAt,
      reportedExcerpt: byDate[0].excerpt ?? null,
      decision:
        !open && decided && decided.status !== 'open'
          ? {
              status: decided.status,
              decidedAt: decided.decidedAt ?? null,
              decidedBy: decided.decidedByUserId
                ? {
                    gamertag:
                      deciders.get(decided.decidedByUserId) ?? 'Administração',
                  }
                : null,
            }
          : null,
      content: {
        exists: !!target,
        publiclyVisible: target?.publiclyVisible ?? false,
        title: target?.title ?? null,
        excerpt: target?.excerpt ?? null,
        url: target?.url ?? null,
        author: target?.owner
          ? {
              $id: target.owner.$id,
              gamertag: target.owner.gamertag,
              avatarUrl: target.owner.avatarUrl,
            }
          : null,
      },
    };
  }

  private earliest(group: ContentReports[]) {
    return group.reduce(
      (min, report) => (report.$createdAt < min ? report.$createdAt : min),
      group[0].$createdAt,
    );
  }

  private latestDecision(group: ContentReports[]) {
    return group.reduce(
      (max, report) =>
        (report.decidedAt ?? '') > max ? (report.decidedAt ?? '') : max,
      '',
    );
  }

  private async deciderNames(userIds: (string | null | undefined)[]) {
    const ids = [...new Set(userIds.filter((id): id is string => !!id))];
    const names = new Map<string, string>();
    if (!ids.length) return names;
    const result = await this.db.listRows<any>({
      databaseId: SAFETY_DB_ID,
      tableId: 'user_profiles',
      queries: [
        Query.equal('userId', ids),
        Query.select(['userId', 'gamertag']),
        Query.limit(ids.length),
      ],
    });
    for (const profile of result.rows)
      if (profile.userId && profile.gamertag)
        names.set(profile.userId, profile.gamertag);
    return names;
  }
}

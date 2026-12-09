import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import crypto from 'node:crypto';
import { Query } from 'node-appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import type { ContentReports } from 'src/infra/appwrite/appwrite';
import { ReportTargetsService } from './report-targets.service';
import {
  CONTENT_REPORTS_TABLE,
  REPORT_NOTE_MAX_LENGTH,
  REPORTS_PER_DAY_LIMIT,
  SAFETY_DB_ID,
  type ReportReason,
  type ReportTargetType,
} from './safety.constants';

export type CreateReportInput = {
  targetType: ReportTargetType;
  targetId: string;
  reason: ReportReason;
  note?: string | null;
};

/** Resposta pública: nunca inclui quem denunciou nem dados do alvo. */
export type CreateReportResult = { status: 'received' | 'already_reported' };

@Injectable()
export class ContentReportsService {
  constructor(
    private readonly appwrite: Appwrite,
    private readonly targets: ReportTargetsService,
  ) {}

  private get db() {
    return this.appwrite.tablesDB;
  }

  /** Uma denúncia por pessoa por item: a chave determinística garante isso. */
  static rowId(
    reporterProfileId: string,
    targetType: ReportTargetType,
    targetId: string,
  ) {
    return crypto
      .createHash('sha256')
      .update(`report:${reporterProfileId}:${targetType}:${targetId}`)
      .digest('hex')
      .slice(0, 32);
  }

  async create(
    userId: string,
    input: CreateReportInput,
  ): Promise<CreateReportResult> {
    const reporter = await this.profileIdByUserId(userId);
    const target = await this.targets.resolve(input.targetType, input.targetId);
    if (!target || !target.publiclyVisible)
      throw new NotFoundException('Conteúdo não encontrado');
    if (target.owner?.$id === reporter)
      throw new BadRequestException(
        'Não é possível denunciar o próprio conteúdo',
      );
    const rowId = ContentReportsService.rowId(
      reporter,
      input.targetType,
      input.targetId,
    );
    if (await this.exists(rowId)) return { status: 'already_reported' };
    await this.assertWithinDailyLimit(reporter);
    const note = input.note?.trim().slice(0, REPORT_NOTE_MAX_LENGTH) || null;
    try {
      await this.db.createRow<ContentReports>({
        databaseId: SAFETY_DB_ID,
        tableId: CONTENT_REPORTS_TABLE,
        rowId,
        data: {
          reporterProfileId: reporter,
          targetType: input.targetType,
          targetId: input.targetId,
          targetOwnerProfileId: target.owner?.$id ?? null,
          reason: input.reason,
          note,
          excerpt: target.excerpt || target.title || null,
          status: 'open',
          decidedByUserId: null,
          decidedAt: null,
        },
      });
    } catch (error) {
      // Duas requisições simultâneas: a segunda encontra a mesma chave.
      if ((error as { code?: number }).code === 409)
        return { status: 'already_reported' };
      throw error;
    }
    return { status: 'received' };
  }

  private async assertWithinDailyLimit(reporterProfileId: string) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const recent = await this.db.listRows<ContentReports>({
      databaseId: SAFETY_DB_ID,
      tableId: CONTENT_REPORTS_TABLE,
      queries: [
        Query.equal('reporterProfileId', reporterProfileId),
        Query.greaterThan('$createdAt', since),
        Query.select(['$id']),
        Query.limit(REPORTS_PER_DAY_LIMIT),
      ],
    });
    if (
      Math.max(recent.total ?? 0, recent.rows.length) >= REPORTS_PER_DAY_LIMIT
    )
      throw new HttpException(
        'Você enviou muitas denúncias nas últimas 24 horas. Tente de novo mais tarde.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
  }

  private async exists(rowId: string) {
    try {
      await this.db.getRow({
        databaseId: SAFETY_DB_ID,
        tableId: CONTENT_REPORTS_TABLE,
        rowId,
      });
      return true;
    } catch (error) {
      if ((error as { code?: number }).code === 404) return false;
      throw error;
    }
  }

  private async profileIdByUserId(userId: string) {
    const result = await this.db.listRows({
      databaseId: SAFETY_DB_ID,
      tableId: 'user_profiles',
      queries: [
        Query.equal('userId', userId),
        Query.select(['$id']),
        Query.limit(1),
      ],
    });
    const profileId = result.rows[0]?.$id;
    if (!profileId) throw new NotFoundException('Perfil não encontrado');
    return profileId;
  }
}

import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  MODERATION_ACTIONS,
  REPORT_NOTE_MAX_LENGTH,
  REPORT_REASONS,
  REPORT_TARGET_TYPES,
  type ModerationAction,
  type ReportReason,
  type ReportTargetType,
} from './safety.constants';

const ROW_ID = /^[a-zA-Z0-9_-]{1,36}$/;

export class BlockProfileInput {
  @IsString() @Matches(ROW_ID) profileId!: string;
}

export class CreateReportInputDto {
  @IsIn(REPORT_TARGET_TYPES) targetType!: ReportTargetType;
  @IsString() @Matches(ROW_ID) targetId!: string;
  @IsIn(REPORT_REASONS) reason!: ReportReason;
  @IsOptional() @IsString() @MaxLength(REPORT_NOTE_MAX_LENGTH) note?: string;
}

export class ModerationQueueQuery {
  @IsOptional() @IsIn(['open', 'closed']) status: 'open' | 'closed' = 'open';
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) pageSize = 20;
}

export class ModerationDecisionInput {
  @IsIn(REPORT_TARGET_TYPES) targetType!: ReportTargetType;
  @IsString() @Matches(ROW_ID) targetId!: string;
  @IsIn(MODERATION_ACTIONS) action!: ModerationAction;
}

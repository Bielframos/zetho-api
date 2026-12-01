export const SAFETY_DB_ID = 'app';
export const USER_BLOCKS_TABLE = 'user_blocks';
export const CONTENT_REPORTS_TABLE = 'content_reports';

/** Conteúdos públicos que aceitam denúncia. */
export const REPORT_TARGET_TYPES = [
  'review',
  'comment',
  'entry_comment',
  'list',
  'profile',
] as const;
export type ReportTargetType = (typeof REPORT_TARGET_TYPES)[number];

export const REPORT_REASONS = [
  'spam',
  'harassment',
  'hate',
  'sexual',
  'violence',
  'spoiler',
  'impersonation',
  'other',
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const REPORT_STATUSES = [
  'open',
  'dismissed',
  'removed',
  'resolved',
] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export const MODERATION_ACTIONS = ['dismiss', 'remove', 'resolve'] as const;
export type ModerationAction = (typeof MODERATION_ACTIONS)[number];

export const REPORT_NOTE_MAX_LENGTH = 500;
export const REPORT_EXCERPT_MAX_LENGTH = 280;
/** Limite por pessoa numa janela móvel de 24 horas. */
export const REPORTS_PER_DAY_LIMIT = 20;

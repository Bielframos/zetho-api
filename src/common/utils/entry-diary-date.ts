/**
 * Datas do diário (`startedAt`/`finishedAt`) são dias civis informados pela
 * pessoa, não instantes. Entram como `AAAA-MM-DD` e são gravadas como datetime
 * à meia-noite UTC; quem lê usa somente os 10 primeiros caracteres, sem
 * converter para o fuso local (o que mudaria o dia em fusos negativos).
 */
export const DIARY_TIME_ZONE = 'America/Sao_Paulo';
export const DIARY_MIN_DAY = '1950-01-01';
export const DIARY_MAX_REPLAYS = 999;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
/** Maior adiantamento de fuso existente (UTC+14). */
const MAX_AHEAD_MS = 14 * 60 * 60 * 1000;

export type DiaryDateError =
  | 'invalid'
  | 'too_old'
  | 'future'
  | 'start_after_finish';

export class DiaryDateValidationError extends Error {
  constructor(readonly reason: DiaryDateError) {
    super(reason);
  }
}

function isCalendarDay(value: string): boolean {
  const match = DAY.exec(value);
  if (!match) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return (
    Number.isFinite(date.getTime()) &&
    date.getUTCFullYear() === Number(match[1]) &&
    date.getUTCMonth() + 1 === Number(match[2]) &&
    date.getUTCDate() === Number(match[3])
  );
}

/** Dia civil de um valor gravado (datetime do Appwrite) ou `null`. */
export function diaryDay(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const day = value.slice(0, 10);
  return isCalendarDay(day) ? day : null;
}

export function toDiaryDateTime(day: string): string {
  return `${day}T00:00:00.000Z`;
}

/** "Hoje" do produto: o dia civil em São Paulo. */
export function diaryToday(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: DIARY_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** Último dia que ainda é "hoje" em algum fuso: nunca aceita datas futuras. */
function latestToday(now: Date): string {
  return new Date(now.getTime() + MAX_AHEAD_MS).toISOString().slice(0, 10);
}

/**
 * Valida uma data informada. `undefined` = não alterar; `null`/'' = limpar.
 * Retorna o datetime normalizado para gravação.
 */
export function parseDiaryDateInput(
  value: unknown,
  now = new Date(),
): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || !isCalendarDay(value))
    throw new DiaryDateValidationError('invalid');
  if (value < DIARY_MIN_DAY) throw new DiaryDateValidationError('too_old');
  if (value > latestToday(now)) throw new DiaryDateValidationError('future');
  return toDiaryDateTime(value);
}

export function assertDiaryOrder(
  startedAt: string | null | undefined,
  finishedAt: string | null | undefined,
): void {
  const start = diaryDay(startedAt);
  const finish = diaryDay(finishedAt);
  if (start && finish && start > finish)
    throw new DiaryDateValidationError('start_after_finish');
}

/**
 * Preenchimento automático ao registrar um status com um toque:
 * - "Zerei" sem data de conclusão grava hoje como conclusão;
 * - "Jogando" sem nenhuma data grava hoje como início.
 * Datas já existentes nunca são sobrescritas, então desmarcar e remarcar um
 * status por engano não altera o diário.
 */
export function autoFillDiaryDates(
  previousStatus: string | null | undefined,
  nextStatus: string | null | undefined,
  current: { startedAt?: string | null; finishedAt?: string | null },
  now = new Date(),
): { startedAt?: string; finishedAt?: string } {
  if (!nextStatus || nextStatus === previousStatus) return {};
  const today = diaryToday(now);
  const start = diaryDay(current.startedAt);
  const finish = diaryDay(current.finishedAt);
  if (nextStatus === 'completed' && !finish && (!start || start <= today))
    return { finishedAt: toDiaryDateTime(today) };
  if (nextStatus === 'playing' && !start && !finish)
    return { startedAt: toDiaryDateTime(today) };
  return {};
}

export const DIARY_DATE_MESSAGES: Record<DiaryDateError, string> = {
  invalid: 'Informe uma data válida no formato AAAA-MM-DD.',
  too_old: 'A data informada é antiga demais.',
  future: 'A data não pode estar no futuro.',
  start_after_finish:
    'A data de início não pode ser posterior à data de conclusão.',
};

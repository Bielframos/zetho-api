import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { GameplaySessions } from 'src/infra/appwrite/appwrite.d';

export type GameplaySessionStatus =
  | 'scheduled'
  | 'active'
  | 'completed'
  | 'cancelled';

/** Antecedência do lembrete (no app e por e-mail) antes do início. */
export const SESSION_REMINDER_LEAD_MS = 60 * 60_000;

/**
 * As Jogatinas não têm duração própria: depois do início, ficam "ativas" por
 * esta janela e só então passam a concluídas. O frontend usa o mesmo valor
 * como término do evento exportado para o calendário.
 */
export const SESSION_ACTIVE_WINDOW_MS = 3 * 60 * 60_000;

export const VOICE_URL_MAX_LENGTH = 500;

/** Normaliza para ISO UTC; datas com offset ordenam errado como texto. */
export function normalizeFutureScheduledAt(value: unknown): string {
  const timestamp =
    typeof value === 'string' ? new Date(value).getTime() : Number.NaN;
  if (!Number.isFinite(timestamp) || timestamp <= Date.now()) {
    throw new BadRequestException(
      'A data de início da Jogatina deve estar no futuro',
    );
  }
  return new Date(timestamp).toISOString();
}

/**
 * Link de voz (Discord e similares): só https, sem credenciais embutidas.
 * Vazio ou nulo remove o link.
 */
export function normalizeVoiceUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new BadRequestException('Link de voz inválido');
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new BadRequestException(
      'O link de voz deve ser um endereço https:// válido',
    );
  }
  if (url.protocol !== 'https:' || !url.hostname) {
    throw new BadRequestException(
      'O link de voz deve ser um endereço https:// válido',
    );
  }
  if (url.username || url.password) {
    throw new BadRequestException(
      'O link de voz não pode conter usuário ou senha',
    );
  }
  const normalized = url.toString();
  if (normalized.length > VOICE_URL_MAX_LENGTH) {
    throw new BadRequestException('O link de voz é longo demais');
  }
  return normalized;
}

export function normalizeTags(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > 10) {
    throw new BadRequestException('Informe no máximo 10 tags');
  }
  const tags = [
    ...new Set(
      value.map((tag) => {
        if (typeof tag !== 'string' || tag.trim().length > 64) {
          throw new BadRequestException('Tag inválida');
        }
        return tag.trim();
      }),
    ),
  ].filter(Boolean);
  return tags.length ? tags : null;
}

/** "05/12/2026 às 20:00 (horário de Brasília)" */
export function formatSessionDateTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  const day = date.toLocaleDateString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  const time = date.toLocaleTimeString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${day} às ${time} (horário de Brasília)`;
}

/**
 * Id determinístico da notificação de lembrete: funciona como chave de
 * idempotência da entrega (retry do outbox ou duas instâncias reivindicando o
 * mesmo lembrete não duplicam aviso nem e-mail). Inclui o horário para que um
 * reagendamento gere um novo lembrete.
 */
export function sessionReminderNotificationId(
  sessionId: string,
  scheduledAt: string,
  profileId: string,
): string {
  return createHash('sha256')
    .update(`session-reminder:${sessionId}:${scheduledAt}:${profileId}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Remove campos que não podem sair em listagens nem na página pública: o
 * link de voz é exclusivo de anfitrião e confirmados; a marca do lembrete é
 * controle interno.
 */
export function withoutPrivateSessionFields<T extends GameplaySessions>(
  session: T,
): Omit<T, 'voiceUrl' | 'reminderSentAt'> {
  const { voiceUrl: _voiceUrl, reminderSentAt: _reminderSentAt, ...rest } =
    session;
  return rest;
}

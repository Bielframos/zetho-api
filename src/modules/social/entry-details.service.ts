import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import crypto from 'node:crypto';
import { ID, Models, Query } from 'node-appwrite';
import {
  DIARY_DATE_MESSAGES,
  DiaryDateValidationError,
  assertDiaryOrder,
  diaryDay,
  parseDiaryDateInput,
  DIARY_MAX_REPLAYS,
} from 'src/common/utils/entry-diary-date';
import type {
  UserProfiles,
  ZEntries,
  ZEntriesReadOnly,
  ZEntryNotes,
} from 'src/infra/appwrite/appwrite';
import { Appwrite } from 'src/infra/appwrite/appwrite.provider';
import { TransactionService } from 'src/infra/appwrite/transaction.service';
import { OutboxService } from 'src/infra/events/outbox.service';
import { ENTRY_NOTE_MAX_LENGTH, type EntryDetailsInput } from './social.dto';

/**
 * Anotações pessoais ficam fora de `z_entries`/`z_entries_read`: essas tabelas
 * têm leitura pública (`read("any")`) e qualquer coluna nelas vazaria para
 * terceiros. Esta tabela não concede permissão a clientes; só a API lê e
 * escreve, sempre filtrando pela pessoa autenticada.
 */
export const ENTRY_NOTES_TABLE = 'z_entry_notes';
const GAME_ID = /^[a-zA-Z0-9_-]{1,36}$/;
const MAX_NOTE_GAMES = 100;
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const STATE_FIELDS = [
  'status',
  'liked',
  'hyped',
  'playedPlatform',
  'playedPlatformId',
  'completionType',
  'playtimeMinutes',
  'startedAt',
  'finishedAt',
  'replays',
] as const;
type StateField = (typeof STATE_FIELDS)[number];
type EntryState = Partial<Record<StateField, unknown>> & {
  status?: string | null;
};
type DetailsPatch = Partial<Record<StateField, unknown>> & {
  note?: string | null;
};

export type EntryDetailsResult = {
  entry: Record<StateField, unknown> & {
    gameId: string;
    ownerFingerprint: string;
  };
  note: string | null;
};

const comparable = (field: StateField, value: unknown) =>
  field === 'startedAt' || field === 'finishedAt'
    ? diaryDay(value)
    : (value ?? null);

@Injectable()
export class EntryDetailsService {
  constructor(
    private readonly appwrite: Appwrite,
    private readonly transactions: TransactionService,
    private readonly outbox: OutboxService,
  ) {}

  private get db() {
    return this.appwrite.tablesDB;
  }

  /**
   * Grava datas, rejogadas, plataforma, horas, tipo de conclusão e anotação
   * pessoal de um jogo já registrado. Nunca altera o status (sem toggle).
   */
  async saveDetails(
    userId: string,
    gameId: string,
    input: EntryDetailsInput,
    now = new Date(),
    attempt = 0,
  ): Promise<EntryDetailsResult> {
    if (!GAME_ID.test(gameId)) throw new BadRequestException('Jogo inválido');
    const patch = this.parse(input, now);
    const profile = await this.profile(userId);
    await this.requireRow('games', gameId, 'Jogo não encontrado');
    if (typeof patch.playedPlatformId === 'string')
      await this.requireRow(
        'game_platforms',
        patch.playedPlatformId,
        'Plataforma inválida',
      );
    try {
      const result = await this.transactions.runInTransaction(
        async ({ txId }) => {
          const base = await this.currentState(
            profile.fingerprint,
            gameId,
            txId,
          );
          if (!base?.status)
            throw new BadRequestException(
              'Registre um status antes de completar o diário deste jogo.',
            );
          const next = this.merge(base, patch);
          const changed = STATE_FIELDS.some(
            (field) =>
              comparable(field, base[field]) !== comparable(field, next[field]),
          );
          if (changed) {
            const entryId = ID.unique();
            await this.db.createRow({
              databaseId: 'app',
              tableId: 'z_entries',
              rowId: entryId,
              transactionId: txId,
              data: {
                ...next,
                gameId,
                ownerFingerprint: profile.fingerprint,
              },
            });
            // Sem evento de timeline: completar o diário não deve reapresentar
            // o jogo no feed das conexões.
            await this.outbox.enqueue(txId, {
              type: 'SOCIAL_ENTRY_SYNC',
              payload: { entryId },
            });
          }
          const note = await this.writeNote(
            txId,
            profile.fingerprint,
            gameId,
            patch.note,
          );
          return {
            entry: {
              ...(next as Record<StateField, unknown>),
              gameId,
              ownerFingerprint: profile.fingerprint,
            },
            note,
          };
        },
      );
      void this.outbox.processOutbox().catch(() => undefined);
      return result;
    } catch (error) {
      if ((error as { code?: number }).code === 409 && attempt < 2)
        return this.saveDetails(userId, gameId, input, now, attempt + 1);
      throw error;
    }
  }

  /** Anotações da própria pessoa para os jogos pedidos; nunca de terceiros. */
  async notes(
    userId: string,
    gameIdsCsv: string,
  ): Promise<{ notes: Record<string, string> }> {
    const ids = [
      ...new Set(
        String(gameIdsCsv ?? '')
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    ];
    if (
      !ids.length ||
      ids.length > MAX_NOTE_GAMES ||
      ids.some((id) => !GAME_ID.test(id))
    )
      throw new BadRequestException('Jogos inválidos');
    const profile = await this.profile(userId);
    const page = await this.db.listRows<ZEntryNotes>({
      databaseId: 'app',
      tableId: ENTRY_NOTES_TABLE,
      queries: [
        Query.equal('ownerFingerprint', profile.fingerprint),
        Query.equal('gameId', ids),
        Query.select(['gameId', 'ownerFingerprint', 'note']),
        Query.limit(MAX_NOTE_GAMES),
      ],
    });
    return {
      notes: Object.fromEntries(
        page.rows
          .filter(
            (row) =>
              row.ownerFingerprint === profile.fingerprint &&
              ids.includes(row.gameId) &&
              typeof row.note === 'string',
          )
          .map((row) => [row.gameId, row.note]),
      ),
    };
  }

  private parse(input: EntryDetailsInput, now: Date): DetailsPatch {
    const patch: DetailsPatch = {};
    try {
      for (const key of ['startedAt', 'finishedAt'] as const) {
        const value = parseDiaryDateInput(input?.[key], now);
        if (value !== undefined) patch[key] = value;
      }
    } catch (error) {
      if (error instanceof DiaryDateValidationError)
        throw new BadRequestException(DIARY_DATE_MESSAGES[error.reason]);
      throw error;
    }
    if (input?.replays !== undefined) {
      if (
        input.replays !== null &&
        (!Number.isSafeInteger(input.replays) ||
          input.replays < 0 ||
          input.replays > DIARY_MAX_REPLAYS)
      )
        throw new BadRequestException('Número de rejogadas inválido');
      patch.replays = input.replays;
    }
    if (input?.playtimeMinutes !== undefined) {
      if (
        input.playtimeMinutes !== null &&
        (!Number.isSafeInteger(input.playtimeMinutes) ||
          input.playtimeMinutes < 0 ||
          input.playtimeMinutes > 2147483647)
      )
        throw new BadRequestException('Horas jogadas inválidas');
      patch.playtimeMinutes = input.playtimeMinutes;
    }
    if (input?.completionType !== undefined)
      patch.completionType = input.completionType;
    if (input?.playedPlatformId !== undefined) {
      if (input.playedPlatformId !== null) {
        if (
          typeof input.playedPlatformId !== 'string' ||
          !input.playedPlatformId ||
          input.playedPlatformId.length > 36
        )
          throw new BadRequestException('Plataforma inválida');
        if (input.playedPlatform != null)
          throw new BadRequestException('Informe apenas uma plataforma');
      }
      patch.playedPlatformId = input.playedPlatformId;
      patch.playedPlatform = input.playedPlatform ?? null;
    } else if (input?.playedPlatform !== undefined) {
      patch.playedPlatform = input.playedPlatform;
      patch.playedPlatformId = null;
    }
    if (input?.note !== undefined) {
      if (input.note !== null && typeof input.note !== 'string')
        throw new BadRequestException('Anotação inválida');
      const note = (input.note ?? '')
        .replace(/\r\n?/g, '\n')
        .replace(CONTROL_CHARS, '')
        .trim();
      if (note.length > ENTRY_NOTE_MAX_LENGTH)
        throw new BadRequestException(
          `A anotação pode ter até ${ENTRY_NOTE_MAX_LENGTH} caracteres.`,
        );
      patch.note = note || null;
    }
    return patch;
  }

  private merge(base: EntryState, patch: DetailsPatch): EntryState {
    const next: Record<string, unknown> = {};
    for (const field of STATE_FIELDS)
      next[field] = field in patch ? patch[field] : (base[field] ?? null);
    if (next.status !== 'completed') next.completionType = null;
    try {
      assertDiaryOrder(next.startedAt as string, next.finishedAt as string);
    } catch (error) {
      if (error instanceof DiaryDateValidationError)
        throw new BadRequestException(DIARY_DATE_MESSAGES[error.reason]);
      throw error;
    }
    return next as EntryState;
  }

  /** Um evento ainda não projetado é mais recente que a leitura. */
  private async currentState(
    fingerprint: string,
    gameId: string,
    txId: string,
  ): Promise<EntryState | null> {
    const [history, read] = await Promise.all([
      this.db.listRows<ZEntries>({
        databaseId: 'app',
        tableId: 'z_entries',
        transactionId: txId,
        queries: [
          Query.equal('ownerFingerprint', fingerprint),
          Query.equal('gameId', gameId),
          Query.orderDesc('$createdAt'),
          Query.orderDesc('$id'),
          Query.limit(1),
        ],
      }),
      this.db.listRows<ZEntriesReadOnly>({
        databaseId: 'app',
        tableId: 'z_entries_read',
        transactionId: txId,
        queries: [
          Query.equal('ownerFingerprint', fingerprint),
          Query.equal('gameId', gameId),
          Query.limit(1),
        ],
      }),
    ]);
    const latest = history.rows[0];
    if (latest && !latest.processedAt) return latest as EntryState;
    return (read.rows[0] ?? latest ?? null) as EntryState | null;
  }

  private async writeNote(
    txId: string,
    fingerprint: string,
    gameId: string,
    note: string | null | undefined,
  ): Promise<string | null> {
    const rowId = crypto
      .createHash('sha256')
      .update(`entry_note:${fingerprint}:${gameId}`)
      .digest('hex')
      .slice(0, 32);
    const existing = await this.optionalRow<ZEntryNotes>(
      ENTRY_NOTES_TABLE,
      rowId,
      txId,
    );
    if (note === undefined)
      return existing?.ownerFingerprint === fingerprint
        ? (existing.note ?? null)
        : null;
    if (note === null) {
      if (existing)
        await this.db.deleteRow({
          databaseId: 'app',
          tableId: ENTRY_NOTES_TABLE,
          rowId,
          transactionId: txId,
        });
      return null;
    }
    await this.db.upsertRow({
      databaseId: 'app',
      tableId: ENTRY_NOTES_TABLE,
      rowId,
      transactionId: txId,
      data: { ownerFingerprint: fingerprint, gameId, note },
    });
    return note;
  }

  private async profile(userId: string): Promise<UserProfiles> {
    const result = await this.db.listRows<UserProfiles>({
      databaseId: 'app',
      tableId: 'user_profiles',
      queries: [Query.equal('userId', userId), Query.limit(1)],
    });
    if (!result.rows[0]) throw new NotFoundException('Perfil não encontrado');
    return result.rows[0];
  }

  private async requireRow(tableId: string, rowId: string, message: string) {
    try {
      await this.db.getRow({ databaseId: 'app', tableId, rowId });
    } catch (error) {
      if ((error as { code?: number }).code === 404)
        throw tableId === 'games'
          ? new NotFoundException(message)
          : new BadRequestException(message);
      throw error;
    }
  }

  private async optionalRow<T extends Models.Row>(
    tableId: string,
    rowId: string,
    transactionId: string,
  ): Promise<T | null> {
    try {
      return await this.db.getRow<T>({
        databaseId: 'app',
        tableId,
        rowId,
        transactionId,
      });
    } catch (error) {
      if ((error as { code?: number }).code === 404) return null;
      throw error;
    }
  }
}

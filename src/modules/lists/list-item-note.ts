import { BadRequestException } from '@nestjs/common';

/**
 * Nota pessoal do dono por item de lista (`list_items.note`).
 *
 * Só existe em listas pessoais e é texto puro: a interface interpola, nunca
 * injeta HTML. Não se confunde com `reason`/`sources`, que são os campos
 * editoriais das listas do sistema. Acompanha `LIST_ITEM_NOTE_MAX_LENGTH`
 * no frontend e o tamanho da coluna no `appwrite.config.json`.
 */
export const LIST_ITEM_NOTE_MAX_LENGTH = 280;

/** Normaliza a nota; vazio vira `null` (remove a nota). */
export function normalizeListItemNote(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') throw new BadRequestException('Nota inválida');
  const note = raw
    .replace(/\r\n?/g, '\n')
    // Controles invisíveis não têm lugar numa nota curta.
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!note) return null;
  if (note.length > LIST_ITEM_NOTE_MAX_LENGTH)
    throw new BadRequestException(
      `A nota pode ter até ${LIST_ITEM_NOTE_MAX_LENGTH} caracteres`,
    );
  return note;
}

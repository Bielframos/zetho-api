/**
 * TablesDB em memória para testes de serviço. Interpreta as queries
 * serializadas do node-appwrite (equal, comparações, isNull, or, ordenação,
 * limit/offset/cursorAfter) e simula o índice único de participantes.
 * Não prova o comportamento de uma instância Appwrite real.
 */
export type MemoryRow = Record<string, any> & { $id: string };

type ParsedQuery = {
  method: string;
  attribute?: string;
  values?: any[];
};

export class MemoryTablesDB {
  tables = new Map<string, MemoryRow[]>();
  transactionMutations: Array<string | undefined> = [];
  private undoByTransaction = new Map<string, Array<() => void>>();

  /** Desfaz, em ordem inversa, as escritas feitas com este `transactionId`. */
  rollback(transactionId: string) {
    const undo = this.undoByTransaction.get(transactionId) ?? [];
    for (const step of undo.reverse()) step();
    this.undoByTransaction.delete(transactionId);
  }

  forget(transactionId: string) {
    this.undoByTransaction.delete(transactionId);
  }

  private journal(transactionId: string | undefined, step: () => void) {
    if (!transactionId) return;
    const undo = this.undoByTransaction.get(transactionId) ?? [];
    undo.push(step);
    this.undoByTransaction.set(transactionId, undo);
  }

  seed(tableId: string, rows: MemoryRow[]) {
    this.tables.set(
      tableId,
      rows.map((row) => ({ ...row })),
    );
  }

  rows(tableId: string) {
    return this.tables.get(tableId) ?? [];
  }

  async createRow(params: any) {
    this.transactionMutations.push(params.transactionId);
    const rows = this.tables.get(params.tableId) ?? [];
    if (rows.some((current) => current.$id === params.rowId)) {
      throw Object.assign(new Error('row already exists'), { code: 409 });
    }
    const row = {
      $createdAt: new Date().toISOString(),
      $updatedAt: new Date().toISOString(),
      ...params.data,
      $id: params.rowId,
    };
    if (
      params.tableId === 'gameplay_session_participants' &&
      rows.some(
        (current) =>
          current.sessionId === row.sessionId &&
          current.profileId === row.profileId,
      )
    ) {
      throw Object.assign(new Error('duplicate'), { code: 409 });
    }
    rows.push(row);
    this.tables.set(params.tableId, rows);
    this.journal(params.transactionId, () => {
      const current = this.tables.get(params.tableId) ?? [];
      const index = current.findIndex((item) => item.$id === row.$id);
      if (index >= 0) current.splice(index, 1);
    });
    return { ...row };
  }

  async getRow(params: any) {
    const row = this.rows(params.tableId).find(
      (current) => current.$id === params.rowId,
    );
    if (!row) throw Object.assign(new Error('not found'), { code: 404 });
    return { ...row };
  }

  async updateRow(params: any) {
    this.transactionMutations.push(params.transactionId);
    const rows = this.tables.get(params.tableId) ?? [];
    const index = rows.findIndex((row) => row.$id === params.rowId);
    if (index < 0) throw Object.assign(new Error('not found'), { code: 404 });
    const before = { ...rows[index] };
    this.journal(params.transactionId, () => {
      const current = this.tables.get(params.tableId) ?? [];
      const at = current.findIndex((item) => item.$id === before.$id);
      if (at >= 0) current[at] = before;
    });
    rows[index] = {
      ...rows[index],
      ...Object.fromEntries(
        Object.entries(params.data ?? {}).filter(
          ([, value]) => value !== undefined,
        ),
      ),
      $updatedAt: new Date().toISOString(),
    };
    return { ...rows[index] };
  }

  async deleteRow(params: any) {
    this.transactionMutations.push(params.transactionId);
    const rows = this.tables.get(params.tableId) ?? [];
    const index = rows.findIndex((row) => row.$id === params.rowId);
    if (index < 0) throw Object.assign(new Error('not found'), { code: 404 });
    const [removed] = rows.splice(index, 1);
    this.journal(params.transactionId, () => {
      (this.tables.get(params.tableId) ?? []).push(removed);
    });
  }

  async listRows(params: any) {
    let rows = [...this.rows(params.tableId)];
    let limit = 25;
    let offset = 0;
    let cursor: string | undefined;
    const orders: Array<{ attribute: string; desc: boolean }> = [];
    for (const raw of params.queries ?? []) {
      const query = JSON.parse(raw) as ParsedQuery;
      if (query.method === 'limit') limit = query.values![0];
      else if (query.method === 'offset') offset = query.values![0];
      else if (query.method === 'cursorAfter') cursor = query.values![0];
      else if (query.method === 'orderAsc' || query.method === 'orderDesc') {
        orders.push({
          attribute: query.attribute!,
          desc: query.method === 'orderDesc',
        });
      } else {
        rows = rows.filter((row) => matches(row, query));
      }
    }
    if (orders.length) {
      rows.sort((a, b) => {
        for (const order of orders) {
          const left = String(a[order.attribute] ?? '');
          const right = String(b[order.attribute] ?? '');
          const diff = left.localeCompare(right);
          if (diff) return order.desc ? -diff : diff;
        }
        return 0;
      });
    }
    if (cursor) {
      const index = rows.findIndex((row) => row.$id === cursor);
      rows = index >= 0 ? rows.slice(index + 1) : rows;
    }
    const total = rows.length;
    return {
      total,
      rows: rows.slice(offset, offset + limit).map((row) => ({ ...row })),
    };
  }
}

function matches(row: MemoryRow, query: ParsedQuery): boolean {
  const value = query.attribute ? row[query.attribute] : undefined;
  const first = query.values?.[0];
  switch (query.method) {
    case 'equal':
      return query.values!.includes(value);
    case 'notEqual':
      return !query.values!.includes(value);
    case 'lessThan':
      return value !== undefined && value !== null && value < first;
    case 'lessThanEqual':
      return value !== undefined && value !== null && value <= first;
    case 'greaterThan':
      return value !== undefined && value !== null && value > first;
    case 'greaterThanEqual':
      return value !== undefined && value !== null && value >= first;
    case 'isNull':
      return value === undefined || value === null;
    case 'isNotNull':
      return value !== undefined && value !== null;
    case 'or':
      return (query.values as ParsedQuery[]).some((inner) =>
        matches(row, inner),
      );
    case 'and':
      return (query.values as ParsedQuery[]).every((inner) =>
        matches(row, inner),
      );
    default:
      throw new Error(`Query não suportada no teste: ${query.method}`);
  }
}

/**
 * Transações serializadas, como a garantia que os serviços assumem. Com `db`,
 * desfaz as escritas da transação quando o trabalho lança erro.
 */
export function serializedTransactions(db?: MemoryTablesDB) {
  let chain: Promise<void> = Promise.resolve();
  return {
    runInTransaction: jest.fn(async (work: any) => {
      let release!: () => void;
      const previous = chain;
      chain = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      const txId = `tx-${Date.now()}-${Math.random()}`;
      try {
        const result = await work({ txId });
        db?.forget(txId);
        return result;
      } catch (error) {
        db?.rollback(txId);
        throw error;
      } finally {
        release();
      }
    }),
  };
}

/**
 * TablesDB em memória para testes de comportamento (idempotência, tetos,
 * concorrência). Reproduz o essencial do Appwrite usado pelos serviços:
 * ids únicos por tabela (409 em colisão), transações que só aplicam no commit
 * e consultas simples serializadas por `Query`.
 */
type Row = Record<string, any> & { $id: string; $createdAt: string };
type ParsedQuery = { method: string; attribute?: string; values?: any[] };
type Staged =
  | { kind: 'create'; tableId: string; rowId: string; data: any }
  | { kind: 'increment'; tableId: string; rowId: string; column: string; value: number }
  | { kind: 'update'; tableId: string; rowId: string; data: any };

const conflict = () =>
  Object.assign(new Error('Row already exists'), {
    code: 409,
    type: 'row_already_exists',
  });
const notFound = () =>
  Object.assign(new Error('Row not found'), {
    code: 404,
    type: 'row_not_found',
  });

export class FakeTablesDB {
  readonly tables = new Map<string, Map<string, Row>>();
  private readonly txs = new Map<string, Staged[]>();
  private seq = 0;
  private clock = Date.parse('2026-11-30T15:00:00.000Z');
  private held: { count: number; waiting: Array<() => void> } | null = null;

  /** Data usada como `$createdAt` das próximas linhas. */
  setNow(iso: string) {
    this.clock = Date.parse(iso);
  }

  /**
   * Segura os próximos `count` commits até que todos estejam pendentes,
   * simulando requisições simultâneas que leram o banco antes de gravar.
   */
  holdCommits(count: number) {
    this.held = { count, waiting: [] };
  }

  seed(tableId: string, row: Partial<Row> & { $id: string }) {
    const full = {
      $createdAt: new Date(this.clock).toISOString(),
      ...row,
    } as Row;
    this.table(tableId).set(row.$id, full);
    return full;
  }

  rows(tableId: string): Row[] {
    return [...this.table(tableId).values()];
  }

  async createTransaction() {
    const $id = `tx_${++this.seq}`;
    this.txs.set($id, []);
    return { $id };
  }

  async updateTransaction(params: {
    transactionId: string;
    commit?: boolean;
    rollback?: boolean;
  }) {
    const staged = this.txs.get(params.transactionId);
    if (!staged) throw new Error('Transação desconhecida');
    if (params.rollback) {
      this.txs.delete(params.transactionId);
      return { $id: params.transactionId, status: 'rolledBack' };
    }
    await this.waitForPeers();
    this.txs.delete(params.transactionId);

    const creating = new Set<string>();
    for (const op of staged) {
      if (op.kind !== 'create') continue;
      const key = `${op.tableId}/${op.rowId}`;
      if (this.table(op.tableId).has(op.rowId) || creating.has(key))
        throw conflict();
      creating.add(key);
    }
    for (const op of staged) this.apply(op);
    return { $id: params.transactionId, status: 'committed' };
  }

  async createRow(params: {
    tableId: string;
    rowId: string;
    data: any;
    transactionId?: string;
  }) {
    const op: Staged = {
      kind: 'create',
      tableId: params.tableId,
      rowId: params.rowId,
      data: params.data,
    };
    if (params.transactionId) {
      this.stage(params.transactionId, op);
      return { $id: params.rowId, ...params.data };
    }
    if (this.table(params.tableId).has(params.rowId)) throw conflict();
    return this.apply(op);
  }

  async updateRow(params: {
    tableId: string;
    rowId: string;
    data: any;
    transactionId?: string;
  }) {
    const op: Staged = {
      kind: 'update',
      tableId: params.tableId,
      rowId: params.rowId,
      data: params.data,
    };
    if (params.transactionId) {
      this.stage(params.transactionId, op);
      return { ...this.table(params.tableId).get(params.rowId), ...params.data };
    }
    if (!this.table(params.tableId).has(params.rowId)) throw notFound();
    return this.apply(op);
  }

  async createOperations(params: {
    transactionId: string;
    operations: Array<{
      action: string;
      tableId: string;
      rowId: string;
      data: any;
    }>;
  }) {
    for (const operation of params.operations) {
      if (operation.action === 'increment' || operation.action === 'decrement') {
        const sign = operation.action === 'increment' ? 1 : -1;
        this.stage(params.transactionId, {
          kind: 'increment',
          tableId: operation.tableId,
          rowId: operation.rowId,
          column: operation.data.column,
          value: sign * Number(operation.data.value),
        });
      } else if (operation.action === 'create') {
        this.stage(params.transactionId, {
          kind: 'create',
          tableId: operation.tableId,
          rowId: operation.rowId,
          data: operation.data,
        });
      } else {
        this.stage(params.transactionId, {
          kind: 'update',
          tableId: operation.tableId,
          rowId: operation.rowId,
          data: operation.data,
        });
      }
    }
    return { $id: params.transactionId };
  }

  async getRow<T = Row>(params: { tableId: string; rowId: string }) {
    const row = this.table(params.tableId).get(params.rowId);
    if (!row) throw notFound();
    return { ...row } as T;
  }

  async listRows<T = Row>(params: { tableId: string; queries?: string[] }) {
    const queries = (params.queries ?? []).map(
      (raw) => JSON.parse(raw) as ParsedQuery,
    );
    let rows = this.rows(params.tableId);
    for (const q of queries) rows = this.filter(rows, q);

    const orders = queries.filter(
      (q) => q.method === 'orderAsc' || q.method === 'orderDesc',
    );
    if (orders.length) {
      rows = [...rows].sort((a, b) => {
        for (const q of orders) {
          const attr = q.attribute!;
          const dir = q.method === 'orderAsc' ? 1 : -1;
          if (a[attr] !== b[attr]) return a[attr] > b[attr] ? dir : -dir;
        }
        return 0;
      });
    }

    const total = rows.length;
    const cursor = queries.find((q) => q.method === 'cursorAfter');
    if (cursor) {
      const index = rows.findIndex((row) => row.$id === cursor.values?.[0]);
      rows = index >= 0 ? rows.slice(index + 1) : rows;
    }
    const offset = Number(
      queries.find((q) => q.method === 'offset')?.values?.[0] ?? 0,
    );
    const limit = Number(
      queries.find((q) => q.method === 'limit')?.values?.[0] ?? 25,
    );
    return {
      total,
      rows: rows.slice(offset, offset + limit).map((row) => ({ ...row })) as T[],
    };
  }

  private filter(rows: Row[], q: ParsedQuery) {
    const attr = q.attribute!;
    const values = q.values ?? [];
    switch (q.method) {
      case 'equal':
        return rows.filter((row) => values.includes(row[attr]));
      case 'notEqual':
        return rows.filter((row) => !values.includes(row[attr]));
      case 'greaterThan':
        return rows.filter((row) => row[attr] > values[0]);
      case 'greaterThanEqual':
        return rows.filter((row) => row[attr] >= values[0]);
      case 'lessThan':
        return rows.filter((row) => row[attr] < values[0]);
      case 'lessThanEqual':
        return rows.filter((row) => row[attr] <= values[0]);
      case 'isNull':
        return rows.filter((row) => row[attr] == null);
      default:
        return rows;
    }
  }

  private table(tableId: string) {
    let table = this.tables.get(tableId);
    if (!table) {
      table = new Map();
      this.tables.set(tableId, table);
    }
    return table;
  }

  private stage(transactionId: string, op: Staged) {
    const staged = this.txs.get(transactionId);
    if (!staged) throw new Error('Transação desconhecida');
    staged.push(op);
  }

  private apply(op: Staged): Row {
    const table = this.table(op.tableId);
    if (op.kind === 'create') {
      this.clock += 1;
      const row = {
        ...op.data,
        $id: op.rowId,
        $createdAt: new Date(this.clock).toISOString(),
        $updatedAt: new Date(this.clock).toISOString(),
      } as Row;
      table.set(op.rowId, row);
      return row;
    }
    const current = table.get(op.rowId);
    if (!current) throw notFound();
    const next =
      op.kind === 'increment'
        ? {
            ...current,
            [op.column]: Number(current[op.column] ?? 0) + op.value,
          }
        : { ...current, ...op.data };
    table.set(op.rowId, next);
    return next;
  }

  private async waitForPeers() {
    const held = this.held;
    if (!held) return;
    await new Promise<void>((resolve) => {
      held.waiting.push(resolve);
      if (held.waiting.length >= held.count) {
        this.held = null;
        held.waiting.forEach((release) => release());
      }
    });
  }
}

/** TransactionService equivalente ao real, sobre o banco em memória. */
export function fakeTransactionService(db: FakeTablesDB) {
  return {
    async runInTransaction<T>(work: (ctx: { txId: string }) => Promise<T>) {
      const tx = await db.createTransaction();
      try {
        const result = await work({ txId: tx.$id });
        await db.updateTransaction({ transactionId: tx.$id, commit: true });
        return result;
      } catch (error) {
        await db
          .updateTransaction({ transactionId: tx.$id, rollback: true })
          .catch(() => undefined);
        throw error;
      }
    },
  };
}

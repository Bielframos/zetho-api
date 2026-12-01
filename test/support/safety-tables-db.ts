/**
 * TablesDB em memória para os testes de bloqueio e denúncia. Reproduz o que
 * esses fluxos dependem do Appwrite: 404 em leitura ausente, 409 em chave
 * repetida e os filtros usados (equal, notEqual, greaterThan, ordenação,
 * limit, cursor). Não prova o comportamento de uma instância real.
 */
export type SafetyRow = Record<string, any> & { $id: string };

type Parsed = { method: string; attribute?: string; values?: any[] };

const appwriteError = (code: number) =>
  Object.assign(new Error(code === 404 ? 'not found' : 'conflict'), { code });

export class SafetyTablesDB {
  tables = new Map<string, SafetyRow[]>();
  writes: Array<{ op: string; tableId: string; transactionId?: string }> = [];
  private clock = Date.parse('2026-11-01T00:00:00.000Z');

  seed(tableId: string, rows: SafetyRow[]) {
    this.tables.set(
      tableId,
      rows.map((row) => ({
        $createdAt: this.now(),
        $updatedAt: this.now(),
        ...row,
      })),
    );
    return this;
  }

  rows(tableId: string) {
    return this.tables.get(tableId) ?? [];
  }

  private now() {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  getRow = jest.fn(async ({ tableId, rowId }: any) => {
    const row = this.rows(tableId).find((item) => item.$id === rowId);
    if (!row) throw appwriteError(404);
    return { ...row };
  });

  createRow = jest.fn(async ({ tableId, rowId, data, transactionId }: any) => {
    const rows = this.rows(tableId);
    if (rows.some((item) => item.$id === rowId)) throw appwriteError(409);
    const row = {
      $createdAt: this.now(),
      $updatedAt: this.now(),
      ...data,
      $id: rowId,
    };
    this.tables.set(tableId, [...rows, row]);
    this.writes.push({ op: 'create', tableId, transactionId });
    return { ...row };
  });

  updateRow = jest.fn(async ({ tableId, rowId, data, transactionId }: any) => {
    const rows = this.rows(tableId);
    const index = rows.findIndex((item) => item.$id === rowId);
    if (index < 0) throw appwriteError(404);
    rows[index] = { ...rows[index], ...data, $updatedAt: this.now() };
    this.writes.push({ op: 'update', tableId, transactionId });
    return { ...rows[index] };
  });

  deleteRow = jest.fn(async ({ tableId, rowId, transactionId }: any) => {
    const rows = this.rows(tableId);
    const index = rows.findIndex((item) => item.$id === rowId);
    if (index < 0) throw appwriteError(404);
    rows.splice(index, 1);
    this.writes.push({ op: 'delete', tableId, transactionId });
  });

  listRows = jest.fn(async ({ tableId, queries = [] }: any) => {
    let rows = [...this.rows(tableId)];
    let limit = 25;
    let offset = 0;
    let cursor: string | undefined;
    for (const raw of queries as string[]) {
      const query = JSON.parse(raw) as Parsed;
      const attr = query.attribute ?? '';
      const values = query.values ?? [];
      switch (query.method) {
        case 'equal':
          rows = rows.filter((row) => values.includes(row[attr]));
          break;
        case 'notEqual':
          rows = rows.filter((row) => !values.includes(row[attr]));
          break;
        case 'greaterThan':
          rows = rows.filter((row) => row[attr] > values[0]);
          break;
        case 'isNull':
          rows = rows.filter((row) => row[attr] == null);
          break;
        case 'orderAsc':
          rows.sort((a, b) => String(a[attr]).localeCompare(String(b[attr])));
          break;
        case 'orderDesc':
          rows.sort((a, b) => String(b[attr]).localeCompare(String(a[attr])));
          break;
        case 'limit':
          limit = values[0];
          break;
        case 'offset':
          offset = values[0];
          break;
        case 'cursorAfter':
          cursor = values[0];
          break;
      }
    }
    const total = rows.length;
    if (cursor) {
      const index = rows.findIndex((row) => row.$id === cursor);
      rows = rows.slice(index + 1);
    }
    return {
      total,
      rows: rows.slice(offset, offset + limit).map((row) => ({ ...row })),
    };
  });
}

/** Transações executadas na hora, com um id por chamada. */
export const immediateTransactions = () => {
  let next = 0;
  return {
    runInTransaction: jest.fn(async (work: (ctx: { txId: string }) => any) =>
      work({ txId: `tx-${++next}` }),
    ),
  };
};

/** Cache em memória com a mesma interface usada pelos serviços. */
export const memoryCache = () => {
  const store = new Map<string, unknown>();
  return {
    store,
    get: jest.fn(async (key: string) => store.get(key)),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    del: jest.fn(async (key: string) => {
      store.delete(key);
    }),
  };
};

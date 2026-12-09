/**
 * Additive schema migration for the game diary (startedAt, finishedAt,
 * replays and the private z_entry_notes table). Dry-run unless --apply.
 * Run it again until it reports "ready" before deploying the API: the API
 * writes these columns on every status change.
 */
require('dotenv/config');
const schema = require('../appwrite.config.json');
const { Client, TablesDB } = require('node-appwrite');

const DATABASE_ID = 'app';
const ENTRY_TABLES = ['z_entries', 'z_entries_read'];
const ENTRY_COLUMNS = ['startedAt', 'finishedAt', 'replays'];
const NOTES_TABLE = 'z_entry_notes';
const apply = process.argv.includes('--apply');
const desired = (tableId) => schema.tables.find((table) => table.$id === tableId);

async function getTable(db, tableId) {
  try {
    return await db.getTable({ databaseId: DATABASE_ID, tableId });
  } catch (error) {
    if (error.code === 404) return null;
    throw error;
  }
}

async function createColumn(db, tableId, column) {
  const base = { databaseId: DATABASE_ID, tableId, key: column.key, required: column.required, array: false };
  if (column.type === 'datetime') return db.createDatetimeColumn(base);
  if (column.type === 'integer') return db.createIntegerColumn({ ...base, min: column.min, max: column.max });
  if (column.type === 'string') return db.createStringColumn({ ...base, size: column.size });
  throw new Error(`Unsupported column type ${column.type}`);
}

async function ensureColumns(db, tableId, keys) {
  const table = await getTable(db, tableId);
  if (!table) throw new Error(`${tableId} does not exist`);
  let ready = true;
  for (const key of keys) {
    const want = desired(tableId).columns.find((column) => column.key === key);
    const have = table.columns.find((column) => column.key === key);
    if (have) {
      if (have.type !== want.type || have.required !== want.required || have.array) throw new Error(`${tableId}.${key} exists with an incompatible schema`);
      if (have.status !== 'available') ready = false;
      continue;
    }
    ready = false;
    console.log(`${apply ? 'creating' : 'dry-run: would create'} optional ${want.type} ${tableId}.${key}`);
    if (apply) await createColumn(db, tableId, want);
  }
  return ready;
}

async function ensureNotesTable(db) {
  const want = desired(NOTES_TABLE);
  let table = await getTable(db, NOTES_TABLE);
  if (!table) {
    console.log(`${apply ? 'creating' : 'dry-run: would create'} private table ${NOTES_TABLE} (no client permissions)`);
    if (!apply) return false;
    table = await db.createTable({ databaseId: DATABASE_ID, tableId: NOTES_TABLE, name: want.name, permissions: [], rowSecurity: false, enabled: true });
  }
  if ((table.$permissions ?? []).length || table.rowSecurity) throw new Error(`${NOTES_TABLE} must not grant client permissions`);
  let ready = await ensureColumns(db, NOTES_TABLE, want.columns.map((column) => column.key));
  if (!ready) return false;
  table = await getTable(db, NOTES_TABLE);
  for (const index of want.indexes) {
    const have = table.indexes.find((item) => item.key === index.key);
    if (have) {
      if (have.status !== 'available') ready = false;
      continue;
    }
    ready = false;
    console.log(`${apply ? 'creating' : 'dry-run: would create'} index ${NOTES_TABLE}.${index.key}`);
    if (apply) await db.createIndex({ databaseId: DATABASE_ID, tableId: NOTES_TABLE, key: index.key, type: index.type, columns: index.columns, orders: index.orders });
  }
  return ready;
}

async function main() {
  const db = new TablesDB(new Client().setEndpoint(process.env.APPWRITE_ENDPOINT).setProject(process.env.APPWRITE_PROJECT).setKey(process.env.APPWRITE_API_KEY));
  let ready = true;
  for (const tableId of ENTRY_TABLES) ready = (await ensureColumns(db, tableId, ENTRY_COLUMNS)) && ready;
  ready = (await ensureNotesTable(db)) && ready;
  console.log(ready ? 'ready: diary schema available' : 'pending: run again to verify availability before deploying the API');
  if (!ready) process.exitCode = apply ? 0 : 2;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

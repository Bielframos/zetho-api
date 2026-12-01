#!/usr/bin/env node
/*
 * Aditivo: cria as colunas opcionais da rodada de comunidade e conteúdo.
 *   - ratings.containsSpoilers (boolean, padrão false): marcação de spoiler.
 *   - list_items.note (string 280): nota pessoal do dono por item da lista.
 * Sem --apply, só lê e mostra o plano. Nunca altera colunas existentes.
 */
const config = require('../appwrite.config.json');
const apply = process.argv.includes('--apply');
const endpoint = process.env.APPWRITE_ENDPOINT;
const project = process.env.APPWRITE_PROJECT;
const apiKey = process.env.APPWRITE_API_KEY;
if (!endpoint || !project || !apiKey) throw Error('Defina APPWRITE_ENDPOINT, APPWRITE_PROJECT e APPWRITE_API_KEY');

const TARGETS = [
  ['ratings', 'containsSpoilers'],
  ['list_items', 'note'],
];

function wantedColumn(tableId, key) {
  const column = config.tables
    .find((t) => t.$id === tableId)
    ?.columns.find((c) => c.key === key);
  if (!column) throw Error(`${tableId}.${key} ausente do appwrite.config.json`);
  if (column.required) throw Error(`${tableId}.${key} precisa ser opcional`);
  return column;
}

async function request(method, resource, body) {
  const res = await fetch(`${endpoint}${resource}`, {
    method,
    headers: { 'X-Appwrite-Project': project, 'X-Appwrite-Key': apiKey, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  return { status: res.status, ok: res.ok, json };
}

function creationBody(column) {
  if (column.type === 'boolean')
    return { key: column.key, required: false, array: false, default: column.default ?? null };
  if (column.type === 'string')
    return { key: column.key, size: column.size, required: false, array: !!column.array, default: column.default ?? null, encrypt: false };
  throw Error(`Tipo não suportado: ${column.type}`);
}

function compatible(found, wanted) {
  if (found.type !== wanted.type || found.required || !!found.array !== !!wanted.array) return false;
  return wanted.type !== 'string' || found.size === wanted.size;
}

async function waitAvailable(base, key) {
  for (let i = 0; i < 60; i++) {
    const r = await request('GET', `${base}/${key}`);
    if (r.json.status === 'available') return;
    if (['failed', 'stuck'].includes(r.json.status)) throw Error(`Coluna ${key} ${r.json.status}: ${r.json.error}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw Error(`Tempo esgotado aguardando ${key}`);
}

async function main() {
  console.log(`Instância: ${endpoint} (projeto ${project})`);
  for (const [tableId, key] of TARGETS) {
    const wanted = wantedColumn(tableId, key);
    const base = `/tablesdb/app/tables/${tableId}/columns`;
    const found = await request('GET', `${base}/${key}`);
    if (found.ok) {
      const same = compatible(found.json, wanted);
      console.log(`${tableId}.${key} já existe (status ${found.json.status}); ${same ? 'definição compatível.' : 'DEFINIÇÃO DIFERENTE, não vou alterar.'}`);
      if (!same) process.exitCode = 1;
      continue;
    }
    if (found.status !== 404) throw Error(`GET ${tableId}.${key}: ${found.status} ${found.json.message}`);
    console.log(`Plano: criar ${wanted.type} ${tableId}.${key} (opcional)`);
    if (!apply) continue;
    const created = await request('POST', `${base}/${wanted.type}`, creationBody(wanted));
    if (!created.ok) throw Error(`POST ${tableId}.${key}: ${created.status} ${created.json.message}`);
    await waitAvailable(base, key);
    console.log(`${tableId}.${key} criada e disponível.`);
  }
  if (!apply) console.log('Dry run: nada foi alterado. Use --apply para criar.');
}
main().catch((e) => { console.error(e.message); process.exitCode = 1; });

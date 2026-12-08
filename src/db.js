import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

mkdirSync(new URL('../data/', import.meta.url), { recursive: true });
export const db = new DatabaseSync(process.env.DB_PATH || fileURLToPath(new URL('../data/marksuite-agent.db', import.meta.url)));

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 3000;

  CREATE TABLE IF NOT EXISTS tenants (
    id   TEXT PRIMARY KEY,                -- empresa-cliente do MarkSuite
    name TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS users (
    phone     TEXT PRIMARY KEY,           -- WhatsApp normalizado (244...): identifica quem fala com o agente
    tenant_id TEXT NOT NULL,
    name      TEXT NOT NULL,
    role      TEXT NOT NULL,              -- DIRECTOR_GERAL | CFO | DIRECTOR_COMERCIAL | DIRECTOR_PROJECTOS | DIRECTOR_PESSOAS
    active    INTEGER NOT NULL DEFAULT 1
  );

  -- Todas as entidades de negocio (company, contact, item, invoice, receipt, journal, opportunity,
  -- project, decision, memory, notification, kpi). Isolamento por tenant_id, como no BelongsToTenant do Laravel.
  CREATE TABLE IF NOT EXISTS docs (
    kind       TEXT NOT NULL,
    tenant_id  TEXT NOT NULL,
    id         INTEGER NOT NULL,
    status     TEXT,
    ref        TEXT,
    created_at INTEGER NOT NULL,
    data       TEXT NOT NULL,             -- registo completo em JSON
    PRIMARY KEY (kind, tenant_id, id)
  );
  CREATE INDEX IF NOT EXISTS idx_docs_ref ON docs(kind, tenant_id, ref);

  CREATE TABLE IF NOT EXISTS counters (   -- numeracao sequencial imutavel (FT 2026/0001, RC..., LC-000001)
    tenant_id TEXT NOT NULL, key TEXT NOT NULL, next_seq INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (tenant_id, key)
  );

  CREATE TABLE IF NOT EXISTS settings (
    tenant_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT,
    PRIMARY KEY (tenant_id, key)
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id          TEXT PRIMARY KEY,         -- wa:<telefone>
    user_phone  TEXT,
    updated_at  INTEGER NOT NULL,
    history     TEXT NOT NULL             -- historico da conversa com o Gemini (JSON)
  );
`);

try { db.exec('ALTER TABLE sessions ADD COLUMN handoff INTEGER NOT NULL DEFAULT 0'); } catch { /* ja existe */ }

try { db.exec("ALTER TABLE sessions ADD COLUMN outbox TEXT NOT NULL DEFAULT '[]'"); } catch { /* ja existe */ }
// envios aceites pela Meta e ainda sem confirmacao de entrega (a falha pode chegar depois, pelo webhook)
db.exec('CREATE TABLE IF NOT EXISTS wa_sent (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, item TEXT NOT NULL, at INTEGER NOT NULL)');

// ---- transaccoes (aninhadas = sem efeito; so a mais externa abre BEGIN) ----
let depth = 0;
export function tx(fn) {
  if (depth > 0) return fn();
  db.exec('BEGIN');
  depth++;
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
  finally { depth--; }
}

// ---- armazem de documentos ----
const qList = db.prepare('SELECT data FROM docs WHERE kind = ? AND tenant_id = ? ORDER BY id');
const qGet = db.prepare('SELECT data FROM docs WHERE kind = ? AND tenant_id = ? AND id = ?');
const qPut = db.prepare(`INSERT INTO docs (kind, tenant_id, id, status, ref, created_at, data) VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(kind, tenant_id, id) DO UPDATE SET status=excluded.status, ref=excluded.ref, data=excluded.data`);
const qDel = db.prepare('DELETE FROM docs WHERE kind = ? AND tenant_id = ? AND id = ?');

export const list = (kind, t) => qList.all(kind, t).map((r) => JSON.parse(r.data));
export const get = (kind, t, id) => { const r = qGet.get(kind, t, Number(id)); return r ? JSON.parse(r.data) : undefined; };
export const del = (kind, t, id) => qDel.run(kind, t, Number(id));
export function put(kind, t, o, { status, ref } = {}) {
  if (!o.id) o.id = bump(t, 'id:' + kind);
  o.createdAt ??= Date.now();
  qPut.run(kind, t, o.id, status ?? o.status ?? null, ref ?? o.ref ?? null, o.createdAt, JSON.stringify(o));
  return o;
}

// ---- contadores ----
const qBumpI = db.prepare('INSERT OR IGNORE INTO counters (tenant_id, key, next_seq) VALUES (?, ?, 1)');
const qBumpU = db.prepare('UPDATE counters SET next_seq = next_seq + 1 WHERE tenant_id = ? AND key = ?');
const qBumpS = db.prepare('SELECT next_seq FROM counters WHERE tenant_id = ? AND key = ?');
export function bump(t, key) {
  return tx(() => { qBumpI.run(t, key); qBumpU.run(t, key); return qBumpS.get(t, key).next_seq - 1; });
}

// ---- definicoes por tenant ----
const qSetGet = db.prepare('SELECT value FROM settings WHERE tenant_id = ? AND key = ?');
const qSetPut = db.prepare(`INSERT INTO settings (tenant_id, key, value) VALUES (?, ?, ?)
  ON CONFLICT(tenant_id, key) DO UPDATE SET value = excluded.value`);
export const setting = (t, key, def = null) => qSetGet.get(t, key)?.value ?? def;
export const setSetting = (t, key, value) => qSetPut.run(t, key, String(value));

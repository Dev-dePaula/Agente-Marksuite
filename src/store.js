import { db } from './db.js';
import { normPhone } from './rules.js';

// SQLite é a fonte da verdade; o Map é cache em memória (carregado na partida, gravado a cada mudança).
const sessions = new Map();
export const PREFIX = 'wa:';

const qUser = db.prepare('SELECT phone, tenant_id AS tenant, name, role FROM users WHERE phone = ? AND active = 1');
const qTenant = db.prepare('SELECT name FROM tenants WHERE id = ?');
export const findUser = (phone) => { const p = normPhone(phone); return p ? qUser.get(p) : undefined; };
export const allUsers = () => db.prepare('SELECT phone, tenant_id AS tenant, name, role FROM users WHERE active = 1 ORDER BY phone').all();
export const tenantName = (id) => qTenant.get(id)?.name;
export const allTenants = () => db.prepare('SELECT id, name FROM tenants').all();

const putSession = db.prepare(`INSERT INTO sessions (id, user_phone, updated_at, history, handoff, outbox) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET user_phone=excluded.user_phone, updated_at=excluded.updated_at, history=excluded.history, handoff=excluded.handoff, outbox=excluded.outbox`);
export const saveSession = (s) => {
  for (const it of s.outbox) it.at ??= Date.now(); // idade do item: a fila descarta o que ficar velho demais
  putSession.run(s.id, s.user?.phone ?? null, Date.now(), JSON.stringify(s.history), s.handoff ? 1 : 0, JSON.stringify(s.outbox));
};

const mk = (id, history = [], handoff = false, outbox = []) => ({ id, history, outbox, turn: 0, confirm: new Map(), handoff, handoffAcked: handoff, user: findUser(id.startsWith(PREFIX) ? id.slice(PREFIX.length) : id) });

for (const r of db.prepare('SELECT * FROM sessions').all()) sessions.set(r.id, mk(r.id, JSON.parse(r.history), !!r.handoff, JSON.parse(r.outbox)));

export function getSession(id) {
  if (!sessions.has(id)) sessions.set(id, mk(id));
  const s = sessions.get(id);
  s.user = findUser(id.startsWith(PREFIX) ? id.slice(PREFIX.length) : id); // reflecte alterações de perfil/desactivação
  return s;
}
export const allSessions = () => [...sessions.values()];

// Fila de saída do WhatsApp: um item só sai da fila depois de enviado; falhas (na hora ou avisadas depois pela Meta) voltam a tentar.
import { db } from './db.js';
import { getSession, saveSession, PREFIX } from './store.js';

const MAX_AGE = 7 * 864e5;
const qAdd = db.prepare('INSERT OR REPLACE INTO wa_sent (id, session_id, item, at) VALUES (?, ?, ?, ?)');
const qGet = db.prepare('SELECT session_id, item FROM wa_sent WHERE id = ?');
const qDel = db.prepare('DELETE FROM wa_sent WHERE id = ?');
const qOld = db.prepare('DELETE FROM wa_sent WHERE at < ?');

function backoff(s) { // 1, 2, 4... minutos, até 1 hora
  s.fails = (s.fails || 0) + 1;
  s.retryAt = Date.now() + Math.min(60, 2 ** (s.fails - 1)) * 60_000;
}
/** O destinatário escreveu: a janela de 24 h abriu, tenta já. */
export function wake(s) { s.fails = 0; s.retryAt = 0; }

/** Envia por ordem o que está na fila. `send(to, item)` devolve a resposta da Meta. */
export async function flush(s, send) {
  if (s.flushing || (s.retryAt || 0) > Date.now()) return;
  s.flushing = true;
  try {
    while (s.outbox.length) {
      const item = s.outbox[0];
      if (item.at && Date.now() - item.at > MAX_AGE) console.error(`[WA] descartado (mais de 7 dias na fila) para ${s.id}`);
      else {
        item.at ??= Date.now();
        const res = await send(s.id.slice(PREFIX.length), item);
        const id = res?.messages?.[0]?.id;
        if (id) qAdd.run(id, s.id, JSON.stringify(item), Date.now());
      }
      const i = s.outbox.indexOf(item);
      if (i >= 0) s.outbox.splice(i, 1);
      saveSession(s);
    }
  } catch (e) {
    backoff(s);
    saveSession(s);
    console.error(`[WA] envio falhou para ${s.id}, fica na fila (${s.outbox.length}):`, e.message);
  } finally { s.flushing = false; }
}

/** Estado de entrega enviado pela Meta: "failed" devolve o item à fila; entregue/lido encerra. */
export function onStatus({ id, status }) {
  const row = qGet.get(id);
  qOld.run(Date.now() - MAX_AGE);
  if (!row || !['failed', 'delivered', 'read'].includes(status)) return;
  qDel.run(id);
  if (status !== 'failed') return;
  const s = getSession(row.session_id);
  s.outbox.push(JSON.parse(row.item));
  backoff(s);
  saveSession(s);
}

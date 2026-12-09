import { createHmac, timingSafeEqual } from 'node:crypto';
import { getSession, saveSession, allSessions, PREFIX } from './store.js';
import { handleMessage } from './agent.js';
import { waEnabled, sendText, waSend } from './wa-api.js';
import { kz } from './rules.js';
import { flush, wake, onStatus } from './delivery.js';

export { waEnabled };

// Converte um item da outbox (formato do simulador) em mensagem real de WhatsApp
async function deliver(to, it) {
    if (it.type === 'text') return sendText(to, it.text);
    else if (it.type === 'interactive') return waSend(to, { type: 'interactive', interactive: it.interactive });
    else if (it.type === 'document') {
      const d = it.doc;
      return sendText(to, `🧾 *${d.tipo} ${d.numero}*\n${d.cliente}${d.nif ? ' (NIF ' + d.nif + ')' : ''}\nSubtotal ${kz(d.subtotal)} · IVA ${kz(d.iva)}${d.retencao ? ' · Retenção ' + kz(d.retencao) : ''}\n*Total ${kz(d.total)}*\nVence ${d.vencimento} · ${d.estado}${d.link ? '\n' + d.link : ''}`);
    } else if (it.type === 'module') {
      const m = it.module;
      return sendText(to, `*${m.name}*\n${m.description}\n👍 ${m.pros.join(' · ')}${m.cons.length ? '\n👎 ' + m.cons.join(' · ') : ''}`);
    } else if (it.type === 'kpis') {
      const k = it.kpis;
      return sendText(to, `📊 *Painel*\nCaixa ${kz(k.cash)}\nReceita 30d ${kz(k.revenue30)} · Custos 30d ${kz(k.cost30)}\nA receber ${kz(k.receivableOpen)} (vencido ${kz(k.overdueTotal)}, ${k.overdueCount} doc.)\nPipeline ${kz(k.pipeline)}\nProjectos em risco ${k.projectsRisk} · Propostas paradas ${k.staleOpps} · Decisões pendentes ${k.pendingDecisions}`);
    }
}

function validSignature(req, raw) {
  const secret = process.env.WA_APP_SECRET;
  if (!secret) return false; // sem segredo configurado, recusa (nunca aceita sem validar)
  const sig = String(req.headers['x-hub-signature-256'] || '');
  const expected = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  const a = Buffer.from(sig), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// GET /webhook/whatsapp: verificação inicial feita pela Meta
export function verifyWebhook(url, res) {
  const ok = url.searchParams.get('hub.mode') === 'subscribe' && !!process.env.WA_VERIFY_TOKEN && url.searchParams.get('hub.verify_token') === process.env.WA_VERIFY_TOKEN;
  console.log(`[WA] verificação do webhook: ${ok ? 'OK' : 'RECUSADA (token diferente)'}`);
  res.writeHead(ok ? 200 : 403);
  res.end(ok ? url.searchParams.get('hub.challenge') : 'forbidden');
}

const seen = new Set(); // evita processar a mesma mensagem duas vezes (a Meta reenvia)
const busyN = new Map(); // mensagens em processamento por utilizador
const busy = (k) => (busyN.get(k) || 0) > 0;

// POST /webhook/whatsapp: mensagens e status de entrega
export function receiveWebhook(req, res, raw) {
  if (!validSignature(req, raw)) { console.log('[WA] POST recusado: assinatura inválida'); res.writeHead(401); return res.end('bad signature'); }
  res.writeHead(200); res.end('ok'); // responde rápido; processa depois
  let body; try { body = JSON.parse(raw); } catch { return; }
  for (const entry of body.entry ?? []) for (const ch of entry.changes ?? []) {
    const v = ch.value ?? {};
    for (const st of v.statuses ?? []) {
      console.log(`[WA] status ${st.status} para ${st.recipient_id}`, st.errors ? JSON.stringify(st.errors) : '');
      onStatus(st);
    }
    for (const m of v.messages ?? []) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      if (seen.size > 5000) seen.clear();
      processMessage(m).catch((e) => console.error('[WA] falha', e));
    }
  }
}

async function processMessage(m) {
  const from = m.from;
  // Toque num botão ou item de lista: o id diz a opção; o título serve de texto para o histórico
  const picked = m.type === 'interactive' ? (m.interactive?.button_reply || m.interactive?.list_reply) : null;
  if (m.type !== 'text' && !picked) {
    const msg = m.type === 'audio'
      ? 'Recebi o seu áudio 🙂 Ainda não consigo ouvir áudios por aqui. Pode escrever em poucas palavras o que precisa?'
      : ['image', 'document', 'video', 'sticker'].includes(m.type)
        ? 'Recebi o seu ficheiro 🙂 Por aqui só consigo ler texto. Pode escrever o que precisa?'
        : 'Por enquanto só entendo mensagens de texto 🙂 Escreva o que precisa.';
    return void (await sendText(from, msg));
  }
  busyN.set(from, (busyN.get(from) || 0) + 1);
  const s = getSession(PREFIX + from);
  wake(s);
  try {
    if (m.referral && !s.ad) s.ad = { headline: String(m.referral.headline || '').slice(0, 150), body: String(m.referral.body || '').slice(0, 300), url: m.referral.source_url || null, sourceId: m.referral.source_id || null };
    const reply = await handleMessage(s, picked ? String(picked.title || picked.id) : m.text.body, picked?.id);
    if (reply) s.outbox.unshift({ type: 'text', text: reply }); // texto primeiro, cartões depois
    saveSession(s);
  } finally { busyN.set(from, busyN.get(from) - 1); }
  if (!busy(from)) await flush(s, deliver);
}

// Mensagens assíncronas (rotinas, alertas) saem para o WhatsApp a cada 3s
export function startWhatsAppFlusher() {
  setInterval(async () => {
    if (!waEnabled()) return;
    for (const s of allSessions()) {
      if (!s.id.startsWith(PREFIX) || !s.outbox.length || s.pending > 0 || busy(s.id.slice(PREFIX.length))) continue;
      await flush(s, deliver);
    }
  }, 3000);
}

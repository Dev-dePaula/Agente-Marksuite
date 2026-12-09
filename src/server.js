import http from 'node:http';
import { readFileSync } from 'node:fs';
import { getSession, saveSession, allUsers, PREFIX } from './store.js';
import { handleMessage } from './agent.js';
import { verifyWebhook, receiveWebhook, startWhatsAppFlusher, waEnabled } from './whatsapp.js';
import { startScheduler } from './scheduler.js';
import { verifyDocToken } from './notify.js';
import { get } from './db.js';
import { seed, isEmpty } from './seed.js';
import { TYPES, kz } from './rules.js';
import { allowed } from './access.js';

// SEED_DEMO=0 (produção): não cria empresa nem utilizadores de demonstração, para nunca enviar WhatsApp a números fictícios
if (isEmpty()) {
  if (process.env.SEED_DEMO === '0') console.log('Banco vazio: modo produção (SEED_DEMO=0), sem dados de demonstração.');
  else { seed(); console.log('Banco vazio: dados de demonstração criados.'); }
}

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1'; // só este computador; o túnel liga-se por aqui
const pub = (f) => new URL('../public/' + f, import.meta.url);
const json = (res, data, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
const readRaw = (req) => new Promise((resolve) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => resolve(b)); });
const readBody = async (req) => { try { return JSON.parse((await readRaw(req)) || '{}'); } catch { return {}; } };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const drain = (s) => { const items = s.outbox.splice(0); if (items.length) saveSession(s); return items; };
// Ordem de entrega: texto do Mark Suite primeiro e, depois, os cartões (documento/painel) a que o texto se refere
export const orderItems = (items, reply) => [...(reply ? [{ type: 'text', text: reply }] : []), ...items]; // reply nulo = conversa já está com uma pessoa

// Página pública do documento (link enviado ao cliente): sem sessão, só com token assinado que inclui o tenant
function publicDoc(res, token) {
  const v = verifyDocToken(token);
  const i = v && get('invoice', v.tenant, v.id);
  if (!i || i.draft) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('Documento não encontrado ou ligação expirada.'); }
  const co = get('company', v.tenant, i.companyId);
  const rows = i.lines.map((l) => `<tr><td>${esc(l.description)}</td><td>${l.qty}</td><td>${kz(l.price)}</td><td>${l.ivaRate}%</td><td>${kz(l.net)}</td></tr>`).join('');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(i.docNumber)}</title>
<style>body{font:15px system-ui;max-width:720px;margin:24px auto;padding:0 16px;color:#222}table{width:100%;border-collapse:collapse}td,th{padding:6px;border-bottom:1px solid #ddd;text-align:left}.r{text-align:right}small{color:#777}</style>
<h2>${esc(TYPES[i.docType].n)} ${esc(i.docNumber)}</h2><p><b>${esc(co?.name)}</b> · NIF ${esc(co?.nif)}<br>Cliente: ${esc(i.counterparty)} ${i.clientNif ? '· NIF ' + esc(i.clientNif) : ''}<br>Emissão ${esc(i.issueDate)} · Vencimento ${esc(i.dueDate)}</p>
<table><tr><th>Descrição</th><th>Qtd</th><th>Preço</th><th>IVA</th><th>Líquido</th></tr>${rows}</table>
<p class="r">Subtotal ${kz(i.subtotal)}<br>IVA ${kz(i.ivaAmount)}${i.retAmount ? '<br>Retenção ' + kz(i.retAmount) : ''}<br><b>Total ${kz(i.grossTotal ?? i.amount)}</b><br>Pago ${kz(i.paidAmount)}</p>
${i.hash ? `<small>Hash: ${i.hash.slice(0, 4)}-${i.hash.slice(8, 9)}-${i.hash.slice(16, 17)}-${i.hash.slice(32, 33)} · Documento processado por programa não certificado pela AGT.</small>` : ''}`);
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  // De fora (túnel, rede) só webhooks e documentos assinados; o simulador não tem login e fica restrito a este computador
  if (!allowed(req, url.pathname)) { res.writeHead(404); return res.end('not found'); }
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(readFileSync(pub('index.html')));
    }
    if (req.method === 'GET' && url.pathname.startsWith('/d/')) return publicDoc(res, url.pathname.slice(3));
    if (url.pathname === '/api/users') return json(res, allUsers()); // só simulador: escolher com quem conversar
    if (req.method === 'POST' && url.pathname === '/api/message') {
      const { phone, text, ad, choice } = await readBody(req);
      if (!phone || !text) return json(res, { error: 'phone e text são obrigatórios' }, 400);
      const s = getSession(PREFIX + phone);
      if (ad?.headline && !s.ad) s.ad = { headline: String(ad.headline).slice(0, 150), body: String(ad.body || '').slice(0, 300) }; // simula Click-to-WhatsApp
      const reply = await handleMessage(s, String(text).slice(0, 2000), choice ? String(choice).slice(0, 200) : undefined);
      return json(res, { items: orderItems(drain(s), reply) });
    }
    if (url.pathname === '/api/poll') { // mensagens assíncronas (cobrança automática, alertas)
      const ps = getSession(PREFIX + (url.searchParams.get('phone') || ''));
      return json(res, { items: ps.pending > 0 ? [] : drain(ps) }); // espera o Mark Suite terminar a resposta
    }
    // Webhook WhatsApp Cloud API (Meta)
    if (url.pathname === '/webhook/whatsapp') {
      if (req.method === 'GET') return verifyWebhook(url, res);
      if (req.method === 'POST') return receiveWebhook(req, res, await readRaw(req));
    }
    res.writeHead(404);
    res.end('not found');
  } catch (e) {
    console.error(e);
    json(res, { error: e.message }, 500);
  }
}).listen(PORT, HOST, () => {
  console.log(`Mark Suite em http://localhost:${PORT}`);
  startScheduler();
  startWhatsAppFlusher();
  console.log(`WhatsApp: ${waEnabled() ? 'ativo' : 'desativado (faltam WA_TOKEN/WA_PHONE_NUMBER_ID); notificações a clientes ficam SIMULADAS em data/outbox.log'}`);
});

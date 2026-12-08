// Notificações de facturação aos CLIENTES do tenant (porta de Notify.php): emitida, a vencer, vencida, parcial, paga.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { list, get, put, setting, setSetting } from './db.js';
import { kz, normPhone, today, daysBetween, luandaHour, r2, PAY_TYPES } from './rules.js';
import { lateOf } from './billing.js';
import { sendText, waEnabled } from './wa-api.js';
import { sendEmail, logOutbox } from './mailer.js';

export const EVENTS = ['EMITIDA', 'A_VENCER', 'VENCIDA', 'PARCIAL', 'PAGA'];
const DEFAULT_ON = ['EMITIDA', 'A_VENCER', 'VENCIDA', 'PAGA'];
export const providers = () => ({ whatsapp: waEnabled(), email: false /* protótipo: e-mail sempre simulado */ });

export function config(t) {
  const ev = setting(t, 'notifyEvents');
  return {
    events: ev == null ? DEFAULT_ON : ev.split(',').filter((x) => EVENTS.includes(x)),
    dueDays: Math.min(30, Math.max(1, Number(setting(t, 'notifyDueDays', 3)) || 3)),
    whatsapp: setting(t, 'notifyWhatsapp', '1') !== '0', email: setting(t, 'notifyEmail', '1') !== '0',
  };
}
export function saveConfig(t, d) {
  if (d.events) setSetting(t, 'notifyEvents', d.events.filter((x) => EVENTS.includes(x)).join(','));
  if (d.dueDays !== undefined) setSetting(t, 'notifyDueDays', Math.min(30, Math.max(1, Number(d.dueDays) || 3)));
  if (d.whatsapp !== undefined) setSetting(t, 'notifyWhatsapp', d.whatsapp ? '1' : '0');
  if (d.email !== undefined) setSetting(t, 'notifyEmail', d.email ? '1' : '0');
  return config(t);
}

// ---- ligação pública assinada (inclui o tenant: a página pública não tem sessão) ----
const SECRET = () => (process.env.APP_SECRET || 'dev-secret-change-me') + ':doc-link';
const b64 = (s) => Buffer.from(s).toString('base64url');
export function docToken(t, id) {
  const p = b64(JSON.stringify({ i: id, t, x: Math.floor(Date.now() / 1000) + 180 * 86400 }));
  return p + '.' + createHmac('sha256', SECRET()).update(p).digest('base64url');
}
export function verifyDocToken(tok) {
  const [p, sig = ''] = String(tok).split('.');
  const exp = createHmac('sha256', SECRET()).update(p || '').digest('base64url');
  if (!p || sig.length !== exp.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return null;
  try {
    const d = JSON.parse(Buffer.from(p, 'base64url').toString());
    return d.x > Date.now() / 1000 ? { tenant: d.t, id: d.i } : null;
  } catch { return null; }
}
export const docLink = (t, id) => `${(process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '')}/d/${docToken(t, id)}`;

const br = (d) => `${String(d).slice(8, 10)}/${String(d).slice(5, 7)}/${String(d).slice(0, 4)}`;

export function buildMessage(event, inv, company, link, late = null) {
  const who = inv.counterparty, co = company.name, open = r2(inv.amount - inv.paidAmount), doc = inv.docNumber;
  const t = {
    EMITIDA: [`${co}: ${doc} emitida`, `Olá ${who}, a ${co} emitiu o documento ${doc} no valor de ${kz(inv.amount)}, com vencimento a ${br(inv.dueDate)}. Pode ver e imprimir aqui: ${link}`],
    A_VENCER: [`${co}: ${doc} vence em breve`, `Olá ${who}, lembramos que o documento ${doc} (${kz(open)} em aberto) vence a ${br(inv.dueDate)}. Ver documento: ${link}`],
    VENCIDA: [`${co}: ${doc} em atraso`, `Olá ${who}, o documento ${doc} (${kz(open)} em aberto) venceu a ${br(inv.dueDate)}. Pedimos que regularize o pagamento.`
      + (late && late.total > 0 ? ` Encargos por atraso até hoje (multa e juros de mora): ${kz(late.total)}.` : '') + ` Ver documento: ${link}. Se já pagou, desconsidere esta mensagem.`],
    PARCIAL: [`${co}: pagamento parcial de ${doc}`, `Olá ${who}, recebemos um pagamento parcial do documento ${doc}. Valor ainda em aberto: ${kz(open)}. Obrigado. ${link}`],
    PAGA: [`${co}: ${doc} paga — obrigado`, `Olá ${who}, confirmamos o pagamento do documento ${doc} (${kz(inv.amount)}). Obrigado pela preferência! Comprovativo: ${link}`],
  }[event];
  return { subject: t[0], text: t[1] };
}

/** Envia (ou regista como SIMULADA) a notificação pelos canais activos do cliente. Nunca lança erro. */
export async function invoice(t, invoiceId, event, { manual = false, channels = null } = {}) {
  const out = [];
  try {
    const cfg = config(t);
    if (!manual && !cfg.events.includes(event)) return out;
    const inv = get('invoice', t, invoiceId);
    if (!inv || inv.kind !== 'RECEBER' || inv.draft || inv.cancelledAt || !inv.contactId) return out;
    const c = get('contact', t, inv.contactId), company = get('company', t, inv.companyId);
    if (!c || !company) return out;
    const late = event === 'VENCIDA' ? lateOf(t, inv) : null;
    const msg = buildMessage(event, inv, company, docLink(t, inv.id), late);
    const want = (ch) => !channels || channels.includes(ch);
    const targets = [];
    const n = normPhone(c.whatsapp || c.phone);
    if (want('whatsapp') && cfg.whatsapp && c.notifyWhatsapp && n) targets.push(['whatsapp', n]);
    if (want('email') && cfg.email && c.notifyEmail && c.email) targets.push(['email', c.email]);
    for (const [ch, to] of targets) {
      const row = { invoiceId: inv.id, channel: ch, event, to, body: msg.text, manual, status: 'ENVIADA', error: null, sentAt: Date.now() };
      try {
        if (ch === 'whatsapp') {
          if (providers().whatsapp) await sendText(to, msg.text);
          else { row.status = 'SIMULADA'; logOutbox('whatsapp', to, msg.subject, msg.text); }
        } else { row.status = 'SIMULADA'; sendEmail(to, msg); }
      } catch (e) { row.status = 'FALHOU'; row.error = String(e.message).slice(0, 480); row.sentAt = null; }
      out.push(put('notification', t, row, { status: row.status, ref: String(inv.id) }));
    }
  } catch (e) { console.error('[notify]', e); }
  return out;
}

export const history = (t, invoiceId) => list('notification', t).filter((n) => !invoiceId || n.invoiceId === invoiceId).slice(-30).reverse();

/**
 * Lembretes de vencimento do tenant (rotina horária). Regras do original:
 *  - só entre 08h e 19h (hora de Luanda), salvo `force`;
 *  - vencida: até 4 avisos (em dias distintos), com pelo menos 7 dias entre eles;
 *  - a vencer: 1 aviso quando faltam <= dueDays dias.
 * Com dryRun apenas devolve o que SERIA enviado.
 */
export async function runDue(t, { force = false, dryRun = false } = {}) {
  const cfg = config(t), h = luandaHour();
  if (!force && (h < 8 || h >= 19)) return { skipped: 'fora do horário (08h–19h, hora de Luanda)' };
  const td = today(), plan = [];
  const open = list('invoice', t).filter((i) => i.kind === 'RECEBER' && !i.draft && !i.cancelledAt && !i.paidAt && i.contactId && PAY_TYPES.includes(i.docType));
  const notes = list('notification', t);
  for (const i of open) {
    const left = daysBetween(i.dueDate, td);
    const seen = (ev) => notes.filter((n) => n.invoiceId === i.id && n.event === ev);
    let event = null;
    if (left < 0 && cfg.events.includes('VENCIDA')) {
      const v = seen('VENCIDA');
      const days = new Set(v.map((n) => new Date(n.createdAt).toISOString().slice(0, 10)));
      const last = v.reduce((m, n) => Math.max(m, n.createdAt), 0);
      if (days.size < 4 && (!last || (Date.now() - last) / 864e5 >= 7)) event = 'VENCIDA';
    } else if (left >= 0 && left <= cfg.dueDays && cfg.events.includes('A_VENCER') && !seen('A_VENCER').length) event = 'A_VENCER';
    if (event) plan.push({ invoiceId: i.id, docNumber: i.docNumber, cliente: i.counterparty, evento: event, emAberto: r2(i.amount - i.paidAmount) });
  }
  if (dryRun) return { verificadas: open.length, aEnviar: plan };
  let sent = 0;
  for (const p of plan) sent += (await invoice(t, p.invoiceId, p.evento)).length;
  return { verificadas: open.length, enviadas: sent, detalhe: plan };
}

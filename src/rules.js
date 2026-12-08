// Regras de negócio puras do MarkSuite (porta de Fiscal.php, Rules.php, Perms.php e dos pesos do CrmController).
// Sem acesso a banco: tudo aqui é função determinística, fácil de testar.
import { createHash } from 'node:crypto';

export const fail = (message, code = 400) => { const e = new Error(message); e.code = code; throw e; };
export const r2 = (n) => Math.round((Number(n) + 1e-9) * 100) / 100;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const clamp = (v, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, num(v)));
export const kz = (n) => Number(n).toLocaleString('pt-PT', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' Kz';

// ---------- datas (sempre "dia inteiro" em UTC, como no original) ----------
export const today = () => new Date().toISOString().slice(0, 10);
const ms = (d) => Date.parse(String(d).slice(0, 10) + 'T00:00:00Z');
export const daysBetween = (a, b) => Math.round((ms(a) - ms(b)) / 864e5);
export const daysTo = (d) => daysBetween(d, today());
export const addDays = (d, n) => new Date(ms(d) + n * 864e5).toISOString().slice(0, 10);
export const luandaHour = () => (new Date().getUTCHours() + 1) % 24; // Africa/Luanda = UTC+1

// ---------- permissões: quem pode ESCREVER em cada módulo (todos os perfis leem tudo) ----------
export const ROLES = ['DIRECTOR_GERAL', 'CFO', 'DIRECTOR_COMERCIAL', 'DIRECTOR_PROJECTOS', 'DIRECTOR_PESSOAS'];
export const WRITE = {
  companies: ['DIRECTOR_GERAL'],
  opportunities: ['DIRECTOR_GERAL', 'DIRECTOR_COMERCIAL'],
  projects: ['DIRECTOR_GERAL', 'DIRECTOR_PROJECTOS'],
  invoices: ['DIRECTOR_GERAL', 'CFO'],
  billing: ['DIRECTOR_GERAL', 'CFO'],
  accounting: ['DIRECTOR_GERAL', 'CFO'],
  movements: ['DIRECTOR_GERAL', 'CFO'],
  decisions: ['DIRECTOR_GERAL'],
  settings: ['DIRECTOR_GERAL'],
  tasks: ROLES,
};
export const can = (module, role) => (WRITE[module] || []).includes(role);

// ---------- tipos de documento ----------
// fisc: documento fiscal; pay: gera dívida; autopaid: nasce paga; neg: valores negativos (NC)
export const TYPES = {
  FT: { n: 'Factura', fisc: true, pay: true },
  FR: { n: 'Factura-recibo', fisc: true, pay: false, autopaid: true },
  FA: { n: 'Factura de adiantamento', fisc: true, pay: true },
  ND: { n: 'Nota de débito', fisc: true, pay: true },
  AF: { n: 'Autofacturação', fisc: true, pay: true },
  FG: { n: 'Factura global', fisc: true, pay: true },
  NC: { n: 'Nota de crédito', fisc: true, pay: false, neg: true },
  PF: { n: 'Pró-forma', fisc: false, pay: false },
  GT: { n: 'Guia de transporte', fisc: false, pay: false },
  EN: { n: 'Nota de encomenda', fisc: false, pay: false },
};
export const PAY_TYPES = ['FT', 'FA', 'ND', 'AF', 'FG']; // geram dívida e levam cobrança
export const FIN_TYPES = ['FT', 'FR', 'FA', 'ND', 'AF', 'FG', 'FC'];
export const TERMS = ['Pronto pagamento', '15 dias', '30 dias', '45 dias', '60 dias', '90 dias'];
export const METHODS = ['transferencia', 'dinheiro', 'multicaixa', 'cheque'];

export const calcDue = (type, date, terms) => (['FR', 'GT'].includes(type) ? String(date).slice(0, 10) : addDays(date, parseInt(terms, 10) || 0));

/** Calcula um documento; devolve valores POSITIVOS (o sinal da NC fica em `sg`). */
export function calc({ lines, regime = 'geral', type = 'FT', gdiscPct = 0, retPct = 0, cativoPct = 0 }) {
  const g = clamp(gdiscPct), rt = clamp(retPct);
  let sum = 0, disc = 0, gd = 0, net = 0, tax = 0;
  const by = {}, rows = [];
  for (const l of lines) {
    const gross = r2(num(l.qty) * num(l.price));
    const dsc = r2(gross * num(l.discPct) / 100);
    const nl = r2(gross - dsc);
    const n = r2(nl * (1 - g / 100));
    const rate = regime === 'geral' ? num(l.ivaRate) : 0; // regimes simplificado/exclusão não liquidam IVA
    const t = r2(n * rate / 100);
    sum += gross; disc += dsc; gd += nl - n; net += n; tax += t;
    const k = String(rate);
    by[k] ??= { base: 0, tax: 0 };
    by[k].base = r2(by[k].base + n); by[k].tax = r2(by[k].tax + t);
    rows.push({ ...l, ivaRate: rate, gross, net: n, tax: t, total: r2(n + t) });
  }
  net = r2(net); tax = r2(tax);
  const ret = r2(net * rt / 100); // retenção na fonte
  const cp = TYPES[type]?.fisc ? clamp(cativoPct) : 0; // IVA cativo (cliente entidade pública/grande contribuinte)
  const cativo = r2(tax * cp / 100);
  const total = r2(net + tax - ret);
  return { rows, sum: r2(sum), disc: r2(disc), gdisc: r2(gd), net, tax, ret, total, by, cativo, cativoPct: cp, recv: r2(total - cativo), sg: TYPES[type]?.neg ? -1 : 1 };
}

// ---------- integridade: hash encadeado por empresa + tipo de documento ----------
export const signedText = (date, number, total, prevHash) =>
  [String(date).slice(0, 10), number, r2(total).toFixed(2), prevHash || '0'].join(';');
export const docHash = (date, number, total, prevHash) => createHash('sha256').update(signedText(date, number, total, prevHash)).digest('hex');

/** Devolve os números dos documentos (mesmo tipo) cuja ligação ou hash não confere. */
export function auditChain(docs) {
  const bad = []; let prev = null;
  for (const d of [...docs].sort((a, b) => a.eseq - b.eseq)) {
    const pe = prev ? prev.hash : '0';
    if (d.prevHash !== pe || d.hash !== docHash(d.issueDate, d.docNumber, d.grossTotal ?? d.amount, pe)) bad.push(d.docNumber);
    prev = d;
  }
  return bad;
}

// ---------- encargos por atraso (multa + juros de mora) ----------
export function lateCharges({ open = 0, dueDate, feePct = 0, monthlyPct = 0, graceDays = 0, today: t = today() }) {
  const days = daysBetween(t, dueDate);
  const base = Math.max(0, num(open));
  if (days <= Math.max(0, graceDays) || base <= 0 || (!feePct && !monthlyPct)) return { days: Math.max(0, days), base, fee: 0, interest: 0, total: 0 };
  const fee = r2(base * feePct / 100), interest = r2(base * monthlyPct / 100 * days / 30);
  return { days, base, fee, interest, total: r2(fee + interest) };
}

// ---------- calendário fiscal (Angola) ----------
const weekend = (iso) => [0, 6].includes(new Date(ms(iso)).getUTCDay());
export function workDays(a, b) {
  let n = 0, d = a;
  while (ms(d) < ms(b)) { d = addDays(d, 1); if (!weekend(d)) n++; }
  return n;
}
export function lastWorkingDay(y, m1) {
  let d = new Date(Date.UTC(y, m1, 0)).toISOString().slice(0, 10); // dia 0 do mês seguinte = último dia de m1
  while (weekend(d)) d = addDays(d, -1);
  return d;
}
export function deadlines(ts = today()) {
  const y = +ts.slice(0, 4), m = +ts.slice(5, 7);
  let iva = lastWorkingDay(y, m);
  if (iva < ts) iva = lastWorkingDay(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1);
  let saft = `${y}-04-10`; if (saft < ts) saft = `${y + 1}-04-10`;
  let inv = `${y}-02-15`; if (inv < ts) inv = `${y + 1}-02-15`;
  return [
    { id: 'iva', titulo: 'Declaração periódica do IVA (Modelo 7)', data: iva, nota: 'Operações do mês anterior · Código do IVA, art. 44.º' },
    { id: 'einv', titulo: 'Facturação electrónica obrigatória', data: '2027-01-01', nota: 'Regimes Geral e Simplificado · Dec. Pres. 71/25' },
    { id: 'inv', titulo: 'Ficheiro de inventário (SAF-T)', data: inv, nota: 'Até 15 de Fevereiro · art. 24.º' },
    { id: 'saft', titulo: 'SAF-T de contabilidade', data: saft, nota: 'Até 10 de Abril · art. 24.º' },
  ].filter((x) => x.data >= ts).sort((a, b) => a.data.localeCompare(b.data)).map((x) => ({ ...x, dias: daysBetween(x.data, ts) }));
}

// ---------- identificadores ----------
/** Só valida o FORMATO: NIF de empresa (10 dígitos) ou BI de pessoa singular (9 dígitos + 2 letras + 3 dígitos). */
export function nifType(raw) {
  const d = String(raw || '').toUpperCase().replace(/[\s.-]/g, '');
  if (/^\d{10}$/.test(d)) return 'NIF';
  if (/^\d{9}[A-Z]{2}\d{3}$/.test(d)) return 'BI';
  return null;
}
export const normNif = (raw) => String(raw || '').toUpperCase().replace(/[\s.-]/g, '');

export function normPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 9 && d[0] === '9') d = '244' + d; // telemóvel angolano sem indicativo
  return /^\d{11,15}$/.test(d) ? d : null;
}

// ---------- regras de gestão calculadas (Rules.php) ----------
export const DEFAULTS = { prop: 5, risk: 60, cob: 5, health: 75, openingCash: 0, ivaRate: 14, indRate: 25, lateFeePct: 0, lateInterestMonthly: 0, lateGraceDays: 0, notifyDueDays: 3 };

export function projectRisk(p) {
  if (p.completedAt || p.progress >= 100) return 0;
  const total = Math.max(1, daysBetween(p.dueDate, p.startDate));
  const elapsed = Math.min(total, Math.max(0, daysBetween(today(), p.startDate)));
  const gap = Math.max(0, (elapsed / total) * 100 - p.progress);
  const left = daysTo(p.dueDate);
  let r = gap * 1.5 + (p.delayedDeps || 0) * 10;
  if (left < 0) r = Math.max(r, 90 + Math.min(7, -left / 5));
  else if (left <= 14 && p.progress < 70) r += 15;
  return Math.round(Math.max(0, Math.min(97, r)));
}
export function projectStatus(p, threshold) {
  if (p.completedAt || p.progress >= 100) return 'Concluído';
  if (daysTo(p.dueDate) < 0) return 'Atrasado';
  return projectRisk(p) >= threshold ? 'Em risco' : 'No prazo';
}
export const withProjectMeta = (p, cfg) => ({ ...p, risco: projectRisk(p), estado: projectStatus(p, cfg.risk), diasRestantes: daysTo(p.dueDate) });

/** Vista de uma factura: dias para vencer, atraso e estado. */
export function invoiceView(i) {
  const d = daysTo(i.dueDate);
  const base = { ...i, daysToDue: d, overdueDays: d < 0 ? -d : 0 };
  if (i.draft) return { ...base, estado: 'Rascunho' };
  if (i.cancelledAt) return { ...base, estado: 'Anulada' };
  if (!(TYPES[i.docType]?.pay)) return { ...base, estado: i.docType === 'FR' ? 'Paga' : 'Emitido' };
  return { ...base, estado: i.paidAt ? 'Paga' : d < 0 ? 'Vencida' : (i.paidAmount > 0 ? 'Parcial' : 'A vencer'), emAberto: r2(i.amount - i.paidAmount) };
}

// ---------- CRM: pontuações (pesos do original) ----------
export const STAGES = ['LEADS', 'QUALIFICACAO', 'PROPOSTA', 'NEGOCIACAO', 'FECHO'];
const AW = { aCap: 25, aCoh: 20, aProof: 20, aDigital: 20, aConv: 15 }; // lacunas (AGS)
const PW = { sPain: 25, sAccess: 20, sTiming: 20, sBudget: 15, sFit: 10, sMeeting: 10 }; // prioridade
export function oppScores(o) {
  let pri = 0, gap = 0;
  for (const [k, w] of Object.entries(PW)) pri += w * (o[k] ?? 0) / 10;
  for (const [k, w] of Object.entries(AW)) gap += w * (o[k] ?? 0) / 10;
  return { prioridade: Math.round(pri), ags: 100 - Math.round(gap) };
}

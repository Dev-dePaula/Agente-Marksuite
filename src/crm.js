// CRM, decisões + memória corporativa e projectos (porta de CrmController / StrategyController / OpsController).
import { list, get, put, setting, setSetting, tx } from './db.js';
import { fail, today, daysTo, STAGES, oppScores, withProjectMeta, DEFAULTS, r2 } from './rules.js';

export const AREAS = ['COMERCIAL', 'FINANCEIRO', 'PROJECTOS', 'PESSOAS', 'OPERACOES', 'DIRECCAO'];

// ---------- definições de gestão ----------
export function settings(t) {
  const n = (k) => Number(setting(t, k, DEFAULTS[k]));
  return { prop: n('prop'), risk: n('risk'), cob: n('cob'), health: n('health'), openingCash: n('openingCash') };
}
const LIMITS = { prop: [1, 90], risk: [0, 100], cob: [0, 90], health: [0, 100] };
export function saveSettings(t, d) {
  for (const [k, v] of Object.entries(d)) {
    if (k === 'openingCash') { if (!Number.isFinite(Number(v))) fail('openingCash tem de ser numérico.', 422); setSetting(t, k, Number(v)); continue; }
    const lim = LIMITS[k]; if (!lim) continue;
    if (!Number.isInteger(Number(v)) || v < lim[0] || v > lim[1]) fail(`${k} tem de ser um inteiro entre ${lim[0]} e ${lim[1]}.`, 422);
    setSetting(t, k, v);
  }
  return settings(t);
}

// ---------- oportunidades ----------
const out = (o) => ({ ...o, ...oppScores(o) });
export const openOpps = (t) => list('opportunity', t).filter((o) => o.outcome === 'ABERTA').map(out).sort((a, b) => b.id - a.id);
export const getOpp = (t, id) => get('opportunity', t, id) || fail('Oportunidade não encontrada.', 404);

export function funnel(t, companyId) {
  const all = list('opportunity', t).filter((o) => !companyId || o.companyId === companyId);
  const n = (f) => all.filter(f).length;
  const f = [
    ['Contactados', n((o) => o.firstContact)], ['Responderam', n((o) => o.replied)], ['Reuniões', n((o) => o.meetingAt)], ['Diagnósticos', n((o) => o.diagnosedAt)],
    ['Propostas', n((o) => ['PROPOSTA', 'NEGOCIACAO', 'FECHO'].includes(o.stage) || o.outcome === 'GANHA')], ['Contratos', n((o) => o.outcome === 'GANHA')],
  ];
  const meta = ['10', '10', '6', '4', '2–3', '1–2'];
  return f.map(([label, count], i) => ({ etapa: label, total: count, meta: meta[i], conversaoPct: i && f[i - 1][1] ? Math.round(count / f[i - 1][1] * 100) : null }));
}

export function saveOpp(t, d, id = null) {
  const prev = id ? getOpp(t, id) : null;
  const o = { ...prev, ...d };
  if (!prev) {
    if (!o.client || !o.title) fail('Indique o cliente e o título da oportunidade.', 422);
    if (!(Number(o.value) >= 0)) fail('Valor da oportunidade inválido.', 422);
    Object.assign(o, { outcome: 'ABERTA', stage: o.stage || 'LEADS', probability: o.probability ?? 10, lastContact: o.lastContact || today(), infoLevel: o.infoLevel ?? 0 });
  }
  if (!STAGES.includes(o.stage)) fail(`Fase inválida. Use: ${STAGES.join(', ')}.`, 422);
  for (const k of ['probability']) if (!(o[k] >= 0 && o[k] <= 100)) fail('Probabilidade entre 0 e 100.', 422);
  for (const k of ['sPain', 'sAccess', 'sTiming', 'sBudget', 'sFit', 'sMeeting', 'aCap', 'aCoh', 'aProof', 'aDigital', 'aConv'])
    if (o[k] !== undefined && !(o[k] >= 0 && o[k] <= 10)) fail(`${k} entre 0 e 10.`, 422);
  return out(put('opportunity', t, o, { status: o.outcome }));
}

/** Avança de fase (+15 pts de probabilidade, máx. 95); em FECHO marca como ganha e regista na memória corporativa. */
export function advance(ctx, id) {
  const { t, user } = ctx;
  return tx(() => {
    const o = getOpp(t, id);
    if (o.outcome !== 'ABERTA') fail('Oportunidade não encontrada ou já fechada.', 404);
    const i = STAGES.indexOf(o.stage);
    if (i < STAGES.length - 1) { Object.assign(o, { stage: STAGES[i + 1], probability: Math.min(95, o.probability + 15), lastContact: today() }); return out(put('opportunity', t, o)); }
    Object.assign(o, { outcome: 'GANHA', closedAt: today(), probability: 100 });
    put('opportunity', t, o, { status: 'GANHA' });
    put('memory', t, { title: `Fecho de contrato — ${o.client}`, context: o.title, responsible: user.name, approvedBy: user.name, date: today(),
      reason: 'Oportunidade ganha no pipeline.', expected: `Receita de ${o.value} AOA`, area: 'COMERCIAL', outcome: 'EM_AVALIACAO' });
    return out(o);
  });
}

export function lose(ctx, id) {
  const o = getOpp(ctx.t, id);
  if (o.outcome !== 'ABERTA') fail('Oportunidade já fechada.', 409);
  Object.assign(o, { outcome: 'PERDIDA', closedAt: today() });
  return out(put('opportunity', ctx.t, o, { status: 'PERDIDA' }));
}

/** Propostas paradas: em PROPOSTA/NEGOCIACAO sem contacto há >= `prop` dias. */
export const staleOpps = (t) => {
  const cfg = settings(t);
  return openOpps(t).filter((o) => ['PROPOSTA', 'NEGOCIACAO'].includes(o.stage) && -daysTo(o.lastContact) >= cfg.prop);
};

// ---------- decisões + memória ----------
export const pendingDecisions = (t) => list('decision', t).filter((d) => d.status === 'PENDENTE').sort((a, b) => (b.amount ?? -1) - (a.amount ?? -1) || a.id - b.id);

export function saveDecision(t, d) {
  if (!d.title || !d.subtitle || !d.context) fail('Indique título, subtítulo e contexto.', 422);
  if (!AREAS.includes(d.area)) fail(`Área inválida. Use: ${AREAS.join(', ')}.`, 422);
  if (d.amount != null && !(Number(d.amount) >= 0)) fail('Valor inválido.', 422);
  return put('decision', t, { ...d, status: 'PENDENTE' }, { status: 'PENDENTE' });
}

/** Aprovar/recusar exige justificação (fica na memória corporativa); adiar empurra 1 dia. */
export function decide(ctx, id, action, justification) {
  const { t, user } = ctx;
  return tx(() => {
    const dec = get('decision', t, id);
    if (!dec || dec.status !== 'PENDENTE') fail('Decisão não encontrada ou já decidida.', 404);
    if (action === 'postpone') { dec.postponedUntil = Date.now() + 864e5; return put('decision', t, dec); }
    if (!['approve', 'reject'].includes(action)) fail('Acção inválida (approve, reject, postpone).', 422);
    const just = String(justification || '').trim();
    if (!just) fail('Indique a justificação — fica registada na Corporate Memory.', 400);
    const ok = action === 'approve';
    Object.assign(dec, { status: ok ? 'APROVADA' : 'RECUSADA', decidedBy: user.name, decidedAt: Date.now(), justification: just });
    put('decision', t, dec, { status: dec.status });
    put('memory', t, { title: `${dec.title} — ${dec.subtitle}`, context: dec.context, responsible: user.name, approvedBy: user.name, date: today(), reason: just,
      expected: ok ? 'Impacto positivo esperado no trimestre' : 'Evitar exposição desnecessária', area: dec.area, decisionId: dec.id, outcome: 'EM_AVALIACAO' });
    return dec;
  });
}

export function memory(t) {
  const rows = list('memory', t).sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  return { total: rows.length, medidas: rows.filter((r) => r.outcome !== 'EM_AVALIACAO').length, acima: rows.filter((r) => r.outcome === 'ACIMA').length,
    emAvaliacao: rows.filter((r) => r.outcome === 'EM_AVALIACAO').length, itens: rows.slice(0, 15) };
}

// ---------- projectos ----------
export const projects = (t) => { const cfg = settings(t); return list('project', t).map((p) => withProjectMeta(p, cfg)).sort((a, b) => a.dueDate.localeCompare(b.dueDate)); };

export function saveProject(ctx, d, id = null) {
  const { t } = ctx;
  const prev = id ? (get('project', t, id) || fail('Projecto não encontrado.', 404)) : null;
  const p = { ...prev, ...d };
  if (!prev && (!p.name || !p.startDate || !p.dueDate)) fail('Indique nome, data de início e prazo.', 422);
  if (p.dueDate < p.startDate) fail('O prazo não pode ser anterior ao início.', 400);
  if (p.progress !== undefined && !(Number.isInteger(p.progress) && p.progress >= 0 && p.progress <= 100)) fail('Progresso entre 0 e 100.', 422);
  p.progress ??= 0; p.delayedDeps ??= 0;
  if (d.progress !== undefined) p.completedAt = p.progress === 100 ? today() : null; // 100% conclui; recuar reabre
  return withProjectMeta(put('project', t, p), settings(t));
}

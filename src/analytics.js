// Central de Análise: KPIs diários, comparação entre períodos e alertas (porta de Analytics.php + Snapshot.php, nível Grupo).
import { list, put } from './db.js';
import { r2, today, addDays, invoiceView, FIN_TYPES, kz } from './rules.js';
import { summary, flow } from './accounting.js';
import { settings, openOpps, staleOpps, pendingDecisions, projects } from './crm.js';

/** good: 'up' (subir é bom), 'down' (descer é bom), null (neutro). */
export const KPIS = {
  cash: { label: 'Caixa', unit: 'AOA', good: 'up' },
  revenue30: { label: 'Receita (30 dias)', unit: 'AOA', good: 'up' },
  cost30: { label: 'Custos (30 dias)', unit: 'AOA', good: 'down' },
  pipeline: { label: 'Pipeline aberto', unit: 'AOA', good: 'up' },
  receivableOpen: { label: 'A receber (em aberto)', unit: 'AOA', good: null },
  overdueTotal: { label: 'Cobrança vencida', unit: 'AOA', good: 'down' },
  overdueCount: { label: 'Documentos vencidos', unit: 'n', good: 'down' },
  projectsRisk: { label: 'Projectos em risco', unit: 'n', good: 'down' },
  staleOpps: { label: 'Propostas paradas', unit: 'n', good: 'down' },
  pendingDecisions: { label: 'Decisões pendentes', unit: 'n', good: 'down' },
};

export function receivables(t) {
  return list('invoice', t).filter((i) => i.kind === 'RECEBER' && !i.draft && !i.cancelledAt && FIN_TYPES.includes(i.docType) && i.docType !== 'NC')
    .map(invoiceView).filter((i) => i.emAberto > 0);
}

export function computeKpis(t) {
  const rec = receivables(t), od = rec.filter((i) => i.overdueDays > 0), f = flow(t, 30);
  return {
    cash: summary(t).saldoCaixaBancos, revenue30: f.receita, cost30: f.custo,
    pipeline: r2(openOpps(t).reduce((s, o) => s + Number(o.value || 0), 0)),
    receivableOpen: r2(rec.reduce((s, i) => s + i.emAberto, 0)), overdueTotal: r2(od.reduce((s, i) => s + i.emAberto, 0)), overdueCount: od.length,
    projectsRisk: projects(t).filter((p) => ['Em risco', 'Atrasado'].includes(p.estado)).length,
    staleOpps: staleOpps(t).length, pendingDecisions: pendingDecisions(t).length,
  };
}

/** Grava (ou actualiza) o retrato de hoje; é o que alimenta as comparações. */
export function captureToday(t) {
  const day = today(), prev = list('kpi', t).find((k) => k.date === day);
  return put('kpi', t, { ...prev, date: day, values: computeKpis(t) }, { ref: day });
}

const fmt = (v, unit) => (unit === 'AOA' ? kz(v) : unit === '%' || unit === 'pts' ? `${Math.round(v)}${unit === '%' ? '%' : ' pts'}` : String(Math.round(v)));

/** Compara hoje com o retrato mais próximo de `days` atrás. null se ainda não há histórico. */
export function view(t, key, days) {
  const cur = computeKpis(t)[key], meta = KPIS[key];
  const target = addDays(today(), -days);
  const prevSnap = list('kpi', t).filter((k) => k.date <= target).sort((a, b) => b.date.localeCompare(a.date))[0];
  const previous = prevSnap?.values?.[key] ?? null;
  if (previous === null) return { ...meta, key, current: cur, previous: null, delta: null, deltaPct: null, status: 'sem histórico' };
  const delta = r2(cur - previous), deltaPct = previous !== 0 ? r2(delta / Math.abs(previous) * 100) : null;
  const status = !delta || !meta.good ? 'neutro' : (meta.good === 'up') === (delta > 0) ? 'melhor' : 'pior';
  return { ...meta, key, current: cur, previous, delta, deltaPct, status };
}

/** Alertas de variação adversa. Limiar % configurável (analyticsDelta, defeito 20). Alta ≥ 2× limiar. */
export function alerts(t, days = 30, thr = 20) {
  const out = [];
  for (const key of Object.keys(KPIS)) {
    const v = view(t, key, days);
    if (v.previous === null || v.status !== 'pior') continue;
    const abs = Math.abs(v.delta), unit = v.unit;
    let level;
    if (unit === 'n') {
      if (abs < 1) continue;
      const p = v.previous === 0 ? Infinity : abs / Math.abs(v.previous) * 100;
      if (p < thr) continue;
      level = p !== Infinity && p >= thr * 2 ? 'Alta' : 'Média';
    } else if (v.previous === 0) level = 'Média';
    else { const p = abs / Math.abs(v.previous) * 100; if (p < thr) continue; level = p >= thr * 2 ? 'Alta' : 'Média'; }
    const verb = v.delta > 0 ? 'subiu' : 'desceu';
    out.push({ nivel: level, kpi: key, texto: `${v.label} ${verb} ${v.deltaPct !== null ? Math.round(Math.abs(v.deltaPct)) + '%' : fmt(abs, unit)} em ${days} dias (${fmt(v.previous, unit)} → ${fmt(v.current, unit)})`, deltaPct: v.deltaPct });
  }
  const cash = computeKpis(t).cash;
  if (cash < 0) out.unshift({ nivel: 'Alta', kpi: 'cash', texto: `Caixa negativo: ${fmt(cash, 'AOA')}`, deltaPct: null });
  const rank = { Alta: 0, Média: 1 };
  return out.sort((a, b) => rank[a.nivel] - rank[b.nivel] || Math.abs(b.deltaPct ?? 1e9) - Math.abs(a.deltaPct ?? 1e9)).slice(0, 30);
}

/** Painel do "Centro de Comando": KPIs de hoje + comparação a 30 dias + contagens. */
export function dashboard(t) {
  const k = computeKpis(t), cfg = settings(t);
  const cmp = {};
  for (const key of ['cash', 'revenue30', 'overdueTotal']) { const v = view(t, key, 30); cmp[key] = v.previous === null ? null : { anterior: v.previous, variacaoPct: v.deltaPct, estado: v.status }; }
  return { kpis: k, comparacao30dias: cmp, limiares: { propostaParadaDias: cfg.prop, riscoProjecto: cfg.risk, cobrancaDias: cfg.cob } };
}

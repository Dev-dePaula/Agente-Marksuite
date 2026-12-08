// Contabilidade por partidas dobradas (porta de Accounting.php). Lançamentos ficam em docs(kind='journal').
import { list, get, put, bump, setting, tx } from './db.js';
import { r2, fail, today, addDays, DEFAULTS } from './rules.js';

export const ACC = {
  CAIXA: '1.1.1', BANCOS: '1.1.2', CLIENTES: '1.1.3', IVA_DEDUTIVEL: '1.1.4', RETENCOES: '1.1.5',
  FORNECEDORES: '2.1.1', IVA_LIQUIDADO: '2.1.2', IMP_INDUSTRIAL_PAGAR: '2.1.3', ADIANTAMENTOS: '2.1.4',
  RECEITA: '4.1', JUROS: '4.2', DESPESA: '5.1', IMP_INDUSTRIAL: '5.2',
};

// [código, nome, classe, sintética?]
export const CHART = [
  ['1', 'ATIVO', 'ATIVO', true], ['1.1', 'Ativo Circulante', 'ATIVO', true],
  ['1.1.1', 'Caixa', 'ATIVO'], ['1.1.2', 'Bancos', 'ATIVO'], ['1.1.3', 'Clientes / Contas a Receber', 'ATIVO'],
  ['1.1.4', 'IVA Dedutível', 'ATIVO'], ['1.1.5', 'Retenções na fonte a recuperar', 'ATIVO'],
  ['2', 'PASSIVO', 'PASSIVO', true], ['2.1', 'Passivo Circulante', 'PASSIVO', true],
  ['2.1.1', 'Fornecedores / Contas a Pagar', 'PASSIVO'], ['2.1.2', 'IVA Liquidado (a Pagar)', 'PASSIVO'],
  ['2.1.3', 'Imposto Industrial a Pagar', 'PASSIVO'], ['2.1.4', 'Adiantamentos de Clientes', 'PASSIVO'],
  ['3', 'PATRIMÓNIO LÍQUIDO', 'PATRIMONIO', true], ['3.1', 'Capital Social', 'PATRIMONIO'], ['3.2', 'Resultados Acumulados', 'PATRIMONIO'],
  ['4', 'RECEITAS', 'RECEITA', true], ['4.1', 'Receita de Vendas/Serviços', 'RECEITA'], ['4.2', 'Juros de Mora e Multas', 'RECEITA'],
  ['5', 'DESPESAS', 'DESPESA', true], ['5.1', 'Despesas Operacionais', 'DESPESA'], ['5.2', 'Imposto Industrial', 'DESPESA'],
];
const BY_CODE = Object.fromEntries(CHART.map(([code, name, cls, syn]) => [code, { code, name, class: cls, synthetic: !!syn }]));

export const taxSettings = (t) => ({
  ivaRate: Number(setting(t, 'ivaRate', DEFAULTS.ivaRate)), indRate: Number(setting(t, 'indRate', DEFAULTS.indRate)),
});

/** Numeração sequencial imutável: FT 2026/0001, RC 2026/0001, LC-000001. */
export function nextDocNumber(t, type, date = today(), serie = null) {
  const year = type === 'LC' ? '' : String(serie || String(date).slice(0, 4));
  const seq = bump(t, type + year);
  return type === 'LC' ? 'LC-' + String(seq).padStart(6, '0') : `${type} ${year}/${String(seq).padStart(4, '0')}`;
}

/** Lança um registo: rejeita desequilibrados, linhas com débito E crédito e contas sintéticas. */
export function postEntry(t, o) {
  const clean = o.lines.map((l) => ({ code: l.code, memo: l.memo ?? null, debit: r2(l.debit ?? 0), credit: r2(l.credit ?? 0) })).filter((l) => l.debit || l.credit);
  if (clean.length < 2) fail('Um lançamento precisa de pelo menos 2 linhas.', 422);
  let td = 0, tc = 0;
  for (const l of clean) {
    if (l.debit < 0 || l.credit < 0) fail('Débito/crédito não podem ser negativos.', 422);
    if (l.debit > 0 && l.credit > 0) fail('Cada linha deve ter débito OU crédito.', 422);
    const a = BY_CODE[l.code];
    if (!a) fail(`Conta inexistente: ${l.code}.`, 422);
    if (a.synthetic) fail(`A conta ${l.code} é sintética; lance numa conta analítica.`, 422);
    td += l.debit; tc += l.credit;
  }
  if (r2(td) !== r2(tc)) fail(`Lançamento desequilibrado: débito ${r2(td)} ≠ crédito ${r2(tc)}.`, 422);
  return put('journal', t, {
    docNumber: nextDocNumber(t, 'LC'), companyId: o.companyId, date: String(o.date || today()).slice(0, 10), description: o.description,
    source: o.source || 'manual', sourceType: o.sourceType || null, sourceId: o.sourceId ?? null, createdBy: o.user,
    reversed: false, reversedOfId: null, lines: clean,
  });
}

export function reverseEntry(t, id, user) {
  return tx(() => {
    const e = get('journal', t, id) || fail('Lançamento não encontrado.', 404);
    if (e.reversed || e.reversedOfId) fail('Lançamento já estornado ou é um estorno.', 409);
    const rev = put('journal', t, {
      docNumber: nextDocNumber(t, 'LC'), companyId: e.companyId, date: today(), description: `Estorno de ${e.docNumber} — ${e.description}`,
      source: e.source, sourceType: e.sourceType, sourceId: e.sourceId, createdBy: user, reversed: false, reversedOfId: e.id,
      lines: e.lines.map((l) => ({ code: l.code, memo: l.memo, debit: l.credit, credit: l.debit })),
    });
    e.reversed = true; put('journal', t, e);
    return rev;
  });
}

// ---------------------------------------------------------------- relatórios
function lines(t, companyId, from, to) {
  const out = [];
  for (const e of list('journal', t)) {
    if (companyId && e.companyId !== companyId) continue;
    if (from && e.date < from) continue;
    if (to && e.date > to) continue;
    for (const l of e.lines) out.push({ ...l, entryId: e.id, date: e.date, account: BY_CODE[l.code] });
  }
  return out;
}
function aggregate(ls) {
  const m = {};
  for (const l of ls) {
    const a = l.account;
    m[a.code] ??= { code: a.code, name: a.name, class: a.class, debit: 0, credit: 0 };
    m[a.code].debit += l.debit; m[a.code].credit += l.credit;
  }
  return Object.values(m).sort((a, b) => a.code.localeCompare(b.code, 'en', { numeric: true }));
}
const sum = (a, k) => r2(a.reduce((s, x) => s + x[k], 0));

export function balancete(t, q = {}) {
  const rows = aggregate(lines(t, q.companyId, q.from, q.to)).map((r) => ({ ...r, debit: r2(r.debit), credit: r2(r.credit), balance: r2(r.debit - r.credit) }));
  const td = sum(rows, 'debit'), tc = sum(rows, 'credit');
  return { contas: rows, totalDebito: td, totalCredito: tc, equilibrado: td === tc };
}

export function dre(t, q = {}) {
  const rows = aggregate(lines(t, q.companyId, q.from, q.to)).filter((r) => ['RECEITA', 'DESPESA'].includes(r.class))
    .map((r) => ({ ...r, total: r2(r.class === 'RECEITA' ? r.credit - r.debit : r.debit - r.credit) }));
  const rec = rows.filter((r) => r.class === 'RECEITA'), des = rows.filter((r) => r.class === 'DESPESA');
  const tr = sum(rec, 'total'), td = sum(des, 'total');
  return { receitas: rec, despesas: des, totalReceitas: tr, totalDespesas: td, resultadoLiquido: r2(tr - td) };
}

export function balanco(t, q = {}) {
  const all = aggregate(lines(t, q.companyId, null, q.asOf || null));
  const sign = (r) => r2(['ATIVO', 'DESPESA'].includes(r.class) ? r.debit - r.credit : r.credit - r.debit);
  const pick = (c) => all.filter((r) => r.class === c).map((r) => ({ ...r, total: sign(r) }));
  const ativo = pick('ATIVO'), passivo = pick('PASSIVO'), pat = pick('PATRIMONIO');
  let res = 0;
  for (const r of all) { if (r.class === 'RECEITA') res += r.credit - r.debit; if (r.class === 'DESPESA') res -= r.debit - r.credit; }
  res = r2(res);
  if (res) pat.push({ code: '3.9', name: 'Resultado do Período (não apurado)', class: 'PATRIMONIO', total: res });
  const ta = sum(ativo, 'total'), tp = sum(passivo, 'total'), tpl = sum(pat, 'total');
  return { ate: q.asOf || today(), ativo, passivo, patrimonio: pat, totalAtivo: ta, totalPassivo: tp, totalPatrimonio: tpl, balanceado: ta === r2(tp + tpl) };
}

export function ledger(t, q) {
  const ls = lines(t, q.companyId, q.from, q.to).filter((l) => l.account.code === q.code).sort((a, b) => a.date.localeCompare(b.date) || a.entryId - b.entryId);
  const debitNormal = !ls.length || ['ATIVO', 'DESPESA'].includes(ls[0].account.class);
  let bal = 0;
  const rows = ls.map((l) => {
    bal += debitNormal ? l.debit - l.credit : l.credit - l.debit;
    const e = get('journal', t, l.entryId);
    return { docNumber: e.docNumber, data: l.date, descricao: e.description, debito: l.debit, credito: l.credit, saldo: r2(bal) };
  });
  return { conta: q.code, nome: BY_CODE[q.code]?.name, linhas: rows, saldo: r2(bal) };
}

export function taxes(t, q = {}) {
  const cfg = taxSettings(t);
  let iL = 0, iD = 0, iInd = 0, rec = 0, des = 0;
  for (const l of lines(t, q.companyId, q.from, q.to)) {
    const c = l.account.code;
    if (c === ACC.IVA_LIQUIDADO) iL += l.credit - l.debit;
    if (c === ACC.IVA_DEDUTIVEL) iD += l.debit - l.credit;
    if (c === ACC.IMP_INDUSTRIAL) iInd += l.debit - l.credit;
    if (l.account.class === 'RECEITA') rec += l.credit - l.debit;
    if (l.account.class === 'DESPESA' && c !== ACC.IMP_INDUSTRIAL) des += l.debit - l.credit;
  }
  const res = r2(rec - des), est = res > 0 ? r2(res * cfg.indRate / 100) : 0;
  return {
    taxas: cfg,
    iva: { liquidado: r2(iL), dedutivel: r2(iD), aPagar: r2(iL - iD) },
    impostoIndustrial: { resultadoAntesImposto: res, taxa: cfg.indRate, estimado: est, jaLancado: r2(iInd), emFalta: r2(est - iInd) },
    aviso: 'Valores de gestão calculados a partir da contabilidade; a declaração fiscal oficial deve ser validada por um contabilista certificado.',
  };
}

export function summary(t, companyId) {
  const from = today().slice(0, 8) + '01';
  const all = lines(t, companyId), month = lines(t, companyId, from);
  const bal = (codes, debitNormal) => r2(all.filter((l) => codes.includes(l.account.code)).reduce((s, l) => s + (debitNormal ? l.debit - l.credit : l.credit - l.debit), 0));
  const res = month.reduce((s, l) => s + (l.account.class === 'RECEITA' ? l.credit - l.debit : l.account.class === 'DESPESA' ? -(l.debit - l.credit) : 0), 0);
  return {
    saldoCaixaBancos: bal([ACC.CAIXA, ACC.BANCOS], true), totalAReceber: bal([ACC.CLIENTES], true), totalAPagar: bal([ACC.FORNECEDORES], false),
    resultadoMes: r2(res), lancamentosMes: list('journal', t).filter((e) => e.date >= from).length,
  };
}

/** Receita e custo dos últimos N dias, a partir dos lançamentos (para os KPIs). */
export function flow(t, days = 30) {
  const from = addDays(today(), -days);
  let rev = 0, cost = 0;
  for (const l of lines(t, null, from)) {
    if (l.account.class === 'RECEITA') rev += l.credit - l.debit;
    if (l.account.class === 'DESPESA') cost += l.debit - l.credit;
  }
  return { receita: r2(rev), custo: r2(cost) };
}

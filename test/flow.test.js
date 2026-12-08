import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DB_PATH = ':memory:';
const { seed, DEMO_TENANT: T } = await import('../src/seed.js');
const { list } = await import('../src/db.js');
const B = await import('../src/billing.js');
const A = await import('../src/accounting.js');
const R = await import('../src/rules.js');
const N = await import('../src/notify.js');
const C = await import('../src/crm.js');
const AN = await import('../src/analytics.js');

seed({ reset: true });
const ctx = { t: T, user: { name: 'Teste' } };

test('calc: IVA, retenção, cativo e NC', () => {
  const c = R.calc({ lines: [{ qty: 2, price: 100000, ivaRate: 14 }], retPct: 6.5, cativoPct: 50 });
  assert.equal(c.net, 200000); assert.equal(c.tax, 28000); assert.equal(c.ret, 13000);
  assert.equal(c.total, 215000); assert.equal(c.cativo, 14000); assert.equal(c.recv, 201000);
  assert.equal(R.calc({ lines: [{ qty: 1, price: 100, ivaRate: 14 }], regime: 'simplificado' }).tax, 0);
  assert.equal(R.calc({ lines: [{ qty: 1, price: 100, ivaRate: 14 }], type: 'NC' }).sg, -1);
});

test('encargos de mora: carência, multa e juros pro-rata', () => {
  const l = R.lateCharges({ open: 100000, dueDate: '2026-01-01', today: '2026-01-31', feePct: 2, monthlyPct: 1.5, graceDays: 3 });
  assert.equal(l.days, 30); assert.equal(l.fee, 2000); assert.equal(l.interest, 1500); assert.equal(l.total, 3500);
  assert.equal(R.lateCharges({ open: 100000, dueDate: '2026-01-01', today: '2026-01-03', feePct: 2, graceDays: 3 }).total, 0);
});

test('NIF/BI e telefone angolano', () => {
  assert.equal(R.nifType('5417000001'), 'NIF'); assert.equal(R.nifType('001234567LA042'), 'BI'); assert.equal(R.nifType('123'), null);
  assert.equal(R.normPhone('923 000 000'), '244923000000'); assert.equal(R.normPhone('abc'), null);
});

test('permissões por perfil', () => {
  assert.ok(R.can('billing', 'CFO')); assert.ok(!R.can('billing', 'DIRECTOR_COMERCIAL')); assert.ok(!R.can('decisions', 'CFO'));
});

test('seed: contabilidade equilibrada e cadeia de hash íntegra', () => {
  assert.ok(A.balancete(T).equilibrado);
  assert.ok(A.balanco(T).balanceado);
  const co = B.compliance(T);
  assert.equal(co.itens.find((i) => i.id === 'hash').estado, 'ok');
  assert.equal(co.itens.find((i) => i.id === 'sequencia').estado, 'ok');
});

test('emitir exige cliente e é imutável; numeração sequencial', () => {
  const co = list('company', T)[0];
  const d = B.saveDraft(ctx, { docType: 'FT', companyId: co.id, lines: [{ description: 'X', qty: 1, price: 1000 }] });
  assert.throws(() => B.emit(ctx, d.id), /cliente/i);
  B.saveDraft(ctx, { contactId: list('contact', T)[1].id }, d.id);
  const e = B.emit(ctx, d.id);
  assert.match(e.docNumber, /^FT \d{4}\/\d{4}$/); assert.ok(e.hash);
  assert.throws(() => B.saveDraft(ctx, { notes: 'x' }, d.id), /imutável/);
});

test('pagamento: excesso rejeitado, total liquida e lança mora', () => {
  const inv = list('invoice', T).find((i) => i.docNumber.startsWith('FT') && i.paidAmount === 0 && R.daysTo(i.dueDate) < 0);
  const open = R.r2(inv.amount - inv.paidAmount);
  assert.throws(() => B.payInvoice(ctx, inv.id, { amount: open + 1 }), /Valor inválido/);
  const r = B.payInvoice(ctx, inv.id, { chargeLate: true });
  assert.ok(r.invoice.paidAt); assert.ok(r.receipt.lateAmount > 0);
  assert.throws(() => B.payInvoice(ctx, inv.id), /liquidada/);
  assert.ok(A.balancete(T).equilibrado);
});

test('anular: gera NC e estorna; com pagamentos não anula', () => {
  const co = list('company', T)[0], cl = list('contact', T)[2];
  const d = B.emit(ctx, B.saveDraft(ctx, { docType: 'FT', companyId: co.id, contactId: cl.id, lines: [{ description: 'Y', qty: 1, price: 5000 }] }).id);
  const before = A.summary(T).totalAReceber;
  const r = B.cancel(ctx, d.id);
  assert.equal(r.notaCredito.docType, 'NC'); assert.ok(r.anulada.cancelledAt);
  assert.equal(A.summary(T).totalAReceber, R.r2(before - d.amount));
  assert.throws(() => B.cancel(ctx, d.id), /anulado/);
  const paid = list('invoice', T).find((i) => i.paidAmount > 0 && !i.cancelledAt && i.docType === 'FT');
  assert.throws(() => B.cancel(ctx, paid.id), /pagamentos/);
  assert.ok(A.balancete(T).equilibrado);
});

test('lançamento manual desequilibrado ou em conta sintética é rejeitado', () => {
  const base = { companyId: 1, description: 'x', user: 'u' };
  assert.throws(() => A.postEntry(T, { ...base, lines: [{ code: '1.1.1', debit: 10 }, { code: '4.1', credit: 9 }] }), /desequilibrado/);
  assert.throws(() => A.postEntry(T, { ...base, lines: [{ code: '1.1', debit: 10 }, { code: '4.1', credit: 10 }] }), /sintética/);
});

test('conversão pró-forma → factura', () => {
  const co = list('company', T)[0], cl = list('contact', T)[0];
  const pf = B.emit(ctx, B.saveDraft(ctx, { docType: 'PF', companyId: co.id, contactId: cl.id, lines: [{ description: 'Z', qty: 1, price: 100 }] }).id);
  assert.ok(!pf.hash);
  const ft = B.convert(ctx, pf.id);
  assert.equal(ft.docType, 'FT'); assert.equal(ft.originId, pf.id);
  B.emit(ctx, ft.id);
  assert.ok(list('invoice', T).find((i) => i.id === pf.id).convertedTo);
  assert.throws(() => B.convert(ctx, pf.id), /por converter/);
});

test('cobrança automática: dry-run e 2.ª passagem sem repetições', async () => {
  const p = await N.runDue(T, { force: true, dryRun: true });
  assert.ok(Array.isArray(p.aEnviar));
  await N.runDue(T, { force: true });
  const again = await N.runDue(T, { force: true });
  assert.equal(again.enviadas, 0);
});

test('CRM: ganhar regista memória; decisão exige justificação', () => {
  const o = C.saveOpp(T, { client: 'Cliente Z', title: 'Projecto Z', value: 1000, stage: 'FECHO' });
  assert.equal(C.advance(ctx, o.id).outcome, 'GANHA');
  assert.ok(C.memory(T).itens.some((m) => m.title.includes('Cliente Z')));
  const dec = C.pendingDecisions(T)[0];
  const ana = { t: T, user: { name: 'Ana' } };
  assert.throws(() => C.decide(ana, dec.id, 'approve', ''), /justificação/);
  assert.equal(C.decide(ana, dec.id, 'approve', 'Faz sentido').status, 'APROVADA');
});

test('projectos: risco e conclusão a 100%', () => {
  const p = C.projects(T)[0];
  assert.ok(p.risco >= 0);
  assert.equal(C.saveProject(ctx, { progress: 100 }, p.id).estado, 'Concluído');
  assert.throws(() => C.saveProject(ctx, { startDate: '2026-05-01', dueDate: '2026-04-01' }, p.id), /anterior/);
});

test('KPIs, alertas e calendário fiscal', () => {
  const k = AN.computeKpis(T);
  assert.ok(k.overdueCount >= 0 && k.receivableOpen >= 0);
  assert.ok(Array.isArray(AN.alerts(T, 30)));
  const d = R.deadlines('2026-11-27');
  assert.equal(d[0].id, 'iva'); assert.equal(d[0].data, '2026-11-30');
  assert.equal(R.lastWorkingDay(2026, 5), '2026-05-29'); // 31/05/2026 é domingo
});

test('tokens de documento: válidos e adulterados', () => {
  const tok = N.docToken(T, 7);
  assert.deepEqual(N.verifyDocToken(tok), { tenant: T, id: 7 });
  assert.equal(N.verifyDocToken(tok.slice(0, -2) + 'xx'), null);
});

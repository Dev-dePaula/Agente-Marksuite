// Regressões: confirmação presa ao resumo, mora coerente, simulador só local e fila de saída que não perde mensagens.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DB_PATH = ':memory:';
const { seed } = await import('../src/seed.js');
const { getSession } = await import('../src/store.js');
const { _internals: { runTool } } = await import('../src/agent.js');
const { allowed } = await import('../src/access.js');
const { flush, wake, onStatus } = await import('../src/delivery.js');
const { db } = await import('../src/db.js');

seed({ reset: true });
const dg = getSession('wa:244923000001');

test('editar o rascunho depois do resumo obriga a confirmar de novo', async () => {
  const draft = (price, extra) => ({ doc_type: 'FT', contact_id: 1, lines: [{ description: 'x', qty: 1, price }], ...extra });
  dg.turn = 1;
  const d = await runTool(dg, 'create_document', draft(1000));
  await runTool(dg, 'emit_document', { id: d.id });
  dg.turn = 2;
  await runTool(dg, 'create_document', draft(999999, { draft_id: d.id }));
  const again = await runTool(dg, 'emit_document', { id: d.id });
  assert.equal(again.confirmacao_necessaria, true);
  assert.equal(again.resumo.totais.subtotal, 999999);
  dg.turn = 3;
  assert.equal((await runTool(dg, 'emit_document', { id: d.id })).ok, true);
});

test('pagamento parcial: a mora do resumo é a mora cobrada', async () => {
  const cfg = { lateFeePct: 10, lateMonthlyPct: 2 };
  dg.turn = 4; await runTool(dg, 'set_settings', cfg);
  dg.turn = 5; await runTool(dg, 'set_settings', cfg);
  const pay = { ref: 'FT 2026/0002', amount: 1000, charge_late: true };
  const preview = await runTool(dg, 'register_payment', pay);
  dg.turn = 6;
  const done = await runTool(dg, 'register_payment', pay);
  assert.ok(done.mora > 0);
  assert.equal(done.mora, preview.resumo.encargosMora.total);
});

test('simulador só responde a este computador; webhook e documentos são públicos', () => {
  const req = (ip, headers, method = 'GET') => ({ socket: { remoteAddress: ip }, headers, method });
  const local = { host: 'localhost:3000' };
  assert.ok(allowed(req('127.0.0.1', local), '/api/users'));
  assert.ok(allowed(req('::1', { ...local, 'content-type': 'application/json' }, 'POST'), '/api/message'));
  assert.ok(!allowed(req('192.168.1.20', local), '/api/users'));
  assert.ok(!allowed(req('127.0.0.1', { host: 'abc.trycloudflare.com' }), '/'));
  assert.ok(!allowed(req('127.0.0.1', { ...local, 'x-forwarded-for': '1.2.3.4' }), '/api/users'));
  assert.ok(!allowed(req('127.0.0.1', { ...local, 'content-type': 'text/plain' }, 'POST'), '/api/message'));
  assert.ok(allowed(req('192.168.1.20', { host: 'x' }, 'POST'), '/webhook/whatsapp'));
});

test('fila: falha não apaga, fica gravada, e falha avisada pela Meta volta à fila', async () => {
  const s = getSession('wa:244900000009');
  const stored = () => JSON.parse(db.prepare('SELECT outbox FROM sessions WHERE id = ?').get(s.id).outbox).map((i) => i.text);
  s.outbox.push({ type: 'text', text: 'lead quente' });
  await flush(s, async () => { throw new Error('recusado'); });
  assert.deepEqual(stored(), ['lead quente']);
  let calls = 0;
  const ok = async () => ({ messages: [{ id: 'wamid.' + ++calls }] });
  await flush(s, ok);
  assert.equal(calls, 0); // à espera antes de repetir
  wake(s);
  await flush(s, ok);
  assert.deepEqual(stored(), []);
  onStatus({ id: 'wamid.1', status: 'failed' });
  assert.deepEqual(stored(), ['lead quente']);
});

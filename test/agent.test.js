// Testa a camada do agente SEM chamar o modelo: permissões, identificação e a confirmação em 2 passos.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DB_PATH = ':memory:';
delete process.env.GEMINI_API_KEY;
const { seed } = await import('../src/seed.js');
const { getSession } = await import('../src/store.js');
const { _internals, handleMessage } = await import('../src/agent.js');
const Sales = await import('../src/sales.js');
const { list } = await import('../src/db.js');
const { runTool } = _internals;

seed({ reset: true });
const cfo = () => getSession('wa:244923000002');
const com = () => getSession('wa:244923000003');
const dg = () => getSession('wa:244923000001');

test('prospect: só catálogo/lead/handoff; sem acesso a dados da empresa', async () => {
  const p = getSession('wa:244999999999');
  assert.equal(p.user, undefined);
  assert.equal(Sales.runSalesTool(p, 'dashboard', {}).error, 'ferramenta desconhecida');
  assert.equal(Sales.runSalesTool(p, 'search_modules', { query: 'factura' }).modulos.length > 0, true);
});

test('lead: valida dados e exige consentimento; handoff exige lead', () => {
  const p = getSession('wa:244999999999');
  assert.match(Sales.runSalesTool(p, 'handoff_to_human', { motivo: 'fecho', resumo: 'x' }).error, /save_lead/);
  const bad = Sales.runSalesTool(p, 'save_lead', { name: 'Rui', company: 'Loja Rui', email: 'rui@', consent: false });
  assert.ok(bad.erros.email && bad.erros.consent);
  assert.ok(Sales.runSalesTool(p, 'save_lead', { name: 'Rui Costa', company: 'Loja Rui', email: 'rui@lojarui.example', nif: '5417000009', consent: true, interests: ['faturacao'] }).ok);
});

test('fecho: passa a pessoa, avisa o dono, Mark Suite cala-se e dono devolve', async () => {
  const p = getSession('wa:244999999999'), dono = getSession('wa:244923000001');
  dono.outbox.length = 0;
  assert.ok(Sales.runSalesTool(p, 'handoff_to_human', { motivo: 'fecho', resumo: 'Quer começar o teste' }).ok);
  assert.ok(p.handoff);
  assert.match(dono.outbox[0].text, /Lead pronto para fecho[\s\S]*Rui Costa[\s\S]*wa\.me\/244999999999/);
  assert.equal(await handleMessage(p, 'quando começamos?'), Sales.HANDOFF_ACK); // 1.ª mensagem: confirmação
  assert.equal(await handleMessage(p, 'olá?'), null);                           // depois: silêncio (modelo não é chamado)
  assert.match(dono.outbox.at(-1).text, /olá\?/);                             // mas o dono vê tudo
  assert.match(await handleMessage(dono, '/leads'), /Rui Costa/);
  assert.match(await handleMessage(dono, '/devolver 244999999999'), /devolvida/);
  assert.equal(p.handoff, false);
  assert.match(await handleMessage(dono, '/convertido 244999999999'), /CONVERTIDO/);
});

test('/comandos do dono não funcionam para quem não é dono', async () => {
  const p = getSession('wa:244988888888');
  assert.doesNotMatch(String(await handleMessage(p, '/leads')), /Rui Costa/);
});

test('perfil comercial não emite nem anula (RBAC no servidor)', async () => {
  const r = await runTool(com(), 'emit_document', { id: 1 });
  assert.match(r.error, /Sem permissão/);
  assert.match((await runTool(com(), 'decide', { id: 1, action: 'approve', justification: 'x' })).error, /Sem permissão/);
  assert.match((await runTool(cfo(), 'decide', { id: 1, action: 'approve', justification: 'x' })).error, /Sem permissão/); // só Director-Geral decide
});

test('confirmação em 2 passos: só executa na repetição depois de nova mensagem', async () => {
  const s = cfo();
  const cl = list('contact', 'demo')[2];
  s.turn = 1;
  const d = await runTool(s, 'create_document', { doc_type: 'FT', contact_id: cl.id, lines: [{ description: 'Teste', qty: 1, price: 1000 }] });
  const args = { id: d.id };
  const p1 = await runTool(s, 'emit_document', args);
  assert.ok(p1.confirmacao_necessaria);
  // repetir na MESMA mensagem não conta como confirmação
  assert.ok((await runTool(s, 'emit_document', args)).confirmacao_necessaria);
  s.turn = 2; // o utilizador respondeu "sim"
  const ok = await runTool(s, 'emit_document', args);
  assert.ok(ok.ok); assert.match(ok.numero, /^FT /);
  // chamada com argumentos diferentes não herda a confirmação
  const pay = { ref: ok.numero, amount: 100 };
  s.turn = 3; assert.ok((await runTool(s, 'register_payment', pay)).confirmacao_necessaria);
  s.turn = 4; assert.ok((await runTool(s, 'register_payment', { ...pay, amount: 200 })).confirmacao_necessaria);
  // a confirmação dada no turno 4 vale para a chamada original (args idênticos, preview do turno 3)
  const paid = await runTool(s, 'register_payment', pay);
  assert.ok(paid.ok); assert.equal(paid.valor, 100); assert.equal(paid.liquidada, false);
});

test('resumo do pagamento mostra encargos de mora; justificação obrigatória na decisão', async () => {
  const s = cfo();
  s.turn = 10;
  const venc = (await runTool(s, 'list_invoices', { estado: 'vencidas' })).itens[0];
  assert.ok(venc.encargosMoraHoje > 0);
  const p = await runTool(s, 'register_payment', { ref: venc.numero, charge_late: true });
  assert.ok(p.resumo.encargosMora.total > 0);
  const g = dg();
  g.turn = 1;
  const dec = (await runTool(g, 'list_decisions', {})).pendentes[0];
  assert.match((await runTool(g, 'decide', { id: dec.id, action: 'approve' })).error, /justificação/i);
});

test('leitura aberta a todos os perfis; dados isolados por tenant', async () => {
  assert.ok((await runTool(com(), 'dashboard', {})).kpis);
  assert.equal(list('invoice', 'outra-empresa').length, 0);
});

test('agente de vendas: anúncio no prompt, KB honesta e pontuação do lead', () => {
  const p = getSession('wa:244977777777');
  p.ad = { headline: 'Facturação sem dor de cabeça' };
  const sys = Sales.salesSystem(p);
  assert.match(sys, /Facturação sem dor de cabeça/);
  assert.match(sys, /NÃO está validada pela AGT/);
  assert.match(sys, /NUNCA critique concorrentes/);
  const kb = Sales.runSalesTool(p, 'sales_kb', { topic: 'limites' });
  assert.ok(kb.limites.some((x) => /AGT/.test(x)));
  assert.ok(Sales.runSalesTool(p, 'sales_kb', { topic: 'objecoes' }).objecoes.length >= 5);
  const quente = Sales.leadScore({ urgencia: 'agora', decisor: true, users: 8, interests: ['a', 'b'], nif: '1', email: 'x' });
  assert.equal(quente.nivel, 'QUENTE');
  assert.equal(Sales.leadScore({ urgencia: 'a_pesquisar' }).nivel, 'FRIO');
  const r = Sales.runSalesTool(p, 'save_lead', { name: 'Ana Dias', company: 'Dias & Filhos', email: 'ana@dias.example', consent: true, decisor: true, urgencia: 'agora', users: 6, dor: 'cobranças atrasadas' });
  assert.ok(r.ok); assert.equal(r.pontuacao.nivel, 'QUENTE');
  assert.equal(Sales.leadOf('244977777777').source, 'anuncio');
});

test('o assistente de gestão continua separado do agente de vendas', () => {
  const sys = Sales.salesSystem(getSession('wa:244999999999'));
  assert.doesNotMatch(sys, /emit_document|register_payment/);
  assert.equal(Sales.SALES_TOOLS.length, 5);
});

test('dono responde ao cliente pelo mesmo número (/r) e só o dono pode', async () => {
  const dono = getSession('wa:244923000001'), cli = getSession('wa:244977777777');
  cli.outbox.length = 0;
  assert.match(await handleMessage(dono, '/r 244977777777 Olá Ana, sou o Paulo da equipa MarkSuite'), /Na fila de envio para Ana Dias/);
  assert.equal(cli.outbox[0].text, 'Olá Ana, sou o Paulo da equipa MarkSuite');
  assert.match(await handleMessage(dono, '/r 244977777777'), /Escreva a mensagem/);
  cli.outbox.length = 0;
  await handleMessage(getSession('wa:244988888888'), '/r 244977777777 intruso'); // não-dono: vai para o modelo, não executa o comando
  assert.equal(cli.outbox.length, 0);
});

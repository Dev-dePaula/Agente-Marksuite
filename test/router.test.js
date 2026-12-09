// Modo híbrido: menu, botões e perguntas frequentes respondem antes da IA e nunca prometem o que o sistema não faz.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DB_PATH = ':memory:';
delete process.env.GEMINI_API_KEY;
const { seed } = await import('../src/seed.js');
const { getSession } = await import('../src/store.js');
const { route, menu, norm, fallbackItems } = await import('../src/router.js');
const { handleMessage } = await import('../src/agent.js');
const { leadOf } = await import('../src/sales.js');
import { readFileSync } from 'node:fs';
const faq = JSON.parse(readFileSync(new URL('../data/faq.json', import.meta.url), 'utf8'));

seed({ reset: true });
const sess = (n) => getSession('wa:2449' + String(n).padStart(8, '0'));
const body = (r) => r.items.map((i) => i.interactive?.body.text ?? i.text).join('\n');
const all = (r) => JSON.stringify(r.items);

test('normaliza acentos e pontuação', () => assert.equal(norm('  Facturação, Já?! '), 'facturacao ja'));

test('saudação abre o menu com 7 opções', () => {
  for (const t of ['Olá', 'bom dia', 'Boa tarde!', 'Olá, queria mais informações']) {
    const r = route(sess(1), t, undefined, false);
    assert.equal(r.items[0].interactive.type, 'list', t);
    assert.equal(r.items[0].interactive.action.sections[0].rows.length, 7);
  }
});

test('preços: tabela do site, sem inventar desconto', () => {
  for (const t of ['quanto custa?', 'Qual o preço', 'planos', 'Quanto custa o plano Start?']) {
    const b = body(route(sess(2), t, undefined, false));
    for (const v of ['79.950', '159.900', '239.850']) assert.ok(b.includes(v), `${t}: falta ${v}`);
    assert.ok(!/avulso/i.test(b), 'não existe módulo avulso');
  }
});

test('teste grátis: 7 dias, sem cartão, link do site', () => {
  process.env.SITE_URL = 'https://exemplo.test/';
  const b = body(route(sess(3), 'quero testar', undefined, false));
  assert.match(b, /7 dias/); assert.match(b, /sem cartão/); assert.ok(b.includes('https://exemplo.test/home/teste')); assert.ok(!b.includes('{site}'));
  delete process.env.SITE_URL;
});

test('AGT: responde com franqueza e nunca diz que está certificado', () => {
  const b = body(route(sess(4), 'é certificado pela AGT?', undefined, false));
  assert.match(b, /está em processo/); assert.match(b, /não têm valor fiscal/); assert.ok(!/garant[eo]u? (a )?(aprova|certifica)/i.test(b));
  for (const e of faq.faq) if (e.resposta) assert.ok(!/(está|é|foi) (certificad|validad)[oa]/i.test(e.resposta.replace(/não está validad[oa]/gi, '')), e.id);
  const fat = body(route(sess(4), 'facturação', undefined, false));
  assert.match(fat, /Certificação AGT em processo/); assert.match(fat, /não têm valor fiscal/);
});

test('módulo: mostra pontos e os planos onde está incluído (sem preço avulso)', () => {
  const crm = body(route(sess(5), 'crm', undefined, false));
  assert.ok(!/avulso|\b15\.990\b/i.test(crm)); assert.match(crm, /Start \(79\.950 Kz\), Business \(159\.900 Kz\), Enterprise \(239\.850 Kz\)/);
  const ops = body(route(sess(5), 'operações', undefined, false));
  assert.match(ops, /Business \(159\.900 Kz\), Enterprise \(239\.850 Kz\)/); assert.ok(!/Start \(/.test(ops));
  const uni = body(route(sess(5), 'universidade', undefined, false));
  assert.match(uni, /Enterprise \(239\.850 Kz\)/); assert.ok(!/Business \(/.test(uni));
});

test('os 15 módulos têm resposta e pertencem a uma área e a um plano', () => {
  assert.equal(faq.modulos.length, 15);
  const inPlans = Object.values(faq.planos).flat(), inCats = faq.categorias.flatMap((c) => c.modulos);
  for (const m of faq.modulos) { assert.ok(inPlans.includes(m.id), m.id + ' sem plano'); assert.ok(inCats.includes(m.id), m.id + ' sem área'); assert.ok(route(sess(6), '', 'mod:' + m.id, false).items.length); }
  assert.equal(inPlans.length, 15); // 5 + 5 + 5, sem repetidos
  assert.equal(new Set(inPlans).size, 15);
});

test('botões e listas: escolha por id, áreas e módulos', () => {
  const cats = route(sess(7), '', 'modulos', false).items[0].interactive;
  assert.equal(cats.action.sections[0].rows.length, 6);
  const fin = route(sess(7), '', 'cat:financas', false).items[0].interactive;
  assert.deepEqual(fin.action.sections[0].rows.map((r) => r.id), ['mod:fin', 'mod:fat', 'mod:cont', 'menu']);
  assert.equal(route(sess(7), '', 'menu', false).items[0].interactive.type, 'list');
});

test('limites da API do WhatsApp: botões ≤3 e 20 caracteres, listas ≤10 linhas e 24 caracteres, corpo ≤1024', () => {
  const ids = ['menu', 'modulos', 'preco', 'teste', 'pagamento', 'agt', 'seguranca', 'renovacao', 'acesso', 'comprovativo', 'perfis', 'cobranca', 'excel', 'concorrentes', 'suporte', 'internet', 'migracao', 'iva_preco', 'horario', 'sobre',
    ...faq.categorias.map((c) => 'cat:' + c.id), ...faq.modulos.map((m) => 'mod:' + m.id)];
  for (const id of ids) {
    const r = route(sess(8), '', id, false), i = r.items[0].interactive;
    assert.ok(i.body.text.length <= 1024, `${id}: corpo com ${i.body.text.length}`);
    if (i.type === 'button') { assert.ok(i.action.buttons.length <= 3, id); for (const b of i.action.buttons) assert.ok(b.reply.title.length <= 20, `${id}: ${b.reply.title}`); }
    else { const rows = i.action.sections[0].rows; assert.ok(rows.length <= 10, id); assert.ok(i.action.button.length <= 20); for (const w of rows) { assert.ok(w.title.length <= 24, `${id}: ${w.title}`); assert.ok((w.description || '').length <= 72, `${id}: ${w.description}`); } }
  }
});

test('o que não tem resposta confirmada passa a um colega, sem inventar', () => {
  for (const t of ['como migrar os dados?', 'qual o horário', 'o iva está incluído']) {
    const r = route(sess(9), t, undefined, false);
    assert.match(body(r), /prefiro que um colega confirme/, t);
    assert.deepEqual(r.items[0].interactive.action.buttons.map((b) => b.reply.id), ['equipa', 'menu']);
  }
  assert.ok(!/\b\d+ (dias|meses)\b/.test(body(route(sess(9), 'prazo de implementação', undefined, false))));
});

test('texto livre, vários módulos ou mensagem longa vão para a IA', () => {
  const s = sess(10);
  assert.equal(route(s, 'Tenho uma loja de roupas em Benguela e quero saber se o sistema serve para mim', undefined, true), null);
  assert.equal(route(s, 'projectos e facturação', undefined, true), null);
  assert.equal(route(s, 'asdfgh', undefined, true), null);
});

test('falar com a equipa: com IA ela recolhe os dados; sem IA a equipa é avisada e o lead fica registado', () => {
  assert.deepEqual(route(sess(11), '', 'equipa', true), { ai: 'Quero falar com a equipa.' });
  const s = sess(12), phone = s.id.slice(3);
  const r = route(s, 'quero falar com um atendente', undefined, false);
  assert.match(body(r), /equipa já recebeu/);
  assert.equal(s.handoff, true);
  const lead = leadOf(phone);
  assert.equal(lead.status, 'NOVO'); assert.equal(lead.handoffReason, 'pediu a equipa pelo menu');
});

test('fim a fim sem chave de IA: responde pelo menu em vez de pedir configuração', async () => {
  const s = sess(13);
  assert.equal(await handleMessage(s, 'preço'), null);
  assert.match(s.outbox.at(-1).interactive.body.text, /79\.950/);
  assert.equal(await handleMessage(s, 'asdf qwer zxcv'), null);
  assert.match(s.outbox.at(-1).interactive.body.text, /Não encontrei uma resposta pronta/);
  assert.equal(await handleMessage(s, 'Fluxo', 'mod:fin'), null);
  assert.match(s.outbox.at(-1).interactive.body.text, /Financeiro/);
  assert.equal(fallbackItems()[0].interactive.action.sections[0].rows.length, 7);
  assert.equal(menu().interactive.action.sections[0].rows.length, 7);
});

test('nenhuma resposta fala em 30 dias nem promete desconto', () => {
  const t = JSON.stringify(faq);
  assert.ok(!/30 dias/.test(t));
  assert.ok(!/(temos|há|damos) desconto/i.test(t.replace(/não há desconto/gi, '')));
});

test('não existe módulo avulso em nenhuma resposta nem na base de vendas', () => {
  const kb = (await_kb => await_kb)(JSON.parse(readFileSync(new URL('../data/sales-kb.json', import.meta.url), 'utf8')));
  const txt = JSON.stringify(faq) + JSON.stringify(kb.precos);
  assert.ok(!/avulso|\b15\.990\b|\b15990\b/i.test(txt.replace(/NÃO há compra de módulos avulsos[^"]*/g, '')));
  assert.equal(kb.precos.modulo_avulso, undefined);
});

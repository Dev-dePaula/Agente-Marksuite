// MODO HÍBRIDO: antes de chamar a IA, o agente de vendas tenta responder com menu, botões e perguntas frequentes (data/faq.json).
// O que for conhecido sai daqui, sem custo e sem risco de a IA inventar. Só o texto livre que nenhuma regra apanha vai para o modelo.
import { readFileSync } from 'node:fs';
import { put } from './db.js';
import { PREFIX } from './store.js';
import { notifyOwners, leadOf, HANDOFF_ACK } from './sales.js';

const json = (f) => JSON.parse(readFileSync(new URL('../data/' + f, import.meta.url), 'utf8'));
const FAQ = json('faq.json');
const KB = json('sales-kb.json');
const P = '_platform';
const site = () => (process.env.SITE_URL || 'https://teste.maksuite.net').replace(/\/$/, '');

/** minúsculas, sem acentos nem pontuação: "Facturação?" → "facturacao" */
export const norm = (t) => String(t ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const has = (n, kw) => ` ${n} `.includes(` ${kw} `);
const kzf = (v) => String(v).replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ' Kz';

// ------------------------------------------------------------ construtores de mensagens (formato da WhatsApp Cloud API)
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const text = (t) => ({ type: 'text', text: t });
const buttons = (body, btns) => ({ type: 'interactive', interactive: { type: 'button', body: { text: cut(body, 1024) },
  action: { buttons: btns.slice(0, 3).map(([id, title]) => ({ type: 'reply', reply: { id, title: cut(title, 20) } })) } } });
const listMsg = (body, label, rows, section = 'Opções') => ({ type: 'interactive', interactive: { type: 'list', body: { text: cut(body, 1024) },
  action: { button: cut(label, 20), sections: [{ title: cut(section, 24), rows: rows.slice(0, 10).map(([id, title, description]) => ({ id, title: cut(title, 24), ...(description && { description: cut(description, 72) }) })) }] } } });

const BTN = { menu: 'Menu principal', preco: 'Ver preços', teste: 'Testar 7 dias', pagamento: 'Como pagar', equipa: 'Falar com a equipa', agt: 'Facturação e AGT' };
const btns = (ids) => ids.map((id) => [id, BTN[id] || id]);
const DEFAULT_BTNS = ['menu', 'preco', 'equipa'];

// ------------------------------------------------------------ conteúdo
const mods = new Map(FAQ.modulos.map((m) => [m.id, m]));
const entries = new Map(FAQ.faq.map((e) => [e.id, e]));
const PLAN_NAMES = { start: 'Start', business: 'Business', enterprise: 'Enterprise' };

export function menu(welcome = false) {
  return listMsg(welcome ? FAQ.boas_vindas : 'Escolha uma opção:', 'Ver opções', [
    ['preco', 'Preços e planos', 'Módulo avulso e pacotes'],
    ['modulos', 'Módulos', 'Os 15 módulos do sistema'],
    ['teste', 'Teste grátis 7 dias', 'Sem cartão, sem compromisso'],
    ['pagamento', 'Como pagar', 'Transferência por IBAN'],
    ['agt', 'Facturação e AGT', 'Estado da certificação'],
    ['seguranca', 'Segurança dos dados', 'Isolamento e protecção'],
    ['equipa', 'Falar com a equipa', 'Um colega continua consigo'],
  ]);
}

export function priceText() {
  const p = KB.precos, [s, b, e] = p.planos;
  return `*Preços* (Kz por mês)\n\n• Módulo avulso: *${kzf(p.modulo_avulso.preco)}*\n• *${s.nome}* (${s.modulos} módulos): *${kzf(s.preco)}*, com ${s.inclui}\n• *${b.nome}* (${b.modulos} módulos): *${kzf(b.preco)}*\n• *${e.nome}* (${e.modulos} módulos, todos): *${kzf(e.preco)}*\n\nOs planos custam o mesmo que somar módulos avulsos: não há desconto de pacote. Teste grátis de 7 dias, sem cartão. Sobre IVA ou uma proposta à medida, um colega confirma.`;
}

export function moduleText(m) {
  const first = Object.keys(PLAN_NAMES).findIndex((k) => FAQ.planos[k].includes(m.id));
  const order = Object.keys(PLAN_NAMES), from = order.slice(first >= 0 ? first : 0);
  const price = KB.precos, planPrice = (k) => kzf(price.planos.find((x) => x.nome === PLAN_NAMES[k]).preco);
  const incl = from.map((k) => `${PLAN_NAMES[k]} (${planPrice(k)})`).join(', ');
  return `*${m.nome}*\n_${m.tag}_\n\n${m.pontos.map((x) => '• ' + x).join('\n')}${m.nota ? '\n\n' + m.nota : ''}\n\n💰 Avulso: ${kzf(price.modulo_avulso.preco)}/mês. Incluído nos planos ${incl}.`;
}

const fill = (t) => t.replaceAll('{site}', site());

// ------------------------------------------------------------ passagem à equipa
/** Com IA: ela recolhe os dados e faz o cadastro. Sem IA: avisa a equipa já, com o número do cliente. */
function toTeam(session, aiAvailable) {
  if (aiAvailable) return { ai: 'Quero falar com a equipa.' };
  const phone = session.id.slice(PREFIX.length), prev = leadOf(phone);
  const lead = { ...prev, phone, contactPhone: phone, name: prev?.name || 'Cliente do WhatsApp', company: prev?.company || '(sem cadastro)', email: prev?.email || '', interests: prev?.interests || [],
    status: prev?.status || 'NOVO', source: session.ad ? 'anuncio' : 'whatsapp', ad: session.ad ?? prev?.ad ?? null, handoffAt: new Date().toISOString(),
    handoffReason: 'pediu a equipa pelo menu', summary: 'Pediu para falar com a equipa pelo menu do WhatsApp. Ainda sem cadastro.' };
  put('lead', P, lead, { status: lead.status, ref: phone });
  notifyOwners(`🔔 *Cliente pede contacto* (sem cadastro)${session.ad?.headline ? '\nAnúncio: ' + session.ad.headline : ''}\n👉 Responda ao cliente: https://wa.me/${phone}\nPelo número da empresa: /r ${phone} sua mensagem\nQuando acabar: /devolver ${phone} · /convertido ${phone} · /perdido ${phone}`);
  session.handoff = true;
  return { items: [text(HANDOFF_ACK)] };
}

// ------------------------------------------------------------ resposta a uma escolha (botão/lista) ou a uma pergunta reconhecida
function answer(id, session, aiAvailable) {
  if (id === 'menu') return { items: [menu()] };
  if (id === 'equipa') return toTeam(session, aiAvailable);
  if (id.startsWith('cat:')) {
    const c = FAQ.categorias.find((x) => x.id === id.slice(4));
    if (!c) return { items: [menu()] };
    return { items: [listMsg(`Módulos de *${c.nome}*:`, 'Ver módulos', [...c.modulos.map((k) => [`mod:${k}`, mods.get(k).nome, mods.get(k).tag]), ['menu', 'Voltar ao menu']], c.nome)] };
  }
  const mid = id.startsWith('mod:') ? id.slice(4) : id;
  if (mods.has(mid)) return { items: [buttons(moduleText(mods.get(mid)), btns(['teste', 'preco', 'menu']))] };
  const e = entries.get(id);
  if (!e) return null;
  if (e.acao === 'categorias') return { items: [listMsg(e.resposta, 'Escolher área', [...FAQ.categorias.map((c) => [`cat:${c.id}`, c.nome, c.desc]), ['menu', 'Voltar ao menu']], 'Áreas')] };
  if (e.acao === 'precos') return { items: [buttons(priceText(), btns(e.botoes || DEFAULT_BTNS))] };
  if (e.resposta == null) return { items: [buttons(FAQ.pendente, btns(['equipa', 'menu']))] };
  return { items: [buttons(fill(e.resposta), btns(e.botoes || DEFAULT_BTNS))] };
}

// ------------------------------------------------------------ reconhecimento de texto livre
const KEYS = [
  ...FAQ.modulos.map((m) => ({ id: m.id, mod: true, kws: m.palavras.map(norm) })),
  ...FAQ.faq.map((e) => ({ id: e.id, mod: false, kws: e.palavras.map(norm) })),
];
const TEAM = FAQ.equipa_palavras.map(norm);
const GREET = FAQ.saudacoes.map(norm);
const MAX_WORDS = 14; // mensagens longas e pessoais vão para a IA

/** Devolve null (a IA responde) ou { items } / { ai } / handoff. `choice` é o id de um botão ou item de lista. */
export function route(session, rawText, choice, aiAvailable = !!process.env.GEMINI_API_KEY) {
  if (choice) { const r = answer(String(choice), session, aiAvailable); if (r) return r; }
  const n = norm(rawText), words = n ? n.split(' ').length : 0;
  if (!n) return null;
  if (GREET.includes(n) || (words <= 3 && GREET.some((g) => n.startsWith(g + ' ')))) return { items: [menu(true)] };
  if (words > MAX_WORDS) return null;
  if (TEAM.some((k) => has(n, k))) return toTeam(session, aiAvailable);

  const hits = [];
  for (const k of KEYS) { const m = k.kws.filter((kw) => has(n, kw)).sort((a, b) => b.length - a.length)[0]; if (m) hits.push({ id: k.id, mod: k.mod, len: m.length }); }
  if (hits.filter((h) => h.mod).length >= 2) return null; // vários módulos na mesma frase: a IA organiza a resposta
  hits.sort((a, b) => b.len - a.len);
  if (hits.length > 1 && hits[0].len === hits[1].len) return null; // empate: a IA decide
  if (hits.length) return answer(hits[0].id, session, aiAvailable);
  if (GREET.some((g) => has(n, g)) && words <= 12) return { items: [menu(true)] }; // "olá, queria mais informações"
  return null;
}

/** Sem IA e sem regra: não deixa o cliente sem resposta. */
export const fallbackItems = () => [listMsg(FAQ.sem_resposta, 'Ver opções', menu().interactive.action.sections[0].rows.map((r) => [r.id, r.title, r.description]))];

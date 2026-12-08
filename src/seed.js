// Dados de demonstração (equivalente à opção "dados de demonstração" do registo no MarkSuite).
// node src/seed.js          -> só cria se o banco estiver vazio
// node src/seed.js --reset  -> apaga tudo e recria
import { db, put, setSetting, tx } from './db.js';
import { saveDraft, emit, payInvoice, saveLateConfig } from './billing.js';
import { saveOpp, saveDecision, saveProject } from './crm.js';
import { addDays, today } from './rules.js';
import { captureToday } from './analytics.js';

export const DEMO_TENANT = 'demo';
export const DEMO_USERS = [
  { phone: '244923000001', name: 'Ana Director', role: 'DIRECTOR_GERAL' },
  { phone: '244923000002', name: 'Bruno CFO', role: 'CFO' },
  { phone: '244923000003', name: 'Carla Comercial', role: 'DIRECTOR_COMERCIAL' },
];

export const isEmpty = () => db.prepare('SELECT COUNT(*) n FROM tenants').get().n === 0;

export function seed({ reset = false } = {}) {
  if (reset) for (const t of ['docs', 'counters', 'settings', 'sessions', 'users', 'tenants']) db.exec(`DELETE FROM ${t}`);
  else if (!isEmpty()) return false;
  tx(() => {
    const t = DEMO_TENANT;
    db.prepare('INSERT INTO tenants (id, name) VALUES (?, ?)').run(t, 'Empresa Demo, Lda');
    for (const u of DEMO_USERS) db.prepare('INSERT INTO users (phone, tenant_id, name, role) VALUES (?, ?, ?, ?)').run(u.phone, t, u.name, u.role);
    for (const [k, v] of Object.entries({ prop: 5, risk: 60, cob: 5, health: 75, openingCash: 0, ivaRate: 14, indRate: 25 })) setSetting(t, k, v);
    saveLateConfig(t, { feePct: 2, monthlyPct: 1.5, graceDays: 3 });

    const co = put('company', t, { name: 'Empresa Demo, Lda', abbr: 'ED', nif: '5417000001', ivaRegime: 'geral', address: 'Rua Direita 12, Luanda', iban: 'AO06 0000 0000 0000 0000 0000 0' });
    const ctt = (name, nif, phone, email, extra = {}) => put('contact', t, { name, nif, phone, whatsapp: phone, email, notifyWhatsapp: true, notifyEmail: true, cativoPct: 0, ...extra });
    const a = ctt('Sonangol Distribuidora', '5400000011', '244923111111', 'compras@sonadist.example', { cativoPct: 50 });
    const b = ctt('Mercado Central, SA', '5400000022', '244923222222', 'financeiro@mercadocentral.example');
    const c = ctt('Joana Pereira', '001234567LA042', '244923333333', 'joana@example.com');
    put('item', t, { companyId: co.id, ref: 'SRV-CONS', description: 'Consultoria (hora)', price: 25000, ivaRate: 14, kind: 'Serviço' });
    put('item', t, { companyId: co.id, ref: 'PRD-LIC', description: 'Licença anual de software', price: 180000, ivaRate: 14, kind: 'Produto' });
    put('item', t, { companyId: co.id, ref: 'SRV-FORM', description: 'Formação (dia)', price: 120000, ivaRate: 14, kind: 'Serviço' });

    const user = { name: 'Bruno CFO' }, ctx = { t, user };
    const fat = (contact, days, lines, terms = '30 dias', docType = 'FT') =>
      emit(ctx, saveDraft(ctx, { docType, companyId: co.id, contactId: contact.id, issueDate: addDays(today(), -days), terms, lines }).id);
    const f1 = fat(a, 60, [{ code: 'PRD-LIC', qty: 2 }]);                       // vencida há ~30 dias
    const f2 = fat(b, 40, [{ code: 'SRV-CONS', qty: 20 }], '30 dias');          // vencida há ~10 dias
    fat(b, 10, [{ code: 'SRV-FORM', qty: 3 }], '45 dias');                       // a vencer
    fat(c, 3, [{ description: 'Serviço pontual', qty: 1, price: 50000 }], '15 dias');
    fat(c, 1, [{ code: 'SRV-CONS', qty: 4 }], 'Pronto pagamento', 'FR');         // factura-recibo (nasce paga)
    payInvoice(ctx, f2.id, { amount: 200000, method: 'transferencia', date: addDays(today(), -5) }); // pagamento parcial
    saveDraft(ctx, { docType: 'PF', companyId: co.id, contactId: a.id, lines: [{ code: 'SRV-FORM', qty: 5 }] }); // pró-forma em rascunho

    const op = saveOpp(t, { client: 'Banco Atlântico', title: 'Plataforma de facturação', value: 4500000, stage: 'PROPOSTA', probability: 55, lastContact: addDays(today(), -9),
      pain: 'Facturação manual', decisionMaker: 'Dir. Financeiro', firstContact: addDays(today(), -40), replied: true, meetingAt: addDays(today(), -30),
      sPain: 8, sAccess: 6, sTiming: 7, sBudget: 5, sFit: 8, sMeeting: 9, aCap: 6, aCoh: 5, aProof: 7, aDigital: 6, aConv: 4 });
    saveOpp(t, { client: 'Grupo Kero', title: 'ERP para 3 lojas', value: 2800000, stage: 'QUALIFICACAO', probability: 25, lastContact: addDays(today(), -2), firstContact: addDays(today(), -12) });
    saveDecision(t, { title: 'Contratar consultor fiscal', subtitle: 'Apoio ao SAF-T', amount: 900000, area: 'FINANCEIRO', context: 'Prazo do SAF-T a aproximar-se; equipa interna sem experiência.' });
    saveDecision(t, { title: 'Abrir filial em Benguela', subtitle: 'Expansão comercial', amount: 12000000, area: 'DIRECCAO', context: 'Procura crescente na região; investimento inicial elevado.' });
    saveProject({ t }, { name: 'Migração ERP Banco Atlântico', client: 'Banco Atlântico', startDate: addDays(today(), -60), dueDate: addDays(today(), 20), progress: 40, delayedDeps: 1 });
    saveProject({ t }, { name: 'Portal do cliente', startDate: addDays(today(), -30), dueDate: addDays(today(), 60), progress: 55 });
    captureToday(t);
  });
  return true;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  console.log(seed({ reset: process.argv.includes('--reset') }) ? 'Dados de demonstração criados.' : 'Banco já tem dados (use --reset para recriar).');
}

// Núcleo de facturação (porta de Billing.php): rascunho → emissão com hash encadeado, recebimentos, anulação por NC.
import { list, get, put, setting, setSetting, tx } from './db.js';
import { ACC, postEntry, reverseEntry, nextDocNumber, taxSettings } from './accounting.js';
import { TYPES, METHODS, PAY_TYPES, r2, fail, today, calc, calcDue, docHash, signedText, lateCharges, auditChain } from './rules.js';
import { sign } from './sign.js';

// ---------- encargos por atraso (configuração por empresa-cliente) ----------
export function lateConfig(t) {
  const n = (k) => { const v = Number(setting(t, k, 0)); return Number.isFinite(v) && v >= 0 ? v : 0; };
  return { feePct: n('lateFeePct'), monthlyPct: n('lateInterestMonthly'), graceDays: Math.round(n('lateGraceDays')) };
}
export function saveLateConfig(t, d) {
  const map = { feePct: 'lateFeePct', monthlyPct: 'lateInterestMonthly', graceDays: 'lateGraceDays' };
  for (const [k, key] of Object.entries(map)) if (d[k] !== undefined) {
    if (!(Number(d[k]) >= 0)) fail(`${k} tem de ser um número ≥ 0.`, 422);
    setSetting(t, key, d[k]);
  }
  return lateConfig(t);
}
// base = valor sobre o qual incidem os encargos (por defeito todo o saldo; num pagamento, o valor pago)
export const lateOf = (t, inv, when = today(), base = r2(inv.amount - inv.paidAmount)) => lateCharges({ open: base, dueDate: inv.dueDate, today: when, ...lateConfig(t) });

// ---------- consulta ----------
export const findInvoice = (t, ref) => {
  if (typeof ref === 'number' || /^\d+$/.test(String(ref))) return get('invoice', t, ref);
  const s = String(ref).trim().toUpperCase();
  return list('invoice', t).find((i) => i.docNumber.toUpperCase() === s);
};
export const getInvoice = (t, ref) => findInvoice(t, ref) || fail('Documento não encontrado.', 404);

// ---------- rascunho ----------
export function saveDraft(ctx, input, id = null) {
  const { t, user } = ctx;
  return tx(() => {
    let existing = null;
    if (id) {
      existing = get('invoice', t, id) || fail('Documento não encontrado.', 404);
      if (!existing.draft) fail('Documento emitido: é imutável. Corrija com nota de crédito ou cancelamento.', 409);
    }
    const type = input.docType || existing?.docType;
    if (!TYPES[type]) fail(`Tipo de documento inválido. Use: ${Object.keys(TYPES).join(', ')}.`, 422);
    const company = get('company', t, input.companyId || existing?.companyId || list('company', t)[0]?.id) || fail('Empresa não encontrada.', 404);
    const contact = (input.contactId || existing?.contactId) ? (get('contact', t, input.contactId || existing.contactId) || fail('Cliente não encontrado.', 404)) : null;
    const regime = company.ivaRegime || 'geral';
    const tax = taxSettings(t);
    const items = list('item', t);

    const raw = input.lines || existing?.lines;
    if (!Array.isArray(raw) || !raw.length) fail('Adicione pelo menos uma linha.', 400);
    if (raw.length > 50) fail('Máximo de 50 linhas por documento.', 422);
    const lines = raw.map((l) => {
      const it = l.code ? items.find((x) => x.ref === l.code && x.companyId === company.id) : null; // completa a linha com o artigo do catálogo
      return { code: l.code ?? null, itemId: it?.id ?? l.itemId ?? null, description: String(l.description ?? it?.description ?? '').trim(),
        qty: Number(l.qty ?? 1), price: Number(l.price ?? it?.price ?? 0), discPct: Number(l.discPct ?? 0), ivaRate: Number(l.ivaRate ?? it?.ivaRate ?? tax.ivaRate) };
    });
    for (const l of lines) if (!l.description) fail('Todas as linhas precisam de descrição.', 400);

    const gdiscPct = Number(input.gdiscPct ?? existing?.gdiscPct ?? 0), retPct = Number(input.retPct ?? existing?.retPct ?? 0);
    const c = calc({ lines, regime, type, gdiscPct, retPct, cativoPct: contact?.cativoPct ?? 0 });
    const issue = String(input.issueDate || existing?.issueDate || today()).slice(0, 10);
    const terms = input.terms || existing?.terms || (type === 'PF' ? 'Pronto pagamento' : '45 dias');
    const data = {
      ...(existing || {}), kind: 'RECEBER', docType: type, serie: input.serie || String(issue.slice(0, 4)), draft: true, companyId: company.id,
      contactId: contact?.id ?? null, counterparty: contact ? contact.name.slice(0, 120) : '—', clientNif: contact?.nif ?? null,
      issueDate: issue, dueDate: calcDue(type, issue, terms), terms, notes: input.notes ?? existing?.notes ?? null, place: input.place ?? null,
      gdiscPct, retPct, retAmount: c.ret, cativoPct: c.cativoPct, cativoAmount: c.cativo,
      subtotal: c.net, ivaAmount: c.tax, grossTotal: c.total, amount: c.recv, paidAmount: existing?.paidAmount ?? 0,
      lines: c.rows.map((r, i) => ({ pos: i, code: r.code, itemId: r.itemId, description: r.description, qty: r.qty, price: r.price, discPct: r.discPct, ivaRate: r.ivaRate, net: r.net, tax: r.tax })),
      transport: type === 'GT' ? (input.transport ?? existing?.transport ?? {}) : null,
      delivery: type === 'EN' ? (input.delivery ?? existing?.delivery ?? {}) : null,
      originId: input.originId ?? existing?.originId ?? null, createdBy: existing?.createdBy || user.name,
      docNumber: existing?.docNumber || 'Rascunho',
    };
    return put('invoice', t, data);
  });
}

/** Regras que só se exigem na emissão (o rascunho pode estar incompleto). */
export function validateForEmit(inv, contact) {
  if (!contact) fail('Escolha ou crie um cliente.', 400);
  if (!inv.lines.length) fail('Adicione pelo menos uma linha com descrição.', 400);
  for (const l of inv.lines) if (!(l.qty > 0) || !(l.price > 0)) fail('Quantidade e preço têm de ser superiores a zero.', 400);
  if (inv.docType === 'GT') {
    if (!inv.transport?.loadDate) fail('Indique a data de carga.', 400);
    if (!inv.transport?.from?.addr || !inv.transport?.to?.addr) fail('Indique o endereço do local de carga e do local de entrega.', 400);
  }
  if (inv.docType === 'EN' && !inv.delivery?.date) fail('Indique a data de entrega.', 400);
}

// ---------- emissão ----------
function postSale(t, inv, user) {
  postEntry(t, { companyId: inv.companyId, date: inv.issueDate, source: 'billing', sourceType: 'invoice', sourceId: inv.id, user: user.name,
    description: `${TYPES[inv.docType].n} ${inv.docNumber} — ${inv.counterparty}`,
    lines: [{ code: ACC.CLIENTES, debit: inv.amount }, { code: ACC.RETENCOES, debit: inv.retAmount }, { code: ACC.IVA_DEDUTIVEL, debit: inv.cativoAmount },
      { code: inv.docType === 'FA' ? ACC.ADIANTAMENTOS : ACC.RECEITA, credit: r2(inv.subtotal) }, { code: ACC.IVA_LIQUIDADO, credit: r2(inv.ivaAmount) }] });
}

/** Emite um rascunho: número por série, hash encadeado e (se fiscal) lançamento. Atómico. */
export function emit(ctx, id) {
  const { t, user } = ctx;
  return tx(() => {
    const inv = get('invoice', t, id);
    if (!inv || !inv.draft) fail('Rascunho não encontrado.', 404);
    validateForEmit(inv, inv.contactId ? get('contact', t, inv.contactId) : null);
    const T = TYPES[inv.docType];
    inv.docNumber = nextDocNumber(t, inv.docType, inv.issueDate, inv.serie);
    inv.draft = false;
    if (T.fisc) {
      const prev = list('invoice', t).filter((d) => d.companyId === inv.companyId && d.docType === inv.docType && d.hash).sort((a, b) => b.eseq - a.eseq)[0];
      inv.eseq = (list('invoice', t).reduce((m, d) => Math.max(m, d.eseq || 0), 0)) + 1;
      inv.prevHash = prev ? prev.hash : '0';
      inv.hash = docHash(inv.issueDate, inv.docNumber, inv.grossTotal, inv.prevHash);
      const sig = sign(signedText(inv.issueDate, inv.docNumber, inv.grossTotal, inv.prevHash));
      if (sig) { inv.signature = sig.signature; inv.signKeyVersion = sig.version; }
    }
    inv.emittedAt = Date.now();
    put('invoice', t, inv);
    if (T.fisc && inv.docType !== 'NC') postSale(t, inv, user);
    if (T.autopaid) registerPayment(t, inv, { amount: inv.amount, date: inv.issueDate, method: 'dinheiro', user });
    if (inv.originId) { const o = get('invoice', t, inv.originId); if (o) { o.convertedTo = inv.docNumber; put('invoice', t, o); } }
    return get('invoice', t, inv.id);
  });
}

// ---------- recebimentos ----------
export function registerPayment(t, inv, o) {
  const late = r2(o.lateAmount ?? 0), amount = o.amount, date = String(o.date).slice(0, 10);
  const receipt = put('receipt', t, { docNumber: nextDocNumber(t, 'RC', date), invoiceId: inv.id, amount, lateAmount: late, paymentDate: date, paymentMethod: o.method });
  const bank = o.method === 'dinheiro' ? ACC.CAIXA : ACC.BANCOS;
  postEntry(t, { companyId: inv.companyId, date, source: 'billing', sourceType: 'receipt', sourceId: receipt.id, user: o.user.name,
    description: `Recebimento ${receipt.docNumber} — factura ${inv.docNumber}`,
    lines: [{ code: bank, debit: r2(amount + late) }, { code: ACC.CLIENTES, credit: amount }, { code: ACC.JUROS, credit: late }] });
  const paid = r2(inv.paidAmount + amount);
  inv.paidAmount = paid; inv.paidAt = paid >= inv.amount ? date : null;
  put('invoice', t, inv);
  return { invoice: inv, receipt };
}

/** Regista pagamento (total ou parcial). Com chargeLate cobra multa + juros de mora configurados. */
export function payInvoice(ctx, ref, input = {}) {
  const { t, user } = ctx;
  return tx(() => {
    const inv = getInvoice(t, ref);
    if (inv.draft || inv.cancelledAt) fail('Factura não encontrada.', 404);
    if (!PAY_TYPES.includes(inv.docType)) fail('Este tipo de documento não tem pagamentos.', 409);
    if (inv.paidAt) fail('Factura já liquidada.', 409);
    const open = r2(inv.amount - inv.paidAmount), amount = r2(input.amount ?? open);
    if (!(amount > 0) || amount > open) fail(`Valor inválido: em aberto ${open}.`, 422);
    const method = input.method || 'transferencia';
    if (!METHODS.includes(method)) fail(`Método inválido. Use: ${METHODS.join(', ')}.`, 422);
    const when = String(input.date || today()).slice(0, 10);
    if (when > today()) fail('A data do pagamento não pode ser futura.', 422);
    const late = input.chargeLate ? lateOf(t, inv, when, amount).total : 0;
    return registerPayment(t, inv, { amount, date: when, method, user, lateAmount: late });
  });
}

// ---------- conversão e anulação ----------
/** Pró-forma / encomenda emitida → factura (rascunho com origem). */
export function convert(ctx, id) {
  const { t } = ctx;
  const o = get('invoice', t, id);
  if (!o || o.draft || o.cancelledAt || !['PF', 'EN'].includes(o.docType) || o.convertedTo) fail('Só pró-formas e encomendas emitidas e por converter.', 409);
  return saveDraft(ctx, { docType: 'FT', companyId: o.companyId, contactId: o.contactId, issueDate: today(), terms: '30 dias', notes: `Origem: ${o.docNumber}`,
    gdiscPct: o.gdiscPct, retPct: o.retPct, originId: o.id, lines: o.lines });
}

/** Anula: documento fiscal → emite nota de crédito (e estorna o lançamento); outros → cancelamento simples. */
export function cancel(ctx, ref) {
  const { t, user } = ctx;
  return tx(() => {
    const inv = getInvoice(t, ref);
    if (inv.draft || inv.cancelledAt) fail('Documento não encontrado, em rascunho ou já anulado.', 404);
    if (inv.docType === 'NC') fail('Uma nota de crédito não pode ser anulada.', 409);
    if (inv.paidAmount > 0) fail('Documento com pagamentos não pode ser anulado.', 409);
    if (inv.docType === 'FR') fail('Factura-recibo já paga: emita a devolução por outro meio.', 409);
    let nc = null;
    if (TYPES[inv.docType]?.fisc) {
      const d = today();
      const draft = put('invoice', t, { kind: 'RECEBER', docType: 'NC', serie: d.slice(0, 4), draft: true, docNumber: 'Rascunho', companyId: inv.companyId, contactId: inv.contactId,
        counterparty: inv.counterparty, clientNif: inv.clientNif, issueDate: d, dueDate: d, terms: 'Pronto pagamento', notes: `Anula ${inv.docNumber}`, refNumber: inv.docNumber,
        gdiscPct: inv.gdiscPct, retPct: inv.retPct, retAmount: inv.retAmount, cativoPct: inv.cativoPct, cativoAmount: inv.cativoAmount, subtotal: inv.subtotal, ivaAmount: inv.ivaAmount,
        grossTotal: inv.grossTotal ?? inv.amount, amount: inv.amount, paidAmount: 0, lines: inv.lines, createdBy: user.name });
      nc = emit(ctx, draft.id);
    }
    const e = list('journal', t).find((j) => j.sourceType === 'invoice' && j.sourceId === inv.id && !j.reversedOfId && !j.reversed);
    if (e) reverseEntry(t, e.id, user.name);
    inv.cancelledAt = Date.now(); put('invoice', t, inv);
    return { anulada: get('invoice', t, inv.id), notaCredito: nc };
  });
}

// ---------- conformidade (subconjunto das verificações do original) ----------
export function compliance(t, companyId) {
  const co = get('company', t, companyId || list('company', t)[0]?.id);
  const fiscTypes = Object.keys(TYPES).filter((k) => TYPES[k].fisc);
  const emitted = list('invoice', t).filter((d) => d.kind === 'RECEBER' && !d.draft && fiscTypes.includes(d.docType) && (!companyId || d.companyId === companyId));
  const out = [];
  const add = (id, titulo, estado, detalhe) => out.push({ id, titulo, estado, detalhe });
  const okE = co && co.name && String(co.nif || '').trim().length >= 9;
  add('emitente', 'Identificação do emitente', okE ? 'ok' : 'falha', okE ? 'Nome e NIF da empresa preenchidos.' : 'Falta o NIF da empresa (mínimo 9 dígitos). É obrigatório em todas as facturas.');
  const noNif = emitted.filter((d) => String(d.clientNif || '').trim().length < 9);
  add('nif_cliente', 'NIF do cliente nas facturas emitidas', noNif.length ? 'aviso' : 'ok', noNif.length ? `${noNif.length} documento(s) sem NIF do cliente.` : 'Todos os documentos têm NIF do cliente.');

  // sequência sem buracos e sem datas a recuar, por empresa + tipo + série
  const groups = {}, gaps = [];
  for (const d of emitted.filter((x) => x.hash)) {
    const m = /^(\S+) (\S+)\/(\d+)$/.exec(d.docNumber);
    if (m) (groups[`${d.companyId}|${m[1]} ${m[2]}`] ??= []).push({ n: +m[3], date: d.issueDate, k: `${m[1]} ${m[2]}` });
  }
  for (const arr of Object.values(groups)) {
    arr.sort((a, b) => a.n - b.n);
    arr.forEach((x, i) => {
      if (x.n !== i + 1) gaps.push(`${x.k}/${i + 1} em falta`);
      else if (i && x.date < arr[i - 1].date) gaps.push(`${x.k}/${x.n} com data anterior à do documento ${arr[i - 1].n}`);
    });
  }
  add('sequencia', 'Numeração sequencial', gaps.length ? 'falha' : 'ok', gaps.length ? gaps.slice(0, 5).join('; ') : 'Sem buracos nem datas a recuar.');

  // integridade do hash encadeado
  const byType = {};
  for (const d of emitted.filter((x) => x.hash)) (byType[`${d.companyId}|${d.docType}`] ??= []).push(d);
  const bad = Object.values(byType).flatMap((g) => auditChain(g));
  add('hash', 'Integridade (hash encadeado)', bad.length ? 'falha' : 'ok', bad.length ? `Cadeia quebrada em: ${bad.join(', ')}` : 'Todos os documentos conferem com a cadeia de hash.');
  return { itens: out, aviso: 'O módulo de facturação NÃO está validado pela AGT.' };
}

// Cadastros: empresas do grupo, clientes (contactos) e artigos. Validações do ERP (NIF/BI, e-mail, telefone).
import { list, get, put } from './db.js';
import { fail, nifType, normNif, normPhone } from './rules.js';

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const strip = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

export const companies = (t) => list('company', t);
export const companyOf = (t, id) => get('company', t, id || companies(t)[0]?.id) || fail('Empresa não encontrada.', 404);

/** Dados fiscais do emitente (Facturação → configuração fiscal). */
export function saveCompanyFiscal(t, id, d) {
  const c = companyOf(t, id);
  if (d.nif !== undefined && !nifType(d.nif)) fail('NIF inválido (10 dígitos).', 422);
  if (d.ivaRegime !== undefined && !['geral', 'simplificado', 'exclusao'].includes(d.ivaRegime)) fail('Regime de IVA inválido (geral, simplificado, exclusao).', 422);
  for (const k of ['nif', 'ivaRegime', 'address', 'iban']) if (d[k] !== undefined) c[k] = k === 'nif' ? normNif(d[k]) : String(d[k]).trim();
  return put('company', t, c);
}

export function findContacts(t, q) {
  const s = strip(q);
  return list('contact', t).filter((c) => !s || strip(c.name).includes(s) || (c.nif || '').includes(normNif(q)) || strip(c.email).includes(s));
}

/** Cria/actualiza um cliente. Devolve { errors } em vez de lançar, para o agente corrigir só o dado errado. */
export function saveContact(t, d) {
  const errors = {};
  const name = String(d.name ?? '').trim();
  const nif = normNif(d.nif);
  const email = String(d.email ?? '').trim().toLowerCase();
  const phone = d.phone ? normPhone(d.phone) : null;
  if (name.length < 3) errors.name = 'Informe o nome / designação social';
  if (nif && !nifType(nif)) errors.nif = 'NIF/BI inválido (NIF: 10 dígitos; BI: 9 dígitos + 2 letras + 3 dígitos)';
  if (email && !EMAIL.test(email)) errors.email = 'E-mail inválido';
  if (d.phone && !phone) errors.phone = 'Telefone inválido (ex.: 923 000 000 ou +244 923 000 000)';
  const cativo = Number(d.cativoPct ?? 0);
  if (!(cativo >= 0 && cativo <= 100)) errors.cativoPct = 'IVA cativo entre 0 e 100';
  if (Object.keys(errors).length) return { errors };
  const prev = list('contact', t).find((c) => (nif && c.nif === nif) || c.name.toLowerCase() === name.toLowerCase());
  const c = {
    ...prev, name, nif: nif || prev?.nif || null, email: email || prev?.email || null, phone: phone || prev?.phone || null, whatsapp: phone || prev?.whatsapp || null,
    address: d.address ?? prev?.address ?? null, cativoPct: cativo || prev?.cativoPct || 0,
    notifyWhatsapp: d.notifyWhatsapp ?? prev?.notifyWhatsapp ?? true, notifyEmail: d.notifyEmail ?? prev?.notifyEmail ?? true,
    updatedAt: new Date().toISOString(),
  };
  return { errors: {}, contact: put('contact', t, c), created: !prev };
}

export const searchItems = (t, q) => {
  const s = strip(q);
  return list('item', t).filter((i) => !s || strip(i.ref + ' ' + i.description).includes(s));
};

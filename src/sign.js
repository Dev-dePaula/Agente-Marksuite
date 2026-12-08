// Assinatura RSA opcional dos documentos fiscais (certificação AGT). Sem chave configurada, só há hash encadeado.
import { createSign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

function privateKey() {
  if (process.env.SIGN_PRIVATE_KEY) return process.env.SIGN_PRIVATE_KEY.replace(/\n/g, '\n');
  const p = process.env.SIGN_PRIVATE_KEY_PATH;
  return p && existsSync(p) ? readFileSync(p, 'utf8') : null;
}

export function sign(text) {
  const pem = privateKey();
  if (!pem) return null;
  try {
    const s = createSign(process.env.SIGN_ALGO === 'RSA-SHA1' ? 'RSA-SHA1' : 'RSA-SHA256').update(text).sign(pem, 'base64');
    return { signature: s, version: process.env.SIGN_KEY_VERSION || '1' };
  } catch (e) { console.error('[sign]', e.message); return null; }
}

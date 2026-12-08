// Cliente da WhatsApp Cloud API (Meta). Separado do webhook para não criar ciclo de imports com o agente.
const GRAPH = 'https://graph.facebook.com/v21.0';

export const waEnabled = () => !!(process.env.WA_TOKEN && process.env.WA_PHONE_NUMBER_ID);

export async function waSend(to, message) {
  const res = await fetch(`${GRAPH}/${process.env.WA_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${process.env.WA_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, ...message }),
  });
  const data = await res.json();
  if (!res.ok) {
    console.error('[WA] erro ao enviar', res.status, JSON.stringify(data));
    throw new Error(data?.error?.message || 'WhatsApp HTTP ' + res.status);
  }
  return data;
}

export const sendText = (to, body) => waSend(to, { type: 'text', text: { body, preview_url: true } });

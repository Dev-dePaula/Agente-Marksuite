// O simulador (/, /api/*) permite conversar como qualquer utilizador, sem login: só pode responder a pedidos deste computador.
const PUBLIC = /^\/(webhook\/|d\/)/;
const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
const PROXY = ['cf-connecting-ip', 'x-forwarded-for', 'x-forwarded-host', 'forwarded', 'x-real-ip'];

export function allowed(req, pathname) {
  if (PUBLIC.test(pathname)) return true;
  const h = req.headers;
  if (!LOOPBACK.includes(req.socket.remoteAddress) || PROXY.some((k) => h[k])) return false;
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(h.host || '')) return false; // túneis e DNS rebinding trazem outro Host
  // um site aberto no navegador não consegue enviar JSON para cá sem autorização (CORS)
  return req.method !== 'POST' || String(h['content-type'] || '').startsWith('application/json');
}

import { appendFileSync, mkdirSync } from 'node:fs';

// Protótipo: grava e-mails e notificações SIMULADAS em data/outbox.log. Troque por SMTP/Resend depois.
export function logOutbox(channel, to, subject, body) {
  mkdirSync(new URL('../data/', import.meta.url), { recursive: true });
  appendFileSync(new URL('../data/outbox.log', import.meta.url),
    `[${new Date().toISOString()}] ${channel.toUpperCase()} -> ${to}\nAssunto: ${subject}\n${body}\n----------------------------------------\n`);
}

export function sendEmail(to, msg) {
  logOutbox('email', to, msg.subject, msg.text);
  console.log(`[email] "enviado" para ${to}: ${msg.subject}`);
}

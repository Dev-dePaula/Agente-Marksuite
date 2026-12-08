// Rotinas periódicas por empresa-cliente (equivalente ao `marksuite:daily` + agendador do Laravel e ao expiry watcher do protótipo anterior):
//  - retrato diário de KPIs (alimenta comparações e alertas);
//  - cobrança: lembretes A_VENCER / VENCIDA aos clientes (08h–19h Luanda, no máx. 1× por hora por empresa);
//  - avisa os utilizadores da empresa no WhatsApp do que foi feito e dos alertas de gravidade Alta.
import { setting, setSetting } from './db.js';
import { allTenants, allUsers, getSession, saveSession, PREFIX } from './store.js';
import { runDue } from './notify.js';
import { captureToday, alerts } from './analytics.js';
import { today } from './rules.js';

const push = (tenant, text, roles = null) => {
  for (const u of allUsers().filter((x) => x.tenant === tenant && (!roles || roles.includes(x.role)))) {
    const s = getSession(PREFIX + u.phone);
    s.outbox.push({ type: 'text', text });
    saveSession(s);
  }
};

export async function tick() {
  for (const { id: t } of allTenants()) {
    try {
      captureToday(t);
      const hour = new Date().toISOString().slice(0, 13); // AAAA-MM-DDTHH
      if (setting(t, 'lastCollections') !== hour) {
        const r = await runDue(t);
        if (!r.skipped) {
          setSetting(t, 'lastCollections', hour);
          if (r.enviadas) push(t, `🔔 Cobrança automática: enviei ${r.enviadas} lembrete(s) a clientes (${r.detalhe.map((d) => `${d.docNumber} ${d.evento}`).join(', ')}).`, ['DIRECTOR_GERAL', 'CFO']);
        }
      }
      if (setting(t, 'lastAlertDay') !== today()) {
        const alta = alerts(t, 30).filter((a) => a.nivel === 'Alta');
        setSetting(t, 'lastAlertDay', today());
        if (alta.length) push(t, `⚠️ Alertas (30 dias):\n${alta.slice(0, 5).map((a) => '• ' + a.texto).join('\n')}`, ['DIRECTOR_GERAL', 'CFO']);
      }
    } catch (e) { console.error('[scheduler]', t, e); }
  }
}

export function startScheduler(everyMs = 60_000) {
  tick();
  return setInterval(tick, everyMs);
}

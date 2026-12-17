// App passwords for mailboxes, on request (beta clients only, APP_PW_CLIENTS):
// the client ticks Google mailboxes that have their 2FA key and clicks Create
// app password; this signs each one in on our server (password + authenticator
// code) and creates one in Google Account -> App passwords. One at a time.
const { query } = require('./db');
const onboarding = require('./onboarding');
const gwbrowser = require('./gwbrowser');

const APP_PW_CLIENTS = ['mithmill', 'jubaer rahaman'];
const isAppPwClient = (u) => Boolean(u && u.role === 'client' &&
  [u.name, u.company].some((v) => APP_PW_CLIENTS.includes(String(v || '').trim().toLowerCase())));

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    for (let n = 0; n < 50; n += 1) {
      const { rows: [m] } = await query(`UPDATE mailboxes SET app_pw_status = 'running', app_pw_error = '', updated_at = now()
        WHERE id = (SELECT id FROM mailboxes WHERE app_pw_status = 'queued' ORDER BY updated_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id, email, password`);
      if (!m) break;
      try {
        const { appPassword } = await gwbrowser.createAppPassword({ email: m.email, password: onboarding.decrypt(m.password) });
        await query(`UPDATE mailboxes SET app_password = $2, app_pw_status = 'done', app_pw_error = '', app_pw_at = now(), updated_at = now() WHERE id = $1`,
          [m.id, onboarding.encrypt(appPassword)]);
      } catch (err) {
        const msg = String(err.message || err).replace(/\x1B\[[0-9;]*m/g, '').split('\n')[0].slice(0, 300);
        console.warn(`[apppw] ${m.email}: ${msg}`);
        await query(`UPDATE mailboxes SET app_pw_status = 'failed', app_pw_error = $2, updated_at = now() WHERE id = $1`, [m.id, msg]);
      }
    }
  } catch (err) {
    console.warn('[apppw] tick', err.message);
  } finally {
    running = false;
  }
}
const kick = () => { setTimeout(() => tick().catch(() => {}), 500); };
function start() {
  // Requests cut short by a restart go back in the queue.
  setTimeout(() => {
    query("UPDATE mailboxes SET app_pw_status = 'queued' WHERE app_pw_status = 'running'").then(kick).catch(() => {});
  }, 20000);
  setInterval(() => tick().catch(() => {}), 60e3);
}
module.exports = { APP_PW_CLIENTS, isAppPwClient, tick, kick, start };

// App passwords for mailboxes, on request (beta clients only, APP_PW_CLIENTS):
// the client ticks Google mailboxes that have their 2FA key and clicks Create
// app password; this signs each one in on our server (password + authenticator
// code) and creates one in Google Account -> App passwords. One at a time.
const { query } = require('./db');
const onboarding = require('./onboarding');
const gwbrowser = require('./gwbrowser');

const APP_PW_CLIENTS = ['mithmill', 'jubaer rahaman'];
// Also by login email or user id, which don't change when a name is edited.
const APP_PW_EMAILS = ['mdjubaerahammedkhan@gmail.com'];
const APP_PW_IDS = [183];
const isAppPwClient = (u) => Boolean(u && u.role === 'client' && (
  APP_PW_IDS.includes(Number(u.id))
  || APP_PW_EMAILS.includes(String(u.email || '').trim().toLowerCase())
  || [u.name, u.company].some((v) => APP_PW_CLIENTS.includes(String(v || '').trim().toLowerCase()))));


// "App passwords aren't available": sign in as the domain's admin mailbox (the
// client's, with its 2FA key) and allow 2-Step Verification in the Admin
// console. Once per domain per 6 hours. -> true when a setting was changed.
const domainTried = new Map();
async function fixDomain(m) {
  const domain = String(m.email).split('@')[1].toLowerCase();
  if (Date.now() - (domainTried.get(domain) || 0) < 6 * 3600e3) return false;
  domainTried.set(domain, Date.now());
  const { rows: [a] } = await query(`SELECT email, password FROM mailboxes WHERE user_id = $1 AND is_admin AND lower(split_part(email, '@', 2)) = $2
    AND password IS NOT NULL ORDER BY (totp_secret IS NOT NULL) DESC, id LIMIT 1`, [m.user_id, domain]);
  if (!a) { console.warn(`[apppw] ${domain}: no admin mailbox to fix the 2SV setting`); return false; }
  try {
    const r = await gwbrowser.allowAppPasswords({ email: a.email, password: onboarding.decrypt(a.password) });
    console.log(`[apppw] ${domain}: 2SV setting ${r.note}`);
    return r.changed;
  } catch (err) {
    console.warn(`[apppw] ${domain}: couldn't fix the 2SV setting as ${a.email}: ${String(err.message || err).split('\n')[0].slice(0, 300)}`);
    return false;
  }
}

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    for (let n = 0; n < 50; n += 1) {
      const { rows: [m] } = await query(`UPDATE mailboxes SET app_pw_status = 'running', app_pw_error = '', updated_at = now()
        WHERE id = (SELECT id FROM mailboxes WHERE app_pw_status = 'queued' AND updated_at <= now() ORDER BY updated_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id, email, password, user_id`);
      if (!m) break;
      try {
        const { appPassword } = await gwbrowser.createAppPassword({ email: m.email, password: onboarding.decrypt(m.password) });
        await query(`UPDATE mailboxes SET app_password = $2, app_pw_status = 'done', app_pw_error = '', app_pw_at = now(), updated_at = now() WHERE id = $1`,
          [m.id, onboarding.encrypt(appPassword)]);
      } catch (err) {
        const msg = String(err.message || err).replace(/\x1B\[[0-9;]*m/g, '').split('\n')[0].slice(0, 300);
        console.warn(`[apppw] ${m.email}: ${msg}`);
        if (err.diag) console.warn(`[apppw] ${m.email} page: ${JSON.stringify({ url: err.diag.url, title: err.diag.title, headings: err.diag.headings, buttons: err.diag.buttons, links: err.diag.links, text: err.diag.text })}`.slice(0, 2000));
        if (/app passwords aren.t available/i.test(msg) && await fixDomain(m)) {
          // The domain's 2SV setting was just turned on: try again in 10 minutes.
          await query(`UPDATE mailboxes SET app_pw_status = 'queued', app_pw_error = 'Turned on 2-Step Verification for the domain in the Admin console; trying again in 10 minutes', updated_at = now() + interval '10 minutes' WHERE id = $1`, [m.id]);
          continue;
        }
        await query(`UPDATE mailboxes SET app_pw_status = 'failed', app_pw_error = $2, updated_at = now() WHERE id = $1`, [m.id, msg]);
      }
    }
    // Password changes the client asked for: Google first, then our copy.
    for (let n = 0; n < 50; n += 1) {
      const { rows: [m] } = await query(`UPDATE mailboxes SET pw_status = 'running', pw_error = '', updated_at = now()
        WHERE id = (SELECT id FROM mailboxes WHERE pw_status = 'queued' AND pw_new IS NOT NULL ORDER BY updated_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING id, email, password, pw_new`);
      if (!m) break;
      try {
        await gwbrowser.changePassword({ email: m.email, password: onboarding.decrypt(m.password), newPassword: onboarding.decrypt(m.pw_new) });
        await query(`UPDATE mailboxes SET password = pw_new, pw_new = NULL, pw_status = 'done', pw_error = '', pw_at = now(), updated_at = now() WHERE id = $1`, [m.id]);
      } catch (err) {
        const msg = String(err.message || err).replace(/\x1B\[[0-9;]*m/g, '').split('\n')[0].slice(0, 300);
        console.warn(`[chpw] ${m.email}: ${msg}`);
        await query(`UPDATE mailboxes SET pw_status = 'failed', pw_error = $2, pw_new = NULL, updated_at = now() WHERE id = $1`, [m.id, msg]);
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
    query("UPDATE mailboxes SET app_pw_status = 'queued' WHERE app_pw_status = 'running'")
      .then(() => query("UPDATE mailboxes SET pw_status = 'queued' WHERE pw_status = 'running'"))
      .then(async () => {
        // One-off: retry mdjubaerstudio.com's failed app passwords with the Admin console fix.
        const { rowCount } = await query("INSERT INTO settings (key, value) VALUES ('apppw_retry_mdjubaer_20261217', now()::text) ON CONFLICT (key) DO NOTHING");
        if (rowCount) await query("UPDATE mailboxes SET app_pw_status = 'queued', app_pw_error = '', updated_at = now() WHERE user_id = 183 AND app_pw_status = 'failed' AND email ILIKE '%@mdjubaerstudio.com'");
      })
      .then(kick).catch(() => {});
  }, 20000);
  setInterval(() => tick().catch(() => {}), 60e3);
}
module.exports = { APP_PW_CLIENTS, isAppPwClient, tick, kick, start };

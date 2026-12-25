// Mithmill connect worker. Runs on one of our own computers: asks the portal for
// the next Google pre-warmed inbox to connect, signs it in to the sequencer's
// Google link in this computer's installed Google Chrome (a visible window, no
// disguises), and reports back. The portal starts and confirms each connection
// with the sequencer, so no sequencer API key is ever on this computer.
//
//   node worker.js --token mmw_...            (or set MITHMILL_WORKER_TOKEN)
//   options: --server https://client.mithmill.com   --once   --browser chrome|msedge
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');
const signin = require('./signin');

const VERSION = '1.0.0';
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const SERVER = String(arg('server', process.env.MITHMILL_SERVER || 'https://client.mithmill.com')).replace(/\/+$/, '');
const CHANNEL = arg('browser', process.env.MITHMILL_BROWSER || 'chrome');
const ONCE = process.argv.includes('--once');
const tokenFile = path.join(__dirname, '.token');
let TOKEN = arg('token', process.env.MITHMILL_WORKER_TOKEN || '');
if (TOKEN) fs.writeFileSync(tokenFile, TOKEN, { mode: 0o600 });
else if (fs.existsSync(tokenFile)) TOKEN = fs.readFileSync(tokenFile, 'utf8').trim();
if (!/^mmw_/.test(TOKEN)) { console.error('Run with --token mmw_... (from Admin → Pre-warmed → Laptops).'); process.exit(1); }

const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
async function api(method, p, body) {
  const r = await fetch(`${SERVER}/api/worker${p}`, {
    method, headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', 'X-Worker-Version': VERSION },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401) { console.error('The portal refused this token (removed or turned off?). Stopping.'); process.exit(1); }
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

async function runJob(job) {
  log(`Connecting ${job.email}`);
  let lastStep = '';
  const step = (s) => { lastStep = s; log(`  ${s}`); api('POST', `/jobs/${job.id}/step`, { step: s }).catch(() => {}); };
  // Live 2FA codes come from the portal (the key stays there).
  signin.setCodeLookup(async () => (await api('GET', `/jobs/${job.id}/code`)).code || null);
  const browser = await chromium.launch(process.env.MITHMILL_CHROME_PATH
    ? { executablePath: process.env.MITHMILL_CHROME_PATH, headless: !!process.env.MITHMILL_HEADLESS }
    : { channel: CHANNEL, headless: false });
  try {
    const context = await browser.newContext({ viewport: { width: 1200, height: 820 } });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    const work = signin.completeSignIn(page, job.authUrl, 'google', job.email, job.password, step);
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`Timed out at "${lastStep}"`)), 4 * 60 * 1000); });
    await Promise.race([work, timeout]).finally(() => clearTimeout(timer));
    const text = await signin.bodyText(page).catch(() => '');
    if (signin.appBlocked(text)) throw new Error(signin.appBlockedMsg(page.url()));
    step('Signed in; waiting for the sequencer to confirm');
    const r = await api('POST', `/jobs/${job.id}/result`, { ok: true, step: lastStep });
    log(`  → ${r.status}${r.note ? ` (${r.note})` : ''}`);
  } catch (err) {
    let diag = null;
    try { const pages = browser.contexts()[0] && browser.contexts()[0].pages(); if (pages && pages[0]) diag = await signin.diag(pages[0]); } catch {}
    const r = await api('POST', `/jobs/${job.id}/result`, { ok: false, error: err.message, step: lastStep, diag }).catch((e) => ({ status: `report failed: ${e.message}` }));
    log(`  ✗ ${err.message} → ${r.status}`);
  } finally {
    await browser.close().catch(() => {});
  }
}

(async () => {
  log(`Mithmill connect worker ${VERSION} → ${SERVER} (browser: ${CHANNEL})`);
  for (;;) {
    let next;
    try { next = await api('POST', '/next'); } catch (err) { log(`Portal unreachable: ${err.message}`); await signin.sleep(30000); continue; }
    if (next.job) await runJob(next.job);
    else { log(`Waiting ${next.wait}s: ${next.reason}`); if (ONCE) break; await signin.sleep(Math.max(5, Math.min(900, next.wait || 60)) * 1000); }
    if (ONCE && next.job) break;
  }
})();

// Automatic Google Workspace setup (beta, only for the clients in
// AUTO_CLIENTS for now). A Google Workspace order placed with the automatic
// form gets one gw_setups row per domain, worked through by tick():
//
//   create    POST /workspaces on our reseller platform (first user = admin)
//   users     POST /workspaces/{id}/users for everyone else
//   dns       in Cloudflare: MX smtp.google.com, SPF and DMARC (other MX
//             records removed)
//   admin     headless browser (gwbrowser.js): sign in to the Admin console
//             as the domain's admin, accept the first-run screens, read the
//             verification TXT code there, add it in Cloudflare, click Verify
//             (the reseller's own verification code isn't used)
//   verifying GET domain-status until Google verifies the domain (the admin
//             step runs again after 2 hours unverified, up to 3 times)
//   twofa     each user (admin first): sign in to their Google Account, add an
//             authenticator through "Can't scan it?", save the key on the
//             mailbox (the portal shows its codes), turn 2-Step Verification
//             on. A user that fails twice is skipped (key attachable by hand).
//             The client is told the mailboxes are ready after this step.
//   plusvibe  when the client has PlusVibe on their Sequencers page: mark
//             PlusVibe's Google app Trusted in the Admin console (API controls),
//             then queue every mailbox to connect there (connector.js signs
//             each one in, typing its 2FA code)
//   dkim      Admin console → Gmail → Authenticate email: generate the key,
//             add it in Cloudflare, start authentication. New domains get
//             DKIM up to 48 h after Gmail is on: retried every 6 h for 3 days
//   ready     done
//
// Each mailbox is added to the client's Mailboxes as soon as it exists, with
// its password (encrypted). The reseller platform's URL and API key are set by
// the owner under Settings and kept in the settings table (key encrypted).
const crypto = require('crypto');
const { query } = require('./db');
const onboarding = require('./onboarding');
const cloudflare = require('./cloudflare');
const gwbrowser = require('./gwbrowser');
const plusvibe = require('./plusvibe');
const totp = require('./totp');

// Who sees the automatic form: client accounts named or with company "mithmill".
const AUTO_CLIENTS = ['mithmill'];
const isAutoClient = (u) => Boolean(u && u.role === 'client' &&
  [u.name, u.company].some((v) => AUTO_CLIENTS.includes(String(v || '').trim().toLowerCase())));

const MAX_ATTEMPTS = 6;
const VERIFY_GIVE_UP_HOURS = 72;

async function config() {
  const { rows } = await query("SELECT key, value FROM settings WHERE key IN ('gw_api_url', 'gw_api_key', 'gw_plan')");
  const v = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  let key = '';
  try { key = v.gw_api_key ? onboarding.decrypt(Buffer.from(v.gw_api_key, 'base64')) : ''; } catch { key = ''; }
  return { url: (v.gw_api_url || '').replace(/\/+$/, ''), key, plan: v.gw_plan || 'business_starter' };
}
async function save({ url, key, plan }) {
  const set = (k, val) => query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [k, val]);
  await set('gw_api_url', url);
  await set('gw_plan', plan || 'business_starter');
  if (key) await set('gw_api_key', onboarding.encrypt(key).toString('base64'));
}

class GwError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body || {}; }
}

// The base URL may be given with or without /api/v1.
const base = (url) => (/\/api\/v1$/.test(url) ? url : `${url}/api/v1`);

async function api(cfg, method, path, body, timeout = 60000) {
  if (!cfg.url || !cfg.key) throw new GwError('The Workspace reseller API isn\'t set up yet (Settings → Google Workspace automation).', 0);
  let res;
  try {
    res = await fetch(`${base(cfg.url)}${path}`, {
      method,
      headers: { 'X-API-Key': cfg.key, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    throw new GwError(`Couldn't reach the reseller platform (${err.cause?.code || err.message})`, 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    let msg = data.error || `The reseller platform answered ${res.status}`;
    if (res.status === 403 && /ip/i.test(msg)) msg += '. Whitelist our server\'s IP for this API key on the reseller platform.';
    throw new GwError(msg, res.status, data);
  }
  return data;
}

// -> { name, your_ip } (your_ip is the address the platform sees: the one to whitelist)
async function test(cfg) {
  const c = cfg || await config();
  try {
    return await api(c, 'GET', '/me', null, 15000);
  } catch (err) {
    // Tell the owner which IP to whitelist even when the key is refused.
    if (err.status === 403 || err.status === 401) {
      const ip = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(5000) })
        .then((r) => r.json()).then((j) => j.ip).catch(() => '');
      if (ip) err.message += ` (our server's IP: ${ip})`;
    }
    throw err;
  }
}

// ------------------------------------------------------------------ order

const USERNAME = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
function genPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(12);
  let p = '';
  for (const b of bytes) p += chars[b % chars.length];
  return `${p}!${crypto.randomInt(10, 99)}`;
}

// Checks the automatic form's domains/users for a client.
// -> [{ domain, domain_id, zone_id, users: [{ username, first_name, last_name, password, is_admin }] }]
async function validateOrder(userId, raw, loginEmail) {
  if (!Array.isArray(raw) || !raw.length) throw new Error('Add at least one domain');
  if (raw.length > 50) throw new Error('Up to 50 domains per order');
  const { rows: doms } = await query('SELECT id, domain, cf_zone_id FROM domains WHERE user_id = $1 AND cf_zone_id IS NOT NULL', [userId]);
  const byName = new Map(doms.map((d) => [d.domain.toLowerCase(), d]));
  const { rows: busy } = await query("SELECT domain FROM gw_setups WHERE user_id = $1 AND step <> 'failed'", [userId]);
  const taken = new Set(busy.map((b) => b.domain));
  const seen = new Set();
  return raw.map((d, i) => {
    const name = String(d && d.domain || '').trim().toLowerCase();
    const dom = byName.get(name);
    if (!dom) throw new Error(`Domain ${i + 1}: choose one of your domains on our Cloudflare`);
    if (seen.has(name)) throw new Error(`${name} is listed twice`);
    if (taken.has(name)) throw new Error(`${name} already has a Google Workspace being set up`);
    if (String(loginEmail || '').toLowerCase().endsWith(`@${name}`)) {
      throw new Error(`${name}: Google needs a recovery email outside the domain, and your login email is on it. Use another domain.`);
    }
    seen.add(name);
    const users = Array.isArray(d.users) ? d.users : [];
    if (!users.length) throw new Error(`${name}: add at least one user`);
    if (users.length > 100) throw new Error(`${name}: up to 100 users per domain`);
    const names = new Set();
    return {
      domain: name, domain_id: dom.id, zone_id: dom.cf_zone_id,
      users: users.map((u, j) => {
        const where = `${name}, user ${j + 1}`;
        const username = String(u.username || '').trim().toLowerCase().replace(/@.*$/, '');
        const first = String(u.first_name || '').trim().slice(0, 60);
        const last = String(u.last_name || '').trim().slice(0, 60);
        const password = String(u.password || '');
        if (!USERNAME.test(username)) throw new Error(`${where}: the username can use letters, numbers, dots, dashes and underscores`);
        if (names.has(username)) throw new Error(`${where}: ${username}@${name} is listed twice`);
        names.add(username);
        if (!first || !last) throw new Error(`${where}: add the first and last name`);
        if (password && (password.length < 8 || password.length > 100)) throw new Error(`${where}: the password needs 8 to 100 characters`);
        return { username, first_name: first, last_name: last, password: password || genPassword(), is_admin: j === 0 };
      }),
    };
  });
}

// Saves the setups for an order (passwords encrypted) and starts the worker.
async function createSetups(orderId, userId, domains) {
  for (const d of domains) {
    const users = d.users.map((u) => ({ ...u, password: onboarding.encrypt(u.password).toString('base64'), done: false, error: '' }));
    await query(
      `INSERT INTO gw_setups (order_id, user_id, domain_id, domain, zone_id, users) VALUES ($1, $2, $3, $4, $5, $6)`,
      [orderId, userId, d.domain_id, d.domain, d.zone_id, JSON.stringify(users)]);
  }
  kick();
}


// ------------------------------------------------------------------ import

// A Workspace that already exists (created elsewhere, or the client's own
// tenant): the admin uploads its users as a CSV and ticks what's still to do.
// The reseller platform isn't used; every step runs in the Admin console as
// the domain's admin.
const IMPORT_STEPS = ['users', 'dns', 'verify', 'twofa', 'sequencer', 'dkim'];
// Which import step each worker step is.
const STEP_KEY = { users: 'users', dns: 'dns', admin: 'verify', verifying: 'verify', twofa: 'twofa', plusvibe: 'sequencer', dkim: 'dkim' };
const ORDER = ['create', 'users', 'dns', 'admin', 'twofa', 'plusvibe', 'dkim', 'ready'];
// An imported Workspace: verify the domain and turn DKIM on first, then add the users
// (Google doesn't create users on a domain that isn't verified yet).
const IMPORT_ORDER = ['dns', 'admin', 'dkim', 'users', 'twofa', 'plusvibe', 'ready'];
const orderFor = (s) => (s.source === 'import' ? IMPORT_ORDER : ORDER);
// The step after `step` in this setup's order, skipping what's skipped.
function nextAfter(s, step) {
  // Users added before DKIM (its key wasn't offered yet): DKIM comes next.
  if (s.source === 'import' && step === 'users' && !s.dkim_at && !skipped(s, 'dkim')) return 'dkim';
  const order = orderFor(s);
  const i = order.indexOf(step === 'verifying' ? 'admin' : step);
  return firstToDo(s, order[Math.min(i + 1, order.length - 1)]);
}
const skipped = (s, step) => String(s.skip || '').split(',').includes(STEP_KEY[step]);
// The first step at or after `step` that isn't skipped.
function firstToDo(s, step) {
  const order = orderFor(s);
  let i = order.indexOf(step === 'verifying' ? 'admin' : step);
  if (i < 0) return step;
  while (order[i] !== 'ready' && skipped(s, order[i])) i += 1;
  return step === 'verifying' && order[i] === 'admin' ? 'verifying' : order[i];
}

// RFC 4180-ish: commas or semicolons, quotes, CRLF.
function parseCsv(text) {
  const src = String(text || '').replace(/^﻿/, '');
  const first = src.split(/\r?\n/)[0] || '';
  const sep = (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ';' : (first.includes('\t') && !first.includes(',') ? '\t' : ',');
  const rows = [];
  let row = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (q) {
      if (c === '"' && src[i + 1] === '"') { cell += '"'; i += 1; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i += 1;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.map((r) => r.map((x) => x.trim())).filter((r) => r.some(Boolean));
}

const COLS = {
  email: /^(e-?mail|email address|primary email|mailbox|user ?email|address)$/,
  username: /^(user ?name|login|user)$/,
  domain: /^domain( name)?$/,
  first_name: /^(first ?name|first|given ?name)$/,
  last_name: /^(last ?name|last|surname|family ?name)$/,
  name: /^(full ?name|name|display ?name)$/,
  password: /^(password|pass|pwd)$/,
  admin: /^(admin|is ?admin|role|type|super ?admin)$/,
  totp: /^(2fa|2fa ?key|2fa ?secret|totp|totp ?secret|authenticator|authenticator ?key|otp|secret)$/,
};
const yes = (v) => /^(y|yes|true|1|admin|super ?admin|x|✓|✔)$/i.test(String(v || '').trim());

// -> [{ domain, domain_id, zone_id, users }] ready for createImport, or throws with the row.
async function validateImport(userId, csvText, pending) {
  const todo = IMPORT_STEPS.filter((k) => pending.includes(k));
  const rows = parseCsv(csvText);
  if (rows.length < 2) throw new Error('The CSV needs a header row and at least one user');
  const head = rows[0].map((h) => h.toLowerCase().replace(/[_*:]/g, ' ').replace(/\s+/g, ' ').trim());
  const col = {};
  for (const [k, re] of Object.entries(COLS)) { const i = head.findIndex((h) => re.test(h)); if (i >= 0) col[k] = i; }
  if (col.email === undefined && (col.username === undefined || col.domain === undefined)) throw new Error('The CSV needs an email column (or username and domain columns)');
  if (col.admin === undefined) throw new Error('Add an "admin" column: yes for the domain\'s admin, empty for the others');
  const byDomain = new Map();
  rows.slice(1).forEach((r, n) => {
    const line = `Row ${n + 2}`;
    const get = (k) => (col[k] === undefined ? '' : String(r[col[k]] || '').trim());
    let username = get('username').toLowerCase();
    let domain = get('domain').toLowerCase();
    const email = get('email').toLowerCase();
    if (email) { const m = email.match(/^([^@\s]+)@([a-z0-9.-]+\.[a-z]{2,})$/); if (!m) throw new Error(`${line}: "${email}" isn't an email`); [, username, domain] = m; }
    username = username.replace(/@.*$/, '');
    if (!USERNAME.test(username)) throw new Error(`${line}: the username can use letters, numbers, dots, dashes and underscores`);
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw new Error(`${line}: no domain`);
    let first = get('first_name');
    let last = get('last_name');
    if ((!first || !last) && get('name')) { const parts = get('name').split(/\s+/); first = first || parts[0]; last = last || parts.slice(1).join(' ') || parts[0]; }
    const password = get('password');
    if (password && (password.length < 8 || password.length > 100)) throw new Error(`${line}: the password needs 8 to 100 characters`);
    let key = null;
    if (get('totp')) {
      const p = totp.parseOne(get('totp'));
      if (!p) throw new Error(`${line}: the 2FA key isn't a valid authenticator key`);
      key = p.cfg;
    }
    const d = byDomain.get(domain) || { domain, users: [] };
    if (d.users.some((u) => u.username === username)) throw new Error(`${line}: ${username}@${domain} is listed twice`);
    d.users.push({ username, first_name: first.slice(0, 60), last_name: last.slice(0, 60), password, is_admin: yes(get('admin')), key, line });
    byDomain.set(domain, d);
  });
  if (byDomain.size > 500) throw new Error('Up to 500 domains per upload');
  const { rows: doms } = await query('SELECT id, domain, cf_zone_id FROM domains WHERE user_id = $1', [userId]);
  const known = new Map(doms.map((d) => [d.domain.toLowerCase(), d]));
  const { rows: busy } = await query("SELECT domain FROM gw_setups WHERE user_id = $1 AND step NOT IN ('failed', 'ready')", [userId]);
  const taken = new Set(busy.map((b) => b.domain));
  const needsDns = todo.some((k) => ['dns', 'verify', 'dkim'].includes(k));
  const signsIn = todo.length > 0;
  // Domains not on the client's Domains page yet: found straight in our Cloudflare account.
  let zones = null;
  if (needsDns && [...byDomain.keys()].some((name) => !(known.get(name) && known.get(name).cf_zone_id))) {
    try { zones = await cloudflare.listZones(); } catch (err) { throw new Error(`Couldn't read our Cloudflare account: ${err.message}`); }
  }
  const { rows: elsewhere } = await query('SELECT d.domain, COALESCE(NULLIF(u.company, \'\'), u.name, u.email) AS who FROM domains d JOIN users u ON u.id = d.user_id WHERE d.user_id <> $1 AND lower(d.domain) = ANY($2)',
    [userId, [...byDomain.keys()]]);
  const owner = new Map(elsewhere.map((r) => [r.domain.toLowerCase(), r.who]));
  return [...byDomain.values()].map((d) => {
    const admins = d.users.filter((u) => u.is_admin);
    if (admins.length !== 1) throw new Error(`${d.domain}: mark exactly one admin (found ${admins.length})`);
    if (d.users.length > 300) throw new Error(`${d.domain}: up to 300 users per domain`);
    if (taken.has(d.domain)) throw new Error(`${d.domain} already has a Workspace setup in progress`);
    const dom = known.get(d.domain);
    const zone = (dom && dom.cf_zone_id) || (zones && zones.get(d.domain)) || '';
    if (needsDns && !zone) throw new Error(`${d.domain} isn't on our Cloudflare account. Add it there (or on the client's Domains page), or untick DNS, domain verification and DKIM`);
    if (!dom && owner.has(d.domain)) throw new Error(`${d.domain} is on another client's Domains page (${owner.get(d.domain)})`);
    for (const u of d.users) {
      const where = `${u.line} (${u.username}@${d.domain})`;
      const creating = todo.includes('users') && !u.is_admin;
      if ((!u.first_name || !u.last_name) && creating) throw new Error(`${where}: add the first and last name`);
      if (!u.password && signsIn && (u.is_admin || !creating)) throw new Error(`${where}: add the password (we sign in as this mailbox)`);
      if (!u.password) u.password = genPassword();
    }
    return { domain: d.domain, domain_id: dom ? dom.id : null, zone_id: zone, users: d.users, todo };
  });
}

async function createImport(userId, domains) {
  const ids = [];
  for (const d of domains) {
    // The domain joins the client's Domains page (with its Cloudflare zone) if it isn't there.
    if (!d.domain_id) {
      const { rows: [dr] } = await query(
        `INSERT INTO domains (user_id, domain, inbox_type, cf_zone_id, cf_status) VALUES ($1, $2, 'google_workspace', NULLIF($3, ''), CASE WHEN $3 <> '' THEN 'active' END)
         ON CONFLICT (user_id, domain) DO UPDATE SET cf_zone_id = COALESCE(domains.cf_zone_id, EXCLUDED.cf_zone_id) RETURNING id`,
        [userId, d.domain, d.zone_id]);
      d.domain_id = dr.id;
    } else if (d.zone_id) {
      await query('UPDATE domains SET cf_zone_id = $2 WHERE id = $1 AND cf_zone_id IS NULL', [d.domain_id, d.zone_id]);
    }
    // 2FA not ticked: still turn it on for the admin (the server signs in as the admin).
    const skip = IMPORT_STEPS.filter((k) => !d.todo.includes(k)).map((k) => (k === 'twofa' ? 'twofa_users' : k));
    const users = d.users.map((u) => ({
      username: u.username, first_name: u.first_name, last_name: u.last_name, is_admin: u.is_admin,
      password: onboarding.encrypt(u.password).toString('base64'),
      // The admin exists; the others too unless "create users" is ticked.
      done: u.is_admin || !d.todo.includes('users'), error: '',
      totp_done: Boolean(u.key) || undefined,
      // A 2FA key for a user still to be created: saved on its mailbox once it exists.
      totp_key: u.key && !(u.is_admin || !d.todo.includes('users')) ? sealTotp(u.key).toString('base64') : undefined,
    }));
    const s0 = { skip: skip.join(','), source: 'import' };
    const step = firstToDo(s0, 'dns');
    const { rows: [row] } = await query(
      `INSERT INTO gw_setups (order_id, user_id, domain_id, domain, zone_id, users, source, skip, step, state, verified_at)
       VALUES (NULL, $1, $2, $3, $4, $5, 'import', $6, $7, 'Imported from CSV', $8) RETURNING *`,
      [userId, d.domain_id, d.domain, d.zone_id, JSON.stringify(users), skip.join(','), step, skip.includes('verify') ? new Date() : null]);
    for (const [i, u] of users.entries()) {
      if (!u.done) continue;
      await addMailbox(row, u);
      const key = d.users[i].key;
      if (key) await query('UPDATE mailboxes SET totp_secret = $3, totp_set_at = now(), updated_at = now() WHERE user_id = $1 AND lower(email) = lower($2)',
        [userId, `${u.username}@${d.domain}`, sealTotp(key)]);
    }
    ids.push(row.id);
  }
  kick();
  return ids;
}

// ------------------------------------------------------------------ worker

const pw = (u) => onboarding.decrypt(Buffer.from(u.password, 'base64'));
const save1 = (id, fields) => {
  const keys = Object.keys(fields);
  return query(`UPDATE gw_setups SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`,
    [id, ...keys.map((k) => (k === 'users' ? JSON.stringify(fields[k]) : fields[k]))]);
};

async function addMailbox(s, u) {
  await query(
    `INSERT INTO mailboxes (user_id, order_id, email, password, is_admin, inbox_type, created_on)
     VALUES ($1, $2, $3, $4, $5, 'google_workspace', current_date)
     ON CONFLICT (user_id, email) DO UPDATE SET password = EXCLUDED.password, is_admin = EXCLUDED.is_admin, updated_at = now()`,
    [s.user_id, s.order_id, `${u.username}@${s.domain}`, onboarding.encrypt(pw(u)), u.is_admin]);
}

async function stepCreate(cfg, s) {
  const { rows: [client] } = await query('SELECT name, company, email FROM users WHERE id = $1', [s.user_id]);
  const admin = s.users.find((u) => u.is_admin);
  let out;
  try {
    out = await api(cfg, 'POST', '/workspaces', {
      domain: s.domain,
      plan: cfg.plan,
      seats: s.users.length,
      client_reference: `mithmill-setup-${s.id}`,
      customer: { company: client.company || client.name || s.domain, email: client.email },
      admin: { first_name: admin.first_name, last_name: admin.last_name, username: admin.username, password: pw(admin) },
    }, 180000);
  } catch (err) {
    // Taking long: the workspace may still be created. Keep its id and check later.
    if (err.status === 504 && err.body.workspace_id) {
      await save1(s.id, { workspace_id: String(err.body.workspace_id), step: 'users', state: 'Google is still creating the workspace' });
      return;
    }
    throw err;
  }
  const w = out.data || {};
  if (w.status === 'failed') throw new GwError('The reseller platform couldn\'t create the workspace', 422);
  await save1(s.id, { workspace_id: String(w.id), state: w.status || '' });
  if (w.status && w.status !== 'active') { await save1(s.id, { step: 'users' }); return; } // stepUsers waits for it
  admin.done = true;
  await addMailbox(s, admin);
  await save1(s.id, { step: 'users', users: s.users, state: '' });
}

async function stepUsers(cfg, s) {
  if (s.source === 'import') return stepUsersAdminConsole(s);
  // A workspace from a 504 is checked until it's active.
  if (!s.users.find((u) => u.is_admin).done) {
    const { data: w } = await api(cfg, 'GET', `/workspaces/${s.workspace_id}`);
    if (w.status === 'failed') throw new GwError('The reseller platform couldn\'t create the workspace', 422);
    if (w.status !== 'active') { await save1(s.id, { state: `Workspace ${w.status || 'pending'}` }); return false; }
    const admin = s.users.find((u) => u.is_admin);
    admin.done = true;
    await addMailbox(s, admin);
  }
  for (const u of s.users.filter((x) => !x.done)) {
    try {
      await api(cfg, 'POST', `/workspaces/${s.workspace_id}/users`,
        { username: u.username, first_name: u.first_name, last_name: u.last_name, password: pw(u) });
    } catch (err) {
      if (!(err.status === 422 && /exist/i.test(err.message))) {
        u.error = err.message;
        await save1(s.id, { users: s.users });
        throw err;
      }
    }
    u.done = true;
    u.error = '';
    await addMailbox(s, u);
    await save1(s.id, { users: s.users });
  }
  await save1(s.id, { step: 'dns', state: '' });
  return true;
}

// Accounts Google made from the name instead of the CSV address (andrew -> andrewscott,
// andrewscott1) in earlier runs: these get deleted. Never the admin or any CSV address.
function wrongFor(s) {
  return (local) => {
    const l = String(local).toLowerCase();
    if (s.users.some((u) => u.username.toLowerCase() === l)) return false;
    return s.users.some((u) => {
      const base = `${u.first_name}${u.last_name}`.toLowerCase().replace(/[^a-z0-9]/g, '');
      return base && new RegExp(`^${base}\\d*$`).test(l);
    });
  };
}

// One clean-up pass per imported domain (also for ones already past adding users).
async function cleanupWrong(s) {
  if (s.source !== 'import' || skipped(s, 'users')) return;
  const key = `gw_cleanup3_${s.id}`;
  const { rows: [done] } = await query('SELECT 1 FROM settings WHERE key = $1', [key]);
  if (done) return;
  const admin = s.users.find((u) => u.is_admin);
  if (!admin) return;
  try {
    const r = await gwbrowser.createUsers({ email: `${admin.username}@${s.domain}`, password: pw(admin), domain: s.domain, users: [], wrong: wrongFor(s),
      step: (t) => { save1(s.id, { state: t }).catch(() => {}); } });
    const found = r.found || [];
    console.log(`[gworkspace] setup ${s.id} ${s.domain}: accounts ${found.join(', ') || '(none read)'}; wrong accounts deleted: ${(r.deleted || []).join(', ') || 'none'}`);
    // Users marked added that aren't really there (read only when the list showed the admin): add them again.
    if (found.includes(admin.username.toLowerCase())) {
      const missing = s.users.filter((u) => u.done && !u.is_admin && !found.includes(u.username.toLowerCase()));
      if (missing.length) {
        for (const u of missing) { u.done = false; u.totp_done = false; u.totp_tries = 0; u.totp_error = ''; }
        await query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, JSON.stringify({ at: new Date(), found, deleted: r.deleted || [] })]);
        await save1(s.id, { users: s.users, step: 'users', attempts: 0, error: '', next_at: new Date(), state: `Adding again: ${missing.map((u) => u.username).join(', ')}` });
        console.log(`[gworkspace] setup ${s.id} ${s.domain}: not in the Admin console, adding again: ${missing.map((u) => u.username).join(', ')}`);
        return true;
      }
    }
    await query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, JSON.stringify({ at: new Date(), found, deleted: r.deleted || [] })]);
  } catch (err) {
    console.warn(`[gworkspace] setup ${s.id} ${s.domain} clean-up: ${String(err.message).split('\n')[0]}`);
  }
}

// An imported Workspace: the users are added in its Admin console, signed in as the admin.
async function stepUsersAdminConsole(s) {
  const admin = s.users.find((u) => u.is_admin);
  const todo = s.users.filter((u) => !u.done);
  let res = {};
  // Added through the form but Google never created them (it drops some silently):
  // send them as a CSV through Bulk update users instead, with their passwords.
  // The form route is off by default now (GW_BULK=off brings it back): Google stopped creating users added that way.
  if (todo.length && process.env.GW_BULK !== 'off') {
    const upload = !todo.every((u) => u.bulk_at && Date.now() - new Date(u.bulk_at).getTime() < 3 * 3600e3);
    try {
      res = await gwbrowser.bulkUsers({
        email: `${admin.username}@${s.domain}`, password: pw(admin), domain: s.domain, upload,
        users: todo.map((u) => ({ username: u.username, first_name: u.first_name, last_name: u.last_name, password: pw(u) })),
        step: (t) => { save1(s.id, { state: t }).catch(() => {}); },
        created: async (x) => {
          const u = s.users.find((y) => y.username === x.username);
          u.done = true;
          u.error = '';
          await addMailbox(s, u);
          await save1(s.id, { users: s.users });
        },
      });
    } catch (err) {
      if (err.diag) await save1(s.id, { diag: JSON.stringify(err.diag) });
      const e = new GwError(String(err.message || err).replace(/\x1B\[[0-9;]*m/g, '').split('\n')[0], 0);
      if (s.attempts + 1 >= ADMIN_ATTEMPTS + 1) e.final = true;
      throw e;
    }
    if (upload) { for (const u of todo) if (!u.done) u.bulk_at = new Date().toISOString(); await save1(s.id, { users: s.users }); }
    if (res.pending.length) {
      await save1(s.id, { diag: JSON.stringify({ url: 'bulk upload', trail: (res.trail || []).slice(-12), shot: res.shot || undefined }),
        state: `Bulk upload sent; Google hasn't created ${res.pending.map((x) => `${x}@${s.domain}`).join(', ')} yet; looking again in 15 minutes`,
        next_at: new Date(Date.now() + 15 * 60e3) });
      return false;
    }
    await save1(s.id, { step: 'dns', state: `${s.users.length} user${s.users.length === 1 ? '' : 's'} in the Admin console` });
    return true;
  }
  if (todo.length) {
    try {
      res = await gwbrowser.createUsers({
        email: `${admin.username}@${s.domain}`, password: pw(admin), domain: s.domain,
        users: todo.map((u) => ({ username: u.username, first_name: u.first_name, last_name: u.last_name, password: pw(u), submitted: Boolean(u.submitted_at) })),
        submitted: async (x) => {
          const u = s.users.find((y) => y.username === x.username);
          if (!u.submitted_at) { u.submitted_at = new Date().toISOString(); await save1(s.id, { users: s.users }); }
        },
        step: (t) => { save1(s.id, { state: t }).catch(() => {}); },
        wrong: wrongFor(s),
        created: async (x) => {
          const u = s.users.find((y) => y.username === x.username);
          u.done = true;
          u.error = '';
          await addMailbox(s, u);
          if (u.totp_key) {
            await query('UPDATE mailboxes SET totp_secret = $3, totp_set_at = now(), updated_at = now() WHERE user_id = $1 AND lower(email) = lower($2)',
              [s.user_id, `${u.username}@${s.domain}`, Buffer.from(u.totp_key, 'base64')]);
            delete u.totp_key;
          }
          await save1(s.id, { users: s.users });
        },
      });
    } catch (err) {
      if (err.diag) await save1(s.id, { diag: JSON.stringify(err.diag) });
      const e = new GwError(String(err.message || err).replace(/\x1B\[[0-9;]*m/g, '').split('\n')[0], 0);
      if (s.attempts + 1 >= ADMIN_ATTEMPTS + 1) e.final = true;
      throw e;
    }
    await query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [`gw_cleanup2_${s.id}`, JSON.stringify({ at: new Date(), deleted: res.deleted || [] })]);
    if ((res.deleted || []).length) console.log(`[gworkspace] setup ${s.id} ${s.domain}: wrong accounts deleted: ${res.deleted.join(', ')}`);
    if ((res.pending || []).length) {
      const waiting = s.users.filter((u) => !u.done && u.submitted_at);
      const oldest = Math.min(...waiting.map((u) => new Date(u.submitted_at).getTime()));
      if (Date.now() - oldest > 26 * 3600e3) throw Object.assign(new GwError(`Admin console: Google still hasn't created ${res.pending.join(', ')} after a day`, 0), { final: true });
      if (res.trail) await save1(s.id, { diag: JSON.stringify({ url: 'waiting for Google', trail: res.trail.slice(-12), shot: res.shot || undefined }) });
      await save1(s.id, { state: `Google is still creating ${res.pending.map((x) => `${x}@${s.domain}`).join(', ')} ("Adding users"); looking again in 15 minutes`,
        next_at: new Date(Date.now() + 15 * 60e3) });
      return false;
    }
    if (s.users.some((u) => !u.done)) return false; // the rest next round
  }
  await save1(s.id, { step: 'dns', state: `${s.users.length} user${s.users.length === 1 ? '' : 's'} in the Admin console` });
  return true;
}

const SPF = 'v=spf1 include:_spf.google.com ~all';
const DMARC = (domain) => `v=DMARC1; p=none; rua=mailto:dmarc@${domain}`;

async function stepDns(cfg, s) {
  const z = s.zone_id;
  const done = [];
  // MX: Google only (other providers' MX records are removed)
  const mx = await cloudflare.listRecords(z, { type: 'MX', name: s.domain });
  for (const m of mx.filter((x) => !/(^|\.)google\.com\.?$|googlemail\.com\.?$/i.test(x.content))) {
    await cloudflare.deleteRecord(z, m.id);
    done.push(`removed MX ${m.content}`);
  }
  if (!mx.some((x) => /^smtp\.google\.com\.?$/i.test(x.content))) {
    await cloudflare.createRecord(z, { type: 'MX', name: s.domain, content: 'smtp.google.com', priority: 1 });
    done.push('MX');
  }
  // SPF: add Google to an existing record, or create one
  const txt = await cloudflare.listRecords(z, { type: 'TXT', name: s.domain });
  const unq = (c) => String(c || '').replace(/^"|"$/g, '');
  const spf = txt.find((x) => /^v=spf1/i.test(unq(x.content)));
  if (!spf) {
    await cloudflare.createRecord(z, { type: 'TXT', name: s.domain, content: SPF });
    done.push('SPF');
  } else if (unq(spf.content) !== SPF) {
    // The domain now sends through Google only: the old SPF is replaced.
    await cloudflare.deleteRecord(z, spf.id);
    await cloudflare.createRecord(z, { type: 'TXT', name: s.domain, content: SPF });
    done.push('SPF (replaced)');
  }
  // DMARC
  const dm = await cloudflare.listRecords(z, { type: 'TXT', name: `_dmarc.${s.domain}` });
  if (!dm.some((x) => /^v=DMARC1/i.test(unq(x.content)))) {
    await cloudflare.createRecord(z, { type: 'TXT', name: `_dmarc.${s.domain}`, content: DMARC(s.domain) });
    done.push('DMARC');
  }
  await save1(s.id, { step: 'admin', state: '', dns_done: done.join(', ') || 'already in place' });
}

// Sign-ins are few on purpose: a new account signing in again and again gets flagged.
const ADMIN_ATTEMPTS = 2;
const MAX_ADMIN_RUNS = 8;

async function stepAdmin(cfg, s) {
  if (s.verified_at) { await save1(s.id, { step: 'twofa', state: 'verified', error: '' }); return true; } // already verified
  const admin = s.users.find((u) => u.is_admin);
  const email = `${admin.username}@${s.domain}`;
  let r;
  try {
    r = await gwbrowser.verifyDomain({
      email, password: pw(admin), domain: s.domain,
      step: (t) => { save1(s.id, { state: t }).catch(() => {}); },
      addTxt: async (token) => {
        await cloudflare.ensureTxt(s.zone_id, s.domain, token);
        await save1(s.id, { verification_code: token });
      },
      // Google wants a new password at first sign-in: set one and keep it everywhere.
      newPassword: async () => {
        const next = genPassword();
        admin.password = onboarding.encrypt(next).toString('base64');
        await save1(s.id, { users: s.users });
        await addMailbox(s, admin);
        return next;
      },
    });
  } catch (err) {
    await save1(s.id, { diag: JSON.stringify(err.diag || null) });
    // Playwright's messages carry a call log with terminal colours: keep the first line.
    const e = new GwError(String(err.message || err).replace(/\x1B\[[0-9;]*m/g, '').split('\n')[0], 0);
    if (s.attempts + 1 >= ADMIN_ATTEMPTS) e.final = true;
    throw e;
  }
  // The Admin console itself says verified (the domain's row, or right after Verify): go on.
  const verified = r.token === 'verified' || r.confirmed;
  await save1(s.id, {
    step: verified ? 'twofa' : 'verifying', verified_at: verified ? new Date() : null, error: '', attempts: 0,
    diag: r.trail ? JSON.stringify({ url: r.token === 'verified' ? 'looked verified' : r.confirmed ? 'confirmed' : 'not confirmed yet', trail: r.trail, shot: r.shot || undefined, text: r.text || undefined }) : null, admin_runs: (s.admin_runs || 0) + 1, admin_at: new Date(), dns_at: s.dns_at || new Date(),
    state: r.token === 'verified' ? 'Google says the domain is verified' : r.clicked ? 'Verify clicked in the Admin console' : 'Code added in DNS; waiting for Google',
    dns_done: r.token === 'verified' || (s.dns_done || '').includes('verification TXT') ? s.dns_done : `${s.dns_done}, verification TXT (from the Admin console)`,
  });
}

// Owner pastes the code from the Admin console by hand (when the browser couldn't get it).
async function setCode(id, code) {
  const m = String(code || '').match(gwbrowser.TOKEN);
  if (!m) throw new Error('Paste the whole code, starting with google-site-verification=');
  const { rows: [s] } = await query('SELECT * FROM gw_setups WHERE id = $1', [id]);
  if (!s) throw new Error('No such setup');
  if (['create', 'users', 'ready'].includes(s.step)) throw new Error('This domain isn\'t at the verification step');
  await cloudflare.ensureTxt(s.zone_id, s.domain, m[0]);
  await save1(id, {
    step: 'verifying', verification_code: m[0], error: '', attempts: 0, dns_at: new Date(), next_at: new Date(),
    admin_runs: MAX_ADMIN_RUNS, state: 'Code added in DNS by hand; waiting for Google',
    dns_done: (s.dns_done || '').includes('verification TXT') ? s.dns_done : `${s.dns_done}, verification TXT (added by hand)`,
  });
  kick();
}

// Waits for Google to verify the domain. The Admin console is the source of truth (its
// Domains page shows the domain Verified); the reseller platform's status is only an
// extra signal, and its errors (e.g. an IP it doesn't allow) never hold the setup up.
async function stepVerifying(cfg, s) {
  let v = {};
  try {
    if (s.workspace_id && cfg.url) v = (await api(cfg, 'GET', `/workspaces/${s.workspace_id}/domain-status`, null, 20000)).verification || {};
  } catch (err) {
    console.warn(`[gworkspace] setup ${s.id} domain-status (ignored): ${err.message}`);
  }
  if (v.verified === true) {
    await save1(s.id, { step: 'twofa', state: 'verified', verified_at: new Date(), error: '' });
    return 'verified';
  }
  const runs = s.admin_runs || 0;
  // Time since the last Admin console run (not updated_at, which moves every check).
  const since = s.admin_at ? Date.now() - new Date(s.admin_at).getTime() : Infinity;
  const waited = Date.now() - new Date(s.dns_at || s.updated_at).getTime();
  // Look in the Admin console again: right away when no code was added yet, then
  // 10 minutes later (twice), then every 2 hours (it confirms and re-clicks each time).
  const gap = !s.verification_code ? 0 : runs <= 3 ? 10 * 60e3 : 2 * 3600e3;
  if (runs < MAX_ADMIN_RUNS && since >= gap) {
    await save1(s.id, { step: 'admin', error: '', state: s.verification_code ? 'Checking the Admin console: verified yet?' : 'Getting the verification code from the Admin console' });
    return 'again';
  }
  if (waited > VERIFY_GIVE_UP_HOURS * 3600e3) {
    throw Object.assign(new GwError(`Google hasn't verified the domain after ${VERIFY_GIVE_UP_HOURS} hours`, 422), { final: true });
  }
  await save1(s.id, { state: v.reason || 'Waiting for Google to verify the domain', next_at: new Date(Date.now() + 10 * 60e3) });
  return 'waiting';
}

const sealTotp = (c) => onboarding.encrypt(JSON.stringify(c));
const TWOFA_TRIES = 2;
const TWOFA_PER_ROUND = 5;

// 'twofa_users' in skip: 2FA for the admin only (imports), so the server can keep signing in.
const adminOnly2fa = (s) => String(s.skip || '').split(',').includes('twofa_users');
async function stepTwofa(cfg, s) {
  const pool = adminOnly2fa(s) ? s.users.filter((u) => u.is_admin) : s.users;
  const order = [...pool].sort((a, b) => Number(b.is_admin) - Number(a.is_admin));
  let ran = 0;
  for (const u of order) {
    if (u.totp_done || (u.totp_tries || 0) >= TWOFA_TRIES) continue;
    if (ran >= TWOFA_PER_ROUND) return; // the rest next round
    ran += 1;
    const email = `${u.username}@${s.domain}`;
    // A key attached by hand already: nothing to do.
    const { rows: [m] } = await query('SELECT totp_secret FROM mailboxes WHERE user_id = $1 AND lower(email) = lower($2)', [s.user_id, email]);
    if (m && m.totp_secret) { u.totp_done = true; await save1(s.id, { users: s.users }); continue; }
    try {
      await gwbrowser.enroll2fa({
        email, password: pw(u),
        step: (t) => { save1(s.id, { state: `${email}: ${t}` }).catch(() => {}); },
        newPassword: async () => {
          const next = genPassword();
          u.password = onboarding.encrypt(next).toString('base64');
          await save1(s.id, { users: s.users });
          await addMailbox(s, u);
          return next;
        },
        saveSecret: async (c) => {
          await query('UPDATE mailboxes SET totp_secret = $3, totp_set_at = now(), updated_at = now() WHERE user_id = $1 AND lower(email) = lower($2)',
            [s.user_id, email, sealTotp(c)]);
          u.totp_saved = true;
          await save1(s.id, { users: s.users });
        },
      });
      u.totp_done = true;
      u.totp_error = '';
    } catch (err) {
      u.totp_tries = (u.totp_tries || 0) + 1;
      u.totp_error = String(err.message || err).replace(/\x1B\[[0-9;]*m/g, '').split('\n')[0];
      if (err.diag) await save1(s.id, { diag: JSON.stringify(err.diag) });
      console.warn(`[gworkspace] 2FA ${email}: ${u.totp_error}`);
    }
    await save1(s.id, { users: s.users });
  }
  const left = pool.filter((u) => !u.totp_done && (u.totp_tries || 0) < TWOFA_TRIES);
  if (!left.length) {
    const off = pool.filter((u) => !u.totp_done).length;
    const state = adminOnly2fa(s) ? (off ? "2FA couldn't be turned on for the admin" : '2FA on for the admin')
      : (off ? `2FA on for ${s.users.length - off} of ${s.users.length}` : '2FA on for every mailbox');
    await save1(s.id, { step: 'plusvibe', state });
  }
}

// PlusVibe's Google OAuth client ID: set by the owner (Settings), or read
// from a PlusVibe sign-in link (cached).
async function plusvibeClientId(creds, email) {
  const { rows } = await query("SELECT key, value FROM settings WHERE key IN ('gw_plusvibe_client_id', 'plusvibe_google_client_id')");
  const v = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  if (v.gw_plusvibe_client_id) return v.gw_plusvibe_client_id;
  if (v.plusvibe_google_client_id) return v.plusvibe_google_client_id;
  let url = await plusvibe.consentUrl(creds.api_key, creds.workspace_id, 'google', email);
  for (let hop = 0; hop < 6 && url; hop += 1) {
    const u = new URL(url);
    const id = u.searchParams.get('client_id');
    if (id && /\.apps\.googleusercontent\.com$/.test(id)) {
      await query("INSERT INTO settings (key, value) VALUES ('plusvibe_google_client_id', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [id]);
      return id;
    }
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    url = r.headers.get('location') ? new URL(r.headers.get('location'), url).href : null;
  }
  throw new GwError('Couldn\'t find PlusVibe\'s Google client ID in its sign-in link. Set it under Settings → Google Workspace automation', 0);
}

async function stepPlusvibe(cfg, s) {
  const { rows: [seq] } = await query("SELECT id, creds FROM sequencer_accounts WHERE user_id = $1 AND provider = 'plusvibe' ORDER BY id DESC LIMIT 1", [s.user_id]);
  if (!seq) {
    await save1(s.id, { step: 'dkim', plusvibe_note: 'No PlusVibe on the client\'s Sequencers page: not connected' });
    return;
  }
  const creds = JSON.parse(onboarding.decrypt(seq.creds));
  const admin = s.users.find((u) => u.is_admin);
  const adminEmail = `${admin.username}@${s.domain}`;
  // 1. Trust PlusVibe's app (twice at most; the connection is tried either way).
  if (!s.plusvibe_trusted_at && s.attempts < ADMIN_ATTEMPTS) {
    try {
      const clientId = await plusvibeClientId(creds, adminEmail);
      await gwbrowser.trustApp({
        email: adminEmail, password: pw(admin), clientId,
        step: (t) => { save1(s.id, { state: t }).catch(() => {}); },
      });
      await save1(s.id, { plusvibe_trusted_at: new Date(), plusvibe_note: '' });
    } catch (err) {
      if (err.diag) await save1(s.id, { diag: JSON.stringify(err.diag) });
      const msg = String(err.message || err).replace(/\x1B\[[0-9;]*m/g, '').split('\n')[0];
      if (s.attempts + 1 < ADMIN_ATTEMPTS) throw new GwError(msg, 0); // retried in a few minutes
      await save1(s.id, { plusvibe_note: `PlusVibe app not trusted: ${msg}` });
    }
  }
  // 2. Queue the mailboxes (the connector signs each in and types its 2FA code).
  const emails = s.users.filter((u) => u.done).map((u) => `${u.username}@${s.domain}`.toLowerCase());
  const { rows: boxes } = await query('SELECT id FROM mailboxes WHERE user_id = $1 AND lower(email) = ANY($2)', [s.user_id, emails]);
  const connector = require('./connector');
  const n = await connector.enqueue(s.user_id, seq.id, boxes.map((b) => b.id));
  await save1(s.id, { step: 'dkim', attempts: 0, plusvibe_seq_id: seq.id, state: `${n} mailbox${n === 1 ? '' : 'es'} queued to connect to PlusVibe` });
}

const DKIM_RETRY_MIN = 15;
const DKIM_GIVE_UP_HOURS = 72;

async function stepDkim(cfg, s) {
  if (s.dkim_at) { await save1(s.id, { step: 'ready', error: '' }); return true; } // already authenticating
  const admin = s.users.find((u) => u.is_admin);
  try {
    await gwbrowser.setupDkim({
      email: `${admin.username}@${s.domain}`, password: pw(admin), domain: s.domain,
      step: (t) => { save1(s.id, { state: t }).catch(() => {}); },
      addTxt: async (name, value, selector) => {
        const old = await cloudflare.listRecords(s.zone_id, { type: 'TXT', name });
        for (const r of old) await cloudflare.deleteRecord(s.zone_id, r.id);
        await cloudflare.createRecord(s.zone_id, { type: 'TXT', name, content: value });
        await save1(s.id, { dkim_selector: selector });
      },
    });
  } catch (err) {
    if (err instanceof gwbrowser.NotYet) {
      if (err.diag) await save1(s.id, { diag: JSON.stringify(err.diag) }).catch(() => {});
      const since = new Date(s.verified_at || s.updated_at).getTime();
      if (Date.now() - since > DKIM_GIVE_UP_HOURS * 3600e3) throw Object.assign(new GwError(`DKIM: ${err.message} after ${DKIM_GIVE_UP_HOURS} hours`, 0), { final: true });
      // Imported domain with users still to add: add them now, DKIM after.
      if (s.source === 'import' && !skipped(s, 'users') && s.users.some((u) => !u.done)) {
        await save1(s.id, { step: 'users', state: `${err.message}: adding the users first, DKIM after`, next_at: new Date() });
        return true;
      }
      await save1(s.id, { state: `${err.message}. Trying again in ${DKIM_RETRY_MIN} minutes`, next_at: new Date(Date.now() + DKIM_RETRY_MIN * 60e3) });
      return;
    }
    if (err.diag) await save1(s.id, { diag: JSON.stringify(err.diag) });
    const e = new GwError(String(err.message || err).replace(/\x1B\[[0-9;]*m/g, '').split('\n')[0], 0);
    if (s.attempts + 1 >= ADMIN_ATTEMPTS) e.final = true;
    throw e;
  }
  await save1(s.id, { step: 'ready', state: 'DKIM authenticating', dkim_at: new Date(), diag: null,
    dns_done: `${s.dns_done}, DKIM` });
}

const after = { fn: null }; // (setup, event) => notifications, set by server.js

async function work(cfg, s) {
  // Steps already done on an imported Workspace are skipped.
  const want = firstToDo(s, s.step);
  if (want !== s.step) {
    await save1(s.id, { step: want, attempts: 0, error: '' });
    s = { ...s, step: want };
    if (want === 'ready') {
      if (!s.notified_at && after.fn) { await save1(s.id, { notified_at: new Date() }); await after.fn(s, 'ready').catch(() => {}); }
      return false;
    }
  }
  const before = s.step;
  // A retry is under way: show its progress, not the last try's error (it comes back if this one fails too).
  if (s.error) await save1(s.id, { error: '' });
  if (s.step === 'create') await stepCreate(cfg, s);
  else if (s.step === 'users') await stepUsers(cfg, s);
  else if (s.step === 'dns') await stepDns(cfg, s);
  else if (s.step === 'admin') await stepAdmin(cfg, s);
  else if (s.step === 'verifying') await stepVerifying(cfg, s);
  else if (s.step === 'twofa') await stepTwofa(cfg, s);
  else if (s.step === 'plusvibe') await stepPlusvibe(cfg, s);
  else if (s.step === 'dkim') await stepDkim(cfg, s);
  let { rows: [now] } = await query('SELECT * FROM gw_setups WHERE id = $1', [s.id]);
  // Imports go in their own order: the steps hand over to the next one in it.
  if (now.source === 'import' && now.step !== before && !['failed', 'verifying'].includes(now.step)) {
    const want2 = nextAfter(now, before);
    if (want2 !== now.step) { await save1(s.id, { step: want2 }); now = { ...now, step: want2 }; }
  }
  if (now.step !== before) {
    await save1(s.id, { attempts: 0, error: '' });
    // The mailboxes are usable once 2FA is done (DKIM can take days).
    if ((now.source === 'import' ? now.step === 'ready' : ['dkim', 'ready'].includes(now.step)) && !now.notified_at && after.fn) {
      await save1(s.id, { notified_at: new Date() });
      await after.fn(now, 'ready').catch((e) => console.warn('[gworkspace] notify', e.message));
    }
    return now.step !== 'ready'; // keep going right away
  }
  if (new Date(now.next_at) <= new Date()) await save1(s.id, { next_at: new Date(Date.now() + 60e3) });
  return false;
}

// Several domains at once: each runs in its own browser. GW_CONCURRENCY sets how many
// (about 400 MB of memory each).
const CONCURRENCY = Math.max(1, Number(process.env.GW_CONCURRENCY) || 3);
const busy = new Set(); // setup ids being worked on now
let picking = false;

async function runOne(cfg, s) {
  let again = true;
  for (let i = 0; again && i < 4; i += 1) {
    const { rows: [cur] } = await query('SELECT * FROM gw_setups WHERE id = $1', [s.id]);
    if (!cur || ['ready', 'failed'].includes(cur.step)) return;
    try {
      again = await work(cfg, cur);
    } catch (err) {
      // Our IP not whitelisted on the reseller platform: not the setup's fault, so it
      // doesn't use up its tries; checked again every 10 minutes until it's allowed.
      if (err.status === 403 && /not allowed|IP/i.test(err.message)) {
        console.warn(`[gworkspace] setup ${cur.id} ${cur.domain}: ${err.message}`);
        await save1(cur.id, { error: err.message, next_at: new Date(Date.now() + 10 * 60e3) });
        return;
      }
      const attempts = cur.attempts + 1;
      const failed = err.final || attempts >= MAX_ATTEMPTS || err.status === 422 || err.status === 400;
      console.warn(`[gworkspace] setup ${cur.id} ${cur.domain} ${cur.step}: ${err.message}`);
      await save1(cur.id, {
        attempts, error: err.message, step: failed ? 'failed' : cur.step, failed_step: failed ? cur.step : cur.failed_step,
        next_at: new Date(Date.now() + Math.min(60, 2 ** attempts) * 60e3),
      });
      if (failed && after.fn) {
        const { rows: [now] } = await query('SELECT * FROM gw_setups WHERE id = $1', [cur.id]);
        await after.fn(now, 'failed').catch((e) => console.warn('[gworkspace] notify', e.message));
      }
      return;
    }
  }
}

// Share of the instance's memory in use (cgroup), or 0 when unknown. Chrome tabs get
// killed near the limit, so a new browser waits while it's high.
const fs = require('fs');
function memShare() {
  const read = (f) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };
  let used = Number(read('/sys/fs/cgroup/memory.current')); let max = Number(read('/sys/fs/cgroup/memory.max'));
  if (!used) { used = Number(read('/sys/fs/cgroup/memory/memory.usage_in_bytes')); max = Number(read('/sys/fs/cgroup/memory/memory.limit_in_bytes')); }
  if (!used || !max || max > 1e15) return 0;
  return used / max;
}
const MEM_HIGH = Number(process.env.GW_MEM_HIGH) || 0.7;
let lastBrowserStart = 0;
let laterTimer = null;
const later = () => { if (!laterTimer) laterTimer = setTimeout(() => { laterTimer = null; tick().catch(() => {}); }, 15000); };
async function tick() {
  if (picking || busy.size >= CONCURRENCY) return;
  picking = true;
  try {
    const cfg = await config();
    // Imported Workspaces don't need the reseller platform.
    const reseller = Boolean(cfg.url && cfg.key);
    const { rows } = await query(
      `SELECT * FROM gw_setups WHERE step NOT IN ('ready', 'failed') AND next_at <= now() ${reseller ? '' : "AND source = 'import'"} ORDER BY (step = 'users'), (step = 'dns'), updated_at, id LIMIT 50`);
    for (const s of rows) {
      if (busy.size >= CONCURRENCY) break;
      if (busy.has(s.id)) continue;
      // DNS needs no browser; anything else waits for memory and spaces out browser starts.
      if (s.step !== 'dns' && busy.size > 0) {
        if (memShare() > MEM_HIGH || Date.now() - lastBrowserStart < 20000) { later(); continue; }
      }
      if (s.step !== 'dns') lastBrowserStart = Date.now();
      busy.add(s.id);
      runOne(cfg, s)
        .catch((err) => console.warn(`[gworkspace] setup ${s.id}`, err.message))
        .finally(() => { busy.delete(s.id); setImmediate(() => tick().catch(() => {})); });
    }
  } catch (err) {
    console.warn('[gworkspace] tick', err.message);
  } finally {
    picking = false;
  }
}
const kick = () => { setTimeout(tick, 500); };

// Retry a failed setup from the step it stopped at.
async function retry(id) {
  // People whose 2FA failed get their tries back.
  const { rows: [r] } = await query('SELECT users FROM gw_setups WHERE id = $1', [id]);
  if (r) await save1(id, { users: r.users.map((u) => (u.totp_done ? u : { ...u, totp_tries: 0, totp_error: '' })) });
  const { rowCount } = await query(
    "UPDATE gw_setups SET step = COALESCE(NULLIF(failed_step, ''), 'create'), attempts = 0, error = '', next_at = now(), updated_at = now() WHERE id = $1 AND step = 'failed'", [id]);
  if (rowCount) kick();
  return rowCount > 0;
}

function start() {
  console.log(`[gworkspace] worker: ${CONCURRENCY} at once; memory in use ${Math.round(memShare() * 100)}% (new browsers wait above ${Math.round(MEM_HIGH * 100)}%)`);
  setInterval(tick, 60e3);
  setTimeout(tick, 20e3);
  // One-off (15 Dec 2026): setups stopped on the reseller Terms of Service screen
  // (fixed in gwbrowser.js) are retried once.
  setTimeout(async () => {
    // Imports waiting hours for a DKIM key: add their users now.
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_dkimwait_20261216'");
      if (!done) {
        await query("INSERT INTO settings (key, value) VALUES ('gw_dkimwait_20261216', now()::text) ON CONFLICT (key) DO NOTHING");
        await query("UPDATE gw_setups SET next_at = now() WHERE source = 'import' AND step = 'dkim' AND dkim_at IS NULL AND next_at > now()");
      }
    } catch (err) { console.warn('[gworkspace] dkim wait', err.message); }
    // New order for imports (verify and DKIM before users): move the ones still on users.
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_order_20261216'");
      if (!done) {
        await query("INSERT INTO settings (key, value) VALUES ('gw_order_20261216', now()::text) ON CONFLICT (key) DO NOTHING");
        const { rowCount } = await query("UPDATE gw_setups SET step = 'dns', attempts = 0, error = '', next_at = now(), state = 'Verify the domain and DKIM first, then add the users' WHERE source = 'import' AND (step = 'users' OR (step = 'failed' AND failed_step = 'users'))");
        console.log(`[gworkspace] ${rowCount} import(s) now verify and DKIM before adding users`);
      }
    } catch (err) { console.warn('[gworkspace] order', err.message); }
    // Domains marked ready although the Users list showed users missing (the overwrite slip): add them.
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_readd_20261216'");
      if (false && !done) {
        await query("INSERT INTO settings (key, value) VALUES ('gw_readd_20261216', now()::text) ON CONFLICT (key) DO NOTHING");
        const { rows } = await query("SELECT g.id, g.domain, g.users, st.value FROM gw_setups g JOIN settings st ON st.key = 'gw_cleanup2_' || g.id WHERE g.source = 'import'");
        for (const r of rows) {
          const found = (JSON.parse(r.value).found || []).map((x) => x.toLowerCase());
          const admin = r.users.find((u) => u.is_admin);
          if (!admin || !found.includes(admin.username.toLowerCase())) continue;
          const missing = r.users.filter((u) => !u.is_admin && !found.includes(u.username.toLowerCase()));
          if (!missing.length) continue;
          const users = r.users.map((u) => (missing.includes(u) ? { ...u, done: false, totp_done: false, totp_tries: 0, totp_error: '' } : u));
          await save1(r.id, { users, step: 'users', attempts: 0, error: '', next_at: new Date(), state: `Adding again: ${missing.map((u) => u.username).join(', ')}` });
          console.log(`[gworkspace] setup ${r.id} ${r.domain}: not in the Admin console, adding again: ${missing.map((u) => u.username).join(', ')}`);
        }
      }
    } catch (err) { console.warn('[gworkspace] re-add', err.message); }
    // The password reset clicked the Users list's own "Reset password" forever: retry those domains.
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_retry_20261216h'");
      if (!done) {
        await query("INSERT INTO settings (key, value) VALUES ('gw_retry_20261216h', now()::text) ON CONFLICT (key) DO NOTHING");
        const { rows } = await query("SELECT id FROM gw_setups WHERE source = 'import' AND step = 'failed' AND error LIKE 'Admin console: added % but couldn''t set its password%'");
        const { rows: ver } = await query("SELECT id FROM gw_setups WHERE source = 'import' AND (step = 'failed' OR step = 'admin') AND error LIKE 'Admin console: couldn''t find the domain verification code%'");
        for (const r of ver) await retry(r.id);
        for (const r of rows) await retry(r.id);
        const { rowCount } = await query("UPDATE gw_setups SET attempts = 0, error = '', next_at = now() WHERE source = 'import' AND step = 'users' AND error LIKE 'Admin console: added % but couldn''t set its password%'");
        console.log(`[gworkspace] password reset fix: retried ${rows.length} failed + ${rowCount} waiting import(s)`);
      }
    } catch (err) { console.warn('[gworkspace] reset retry', err.message); }
    // DKIM no longer waits 6 hours: imports waiting at DKIM go now.
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_dkimnow_20261216b'");
      if (!done) {
        await query("INSERT INTO settings (key, value) VALUES ('gw_dkimnow_20261216b', now()::text) ON CONFLICT (key) DO NOTHING");
        const { rowCount } = await query("UPDATE gw_setups SET next_at = now(), attempts = 0, error = '', state = 'DKIM: generating the key next' WHERE source = 'import' AND step = 'dkim'");
        console.log(`[gworkspace] DKIM now on ${rowCount} import(s)`);
      }
    } catch (err) { console.warn('[gworkspace] dkim now', err.message); }
    // Admin-only 2FA on imports (the owner's call): swap the 'twofa' skip for 'twofa_users',
    // and send ready imports whose admin has no 2FA back to the 2FA step.
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_admin2fa_20261216'");
      if (!done) {
        await query("INSERT INTO settings (key, value) VALUES ('gw_admin2fa_20261216', now()::text) ON CONFLICT (key) DO NOTHING");
        const { rowCount } = await query(`UPDATE gw_setups SET skip = array_to_string(array_replace(string_to_array(skip, ','), 'twofa', 'twofa_users'), ',')
          WHERE source = 'import' AND (',' || skip || ',') LIKE '%,twofa,%'`);
        const { rowCount: back } = await query(`UPDATE gw_setups SET step = 'twofa', state = '2FA for the admin', attempts = 0, error = '', next_at = now()
          WHERE source = 'import' AND step = 'ready' AND EXISTS (SELECT 1 FROM jsonb_array_elements(users) u WHERE (u->>'is_admin')::boolean AND NOT COALESCE((u->>'totp_done')::boolean, false))`);
        console.log(`[gworkspace] admin-only 2FA on ${rowCount} import(s); ${back} ready one(s) sent back for the admin's 2FA`);
      }
    } catch (err) { console.warn('[gworkspace] admin 2fa', err.message); }
    // Google started blocking the users' sign-ins again ("This browser or app may not be
    // secure"): pause users' 2FA (admin-only again) on the imports still at that step.
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_users2fa_pause_20261217'");
      if (!done) {
        await query("INSERT INTO settings (key, value) VALUES ('gw_users2fa_pause_20261217', now()::text) ON CONFLICT (key) DO NOTHING");
        const { rowCount } = await query(`UPDATE gw_setups SET skip = CASE WHEN skip = '' THEN 'twofa_users' ELSE skip || ',twofa_users' END,
          step = 'ready', state = '2FA on for the admin (users paused: Google blocked their sign-in)', next_at = now()
          WHERE source = 'import' AND step = 'twofa' AND NOT (',' || skip || ',') LIKE '%,twofa_users,%'`);
        console.log(`[gworkspace] users' 2FA paused on ${rowCount} import(s)`);
      }
    } catch (err) { console.warn('[gworkspace] users 2fa pause', err.message); }
    // Yesterday's blocked sign-ins used up a 2FA try: users not enrolled get their tries back.
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_users2fa_tries_20261217'");
      if (!done) {
        await query("INSERT INTO settings (key, value) VALUES ('gw_users2fa_tries_20261217', now()::text) ON CONFLICT (key) DO NOTHING");
        const { rowCount } = await query(`UPDATE gw_setups SET users = (SELECT jsonb_agg(CASE WHEN COALESCE((u->>'totp_done')::boolean, false) THEN u
            ELSE u - 'totp_tries' - 'totp_error' END) FROM jsonb_array_elements(users) u)
          WHERE source = 'import' AND step IN ('twofa', 'ready') AND NOT (',' || skip || ',') LIKE '%,twofa_users,%'`);
        console.log(`[gworkspace] users' 2FA tries reset on ${rowCount} import(s)`);
      }
    } catch (err) { console.warn('[gworkspace] users 2fa tries', err.message); }
    // The visionwald.co trial worked: 2FA for the users on every other ready import.
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_users2fa_all_20261217'");
      if (!done) {
        await query("INSERT INTO settings (key, value) VALUES ('gw_users2fa_all_20261217', now()::text) ON CONFLICT (key) DO NOTHING");
        const { rowCount } = await query(`UPDATE gw_setups SET skip = array_to_string(array_remove(string_to_array(skip, ','), 'twofa_users'), ','),
          step = 'twofa', state = '2FA for the users', attempts = 0, error = '', next_at = now()
          WHERE source = 'import' AND step = 'ready' AND (',' || skip || ',') LIKE '%,twofa_users,%'`);
        console.log(`[gworkspace] users' 2FA on ${rowCount} import(s)`);
      }
    } catch (err) { console.warn('[gworkspace] users 2fa all', err.message); }
    // Owner's call (Dec 17): try 2FA for the users too, on visionwald.co first.
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_users2fa_trial_20261217'");
      if (!done) {
        await query("INSERT INTO settings (key, value) VALUES ('gw_users2fa_trial_20261217', now()::text) ON CONFLICT (key) DO NOTHING");
        const { rowCount } = await query(`UPDATE gw_setups SET skip = array_to_string(array_remove(string_to_array(skip, ','), 'twofa_users'), ','),
          step = 'twofa', state = '2FA for the users', attempts = 0, error = '', next_at = now()
          WHERE source = 'import' AND step = 'ready' AND domain = 'visionwald.co'`);
        console.log(`[gworkspace] users' 2FA trial on ${rowCount} import(s)`);
      }
    } catch (err) { console.warn('[gworkspace] users 2fa trial', err.message); }
    // 2FA is skipped for now on imported domains (Google refuses the new users' sign-in from our server).
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_skip2fa_20261216'");
      if (!done) {
        await query("INSERT INTO settings (key, value) VALUES ('gw_skip2fa_20261216', now()::text) ON CONFLICT (key) DO NOTHING");
        const { rowCount } = await query("UPDATE gw_setups SET skip = CASE WHEN skip = '' THEN 'twofa' ELSE skip || ',twofa' END, next_at = now() WHERE source = 'import' AND NOT (',' || skip || ',') LIKE '%,twofa,%' AND NOT (',' || skip || ',') LIKE '%,twofa_users,%'");
        const { rows } = await query("SELECT id FROM gw_setups WHERE source = 'import' AND step = 'failed' AND failed_step = 'twofa'");
        for (const r of rows) await retry(r.id);
        console.log(`[gworkspace] 2FA skipped on ${rowCount} imported setup(s)`);
      }
    } catch (err) { console.warn('[gworkspace] skip 2fa', err.message); }
    // Imports stopped by the 'res' slip or the old Add user code: tries back.
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_retry_20261216f'");
      if (!done) {
        await query("INSERT INTO settings (key, value) VALUES ('gw_retry_20261216f', now()::text) ON CONFLICT (key) DO NOTHING");
        await query("UPDATE gw_setups SET attempts = 0, error = '', next_at = now() WHERE source = 'import' AND step = 'users'");
        const { rows } = await query("SELECT id FROM gw_setups WHERE source = 'import' AND step = 'failed' AND failed_step = 'users'");
        for (const r of rows) await retry(r.id);
      }
    } catch (err) { console.warn('[gworkspace] users retry', err.message); }
    // 2FA blocked as "This browser or app may not be secure" (the page-loading change, undone): try again.
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_retry_20261216e'");
      if (!done) {
        await query("INSERT INTO settings (key, value) VALUES ('gw_retry_20261216e', now()::text) ON CONFLICT (key) DO NOTHING");
        const { rows } = await query("SELECT id, step, users FROM gw_setups WHERE users::text LIKE '%may not be secure%'");
        for (const r of rows) {
          await save1(r.id, { users: r.users.map((u) => (u.totp_done || !/may not be secure/.test(u.totp_error || '') ? u : { ...u, totp_tries: 0, totp_error: '' })) });
          if (r.step === 'failed') await retry(r.id);
        }
        if (rows.length) console.log(`[gworkspace] 2FA tried again on ${rows.length} setup(s)`);
      }
    } catch (err) { console.warn('[gworkspace] 2fa retry', err.message); }
    // Imports that gave up on Google's new Add user page (fixed in gwbrowser.js): try again.
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_retry_20261216d'");
      if (!done) {
      await query("INSERT INTO settings (key, value) VALUES ('gw_retry_20261216d', now()::text) ON CONFLICT (key) DO NOTHING");
      const { rows } = await query("SELECT id FROM gw_setups WHERE source = 'import' AND step = 'failed' AND (error LIKE 'Admin console: couldn''t add %' OR error LIKE 'Admin console: added % but couldn''t set its password%')");
      for (const r of rows) await retry(r.id);
      if (rows.length) console.log(`[gworkspace] retried ${rows.length} import(s) stopped on Add user`);
      }
    } catch (err) { console.warn('[gworkspace] import retry', err.message); }
    try {
      const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'gw_retry_20261215h'");
      if (done) return;
      await query("INSERT INTO settings (key, value) VALUES ('gw_retry_20261215h', now()::text) ON CONFLICT (key) DO NOTHING");
      const { rows } = await query("SELECT id FROM gw_setups WHERE step = 'failed' AND (error LIKE 'Admin console: couldn''t find the domain verification code%' OR error LIKE 'Requests from IP %')");
      for (const r of rows) await retry(r.id);
      // PlusVibe trust that stopped on a reused authenticator code: run it again.
      await query("UPDATE gw_setups SET step = 'plusvibe', attempts = 0, error = '', next_at = now() WHERE (step IN ('dkim', 'ready') OR (step = 'failed' AND failed_step = 'dkim')) AND plusvibe_trusted_at IS NULL AND plusvibe_note LIKE 'PlusVibe app not trusted: Google asked to verify%'");
      const { rows: dk } = await query("SELECT id FROM gw_setups WHERE step = 'failed' AND failed_step = 'dkim' AND error LIKE 'Google asked to verify it%'");
      for (const r of dk) await retry(r.id);
      // Mailboxes the connector turned away (Google wasn't allowed yet): queue them again.
      const { rows: pv } = await query("SELECT * FROM gw_setups WHERE step IN ('dkim', 'ready') AND plusvibe_seq_id IS NOT NULL");
      for (const st of pv) {
        const emails = st.users.filter((u) => u.done).map((u) => `${u.username}@${st.domain}`.toLowerCase());
        const { rows: boxes } = await query('SELECT id FROM mailboxes WHERE user_id = $1 AND lower(email) = ANY($2)', [st.user_id, emails]);
        await require('./connector').enqueue(st.user_id, st.plusvibe_seq_id, boxes.map((b) => b.id), { retry: true });
      }
      if (rows.length) console.log(`[gworkspace] retried ${rows.length} setup(s) stopped on the Terms of Service screen`);
    } catch (err) { console.warn('[gworkspace] tos retry', err.message); }
  }, 15e3);
}

// What the portal shows (no passwords).
const publicSetup = (s) => ({
  id: s.id, order_id: s.order_id, domain: s.domain, step: s.step, state: s.state, error: s.error,
  workspace_id: s.workspace_id, dns_done: s.dns_done, verification_code: s.verification_code || '', diag: s.diag || null, verified_at: s.verified_at, created_at: s.created_at, updated_at: s.updated_at,
  users: (s.users || []).map((u) => ({ email: `${u.username}@${s.domain}`, name: `${u.first_name} ${u.last_name}`, is_admin: u.is_admin, done: u.done, error: u.error, totp: Boolean(u.totp_done), totp_error: u.totp_error || '' })),
  dkim_at: s.dkim_at || null, plusvibe_trusted_at: s.plusvibe_trusted_at || null, plusvibe_note: s.plusvibe_note || '',
  source: s.source || 'reseller', skip: s.skip ? String(s.skip).split(',').filter(Boolean) : [], user_id: s.user_id,
});

module.exports = { _busy: busy, IMPORT_STEPS, validateImport, createImport, parseCsv, AUTO_CLIENTS, isAutoClient, config, save, test, validateOrder, createSetups, tick, kick, retry, setCode, start, after, publicSetup, GwError };

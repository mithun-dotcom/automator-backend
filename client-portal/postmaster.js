// Google Postmaster Tools (API v2): Gmail's view of each client domain.
// The owner connects the Google account that has (or will get) the domains in
// Postmaster Tools; the portal then adds the client domains there, shows the
// TXT record each needs, verifies them once the record is in DNS, and pulls
// daily spam rate, SPF/DKIM/DMARC pass rates, delivery errors and Gmail's
// sender-requirements compliance. (v2 has no domain/IP "reputation" metric:
// Google retired it; the user-reported spam rate is Gmail's signal now.)
const dns = require('dns').promises;
const { query } = require('./db');
const onboarding = require('./onboarding');
const cloudflare = require('./cloudflare');

const API = 'https://gmailpostmastertools.googleapis.com/v2';
const SCOPES = ['https://www.googleapis.com/auth/postmaster', 'openid', 'email'];
const DAYS = 30;

class PmError extends Error {}

// ---- settings (secrets encrypted, stored as base64 text)
async function getKey(key) {
  const { rows: [r] } = await query('SELECT value FROM settings WHERE key = $1', [key]);
  return r ? r.value : null;
}
async function setKey(key, value) {
  if (value === null) return query('DELETE FROM settings WHERE key = $1', [key]);
  return query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);
}
const seal = (v) => onboarding.encrypt(v).toString('base64');
const unseal = (v) => { try { return v ? onboarding.decrypt(Buffer.from(v, 'base64')) : null; } catch { return null; } };

async function config() {
  const clientId = (await getKey('postmaster_client_id')) || process.env.GOOGLE_CLIENT_ID || '';
  const clientSecret = unseal(await getKey('postmaster_client_secret')) || process.env.GOOGLE_CLIENT_SECRET || '';
  const refresh = unseal(await getKey('postmaster_refresh'));
  return { clientId, clientSecret, refresh, email: await getKey('postmaster_email'), lastSync: await getKey('postmaster_last_sync'), lastError: await getKey('postmaster_last_error') };
}
async function saveClient({ clientId, clientSecret }) {
  if (clientId !== undefined) await setKey('postmaster_client_id', clientId || null);
  if (clientSecret) await setKey('postmaster_client_secret', seal(clientSecret));
}
async function disconnect() {
  for (const k of ['postmaster_refresh', 'postmaster_email', 'postmaster_last_error']) await setKey(k, null);
  token = null;
}

// ---- OAuth
function authUrl(cfg, redirectUri, state) {
  const p = new URLSearchParams({
    client_id: cfg.clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(' '),
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}
async function tokenCall(params) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params), signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new PmError(`Google sign-in: ${data.error_description || data.error || `HTTP ${res.status}`}`);
  return data;
}
async function finishConnect(code, redirectUri) {
  const cfg = await config();
  const t = await tokenCall({ code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' });
  if (!t.refresh_token) throw new PmError('Google didn\'t return a refresh token. Remove the app\'s access at myaccount.google.com/permissions and connect again.');
  if (!String(t.scope || '').includes('auth/postmaster')) throw new PmError('Postmaster access wasn\'t granted. Connect again and tick the Postmaster Tools permission.');
  let email = '';
  try { email = JSON.parse(Buffer.from(String(t.id_token).split('.')[1], 'base64url').toString()).email || ''; } catch { /* no email */ }
  await setKey('postmaster_refresh', seal(t.refresh_token));
  await setKey('postmaster_email', email || 'Connected');
  await setKey('postmaster_last_error', null);
  token = { value: t.access_token, until: Date.now() + (Number(t.expires_in) || 3000) * 1000 - 60000 };
  return email;
}

let token = null;
async function accessToken() {
  if (token && Date.now() < token.until) return token.value;
  const cfg = await config();
  if (!cfg.refresh) throw new PmError('Google Postmaster isn\'t connected');
  try {
    const t = await tokenCall({ refresh_token: cfg.refresh, client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: 'refresh_token' });
    token = { value: t.access_token, until: Date.now() + (Number(t.expires_in) || 3000) * 1000 - 60000 };
    return token.value;
  } catch (err) {
    if (/invalid_grant|expired|revoked/i.test(err.message)) throw new PmError('Google access expired or was removed. Click Connect Google again.');
    throw err;
  }
}
// Google's per-minute quota: calls are spaced out, and when Google says the
// quota is used up ("Resource has been exhausted", 429) every caller pauses
// for a minute and the call is retried (up to 5 times).
const GAP_MS = 400; // at most ~150 calls a minute
let nextSlot = 0;
let pausedUntil = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function slot() {
  for (;;) {
    const now = Date.now();
    if (now < pausedUntil) { await sleep(pausedUntil - now); continue; }
    if (now >= nextSlot) { nextSlot = now + GAP_MS; return; }
    const wait = nextSlot - now;
    nextSlot += GAP_MS;
    await sleep(wait);
    return;
  }
}
async function api(method, path, body, attempt = 0) {
  await slot();
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${await accessToken()}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  const msg = (data.error && data.error.message) || `HTTP ${res.status}`;
  if ((res.status === 429 || /exhausted|quota exceeded/i.test(msg)) && attempt < 5) {
    pausedUntil = Math.max(pausedUntil, Date.now() + 61000);
    if (progress && !/waiting/.test(progress.phase)) progress.phase = `${progress.phase} (Google's per-minute limit, waiting a minute)`;
    await sleep(61000);
    if (progress) progress.phase = progress.phase.replace(/ \(Google's per-minute limit, waiting a minute\)$/, '');
    return api(method, path, body, attempt + 1);
  }
  if (!res.ok) {
    const e = new PmError(/has not been used|is disabled/i.test(msg)
      ? 'The Gmail Postmaster Tools API isn\'t enabled in your Google Cloud project. Enable it (APIs & Services → Library → "Gmail Postmaster Tools API") and sync again.' : msg);
    e.status = res.status;
    throw e;
  }
  return data;
}

// ---- domains
async function listPostmaster() {
  const out = new Map();
  let pageToken = '';
  for (let i = 0; i < 100; i += 1) {
    const d = await api('GET', `/domains?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`);
    for (const x of d.domains || []) out.set(String(x.name).replace(/^domains\//, '').toLowerCase(), x);
    if (!d.nextPageToken) break;
    pageToken = d.nextPageToken;
  }
  return out;
}
// Every client domain (and the Active domains list), with who it belongs to.
async function ourDomains() {
  const { rows } = await query(`
    SELECT domain, string_agg(DISTINCT who, ', ') AS clients, bool_or(active) AS active,
      array_agg(DISTINCT src ORDER BY src) AS sources FROM (
      SELECT lower(d.domain) AS domain, COALESCE(NULLIF(u.company, ''), NULLIF(u.name, ''), u.email) AS who,
        EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id AND o.status = 'active') AS active, 'client' AS src
        FROM domains d JOIN users u ON u.id = d.user_id
      UNION ALL
      SELECT lower(a.domain), NULL, a.status = 'active', 'active' FROM active_domains a
      UNION ALL
      SELECT lower(w.domain), NULL, true, 'prewarmed' FROM prewarmed w
    ) x WHERE domain ~ '^[a-z0-9.-]+\\.[a-z]{2,}$' GROUP BY domain`);
  return rows;
}
const txtHas = async (domain, value) => {
  try { return (await dns.resolveTxt(domain)).some((r) => r.join('').trim() === value.trim()); } catch { return false; }
};
const upsert = (domain, f) => query(
  `INSERT INTO postmaster_domains (domain, state, permission, txt_token, error, checked_at) VALUES ($1, $2, $3, $4, $5, now())
   ON CONFLICT (domain) DO UPDATE SET state = EXCLUDED.state, permission = COALESCE(EXCLUDED.permission, postmaster_domains.permission),
     txt_token = COALESCE(EXCLUDED.txt_token, postmaster_domains.txt_token), error = EXCLUDED.error, checked_at = now()`,
  [domain, f.state, f.permission || null, f.token || null, f.error || null]);

// Adds a domain to Postmaster Tools and gets its TXT record.
async function addDomain(domain) {
  try {
    await api('POST', '/domains', { domainId: domain });
  } catch (err) {
    if (err.status !== 409 && !/already exists/i.test(err.message)) throw err;
  }
  return verificationToken(domain);
}
async function verificationToken(domain) {
  const t = await api('GET', `/domains/${encodeURIComponent(domain)}/verificationToken?verificationMethod=TXT`);
  return t.token || null;
}
// Verifies when the TXT record is in DNS (asking Google otherwise just fails).
async function tryVerify(domain, tok, force = false) {
  if (!tok || (!force && !(await txtHas(domain, tok)))) return false;
  await api('POST', `/domains/${encodeURIComponent(domain)}:verify`, { verificationMethod: 'TXT' });
  const d = await api('GET', `/domains/${encodeURIComponent(domain)}`);
  return d.verificationState === 'VERIFIED';
}

// ---- stats
const ymd = (dt) => ({ year: dt.getUTCFullYear(), month: dt.getUTCMonth() + 1, day: dt.getUTCDate() });
const METRICS = [
  { name: 'spam', baseMetric: { standardMetric: 'SPAM_RATE' } },
  { name: 'spf', baseMetric: { standardMetric: 'AUTH_SUCCESS_RATE' }, filter: 'auth_type = "spf"' },
  { name: 'dkim', baseMetric: { standardMetric: 'AUTH_SUCCESS_RATE' }, filter: 'auth_type = "dkim"' },
  { name: 'dmarc', baseMetric: { standardMetric: 'AUTH_SUCCESS_RATE' }, filter: 'auth_type = "dmarc"' },
  { name: 'errors', baseMetric: { standardMetric: 'DELIVERY_ERROR_RATE' } },
];
const COL = { spam: 'spam_rate', spf: 'spf_rate', dkim: 'dkim_rate', dmarc: 'dmarc_rate', errors: 'error_rate' };
const numOf = (v) => {
  if (!v) return null;
  const n = Number(v.doubleValue ?? v.floatValue ?? v.intValue);
  return Number.isFinite(n) ? n : null;
};
const statsRequest = (domain, pageToken) => {
  const end = new Date(Date.now() - 86400000);
  const start = new Date(end.getTime() - (DAYS - 1) * 86400000);
  return {
    parent: `domains/${domain}`, metricDefinitions: METRICS, aggregationGranularity: 'DAILY', pageSize: 200,
    timeQuery: { dateRanges: { dateRanges: [{ start: ymd(start), end: ymd(end) }] } }, ...(pageToken ? { pageToken } : {}),
  };
};
async function saveStats(domain, list) {
  const byDay = new Map();
  for (const s of list || []) {
    if (!s.date || !COL[s.metric]) continue;
    const day = `${s.date.year}-${String(s.date.month).padStart(2, '0')}-${String(s.date.day).padStart(2, '0')}`;
    byDay.set(day, { ...(byDay.get(day) || {}), [COL[s.metric]]: numOf(s.value) });
  }
  for (const [day, v] of byDay) {
    await query(`INSERT INTO postmaster_stats (domain, day, spam_rate, spf_rate, dkim_rate, dmarc_rate, error_rate) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (domain, day) DO UPDATE SET spam_rate = COALESCE(EXCLUDED.spam_rate, postmaster_stats.spam_rate), spf_rate = COALESCE(EXCLUDED.spf_rate, postmaster_stats.spf_rate),
        dkim_rate = COALESCE(EXCLUDED.dkim_rate, postmaster_stats.dkim_rate), dmarc_rate = COALESCE(EXCLUDED.dmarc_rate, postmaster_stats.dmarc_rate),
        error_rate = COALESCE(EXCLUDED.error_rate, postmaster_stats.error_rate)`,
    [domain, day, v.spam_rate ?? null, v.spf_rate ?? null, v.dkim_rate ?? null, v.dmarc_rate ?? null, v.error_rate ?? null]);
  }
}
async function pullStats(domains) {
  for (let i = 0; i < domains.length; i += 100) {
    const chunk = domains.slice(i, i + 100);
    const r = await api('POST', '/domainStats:batchQuery', { requests: chunk.map((d) => statsRequest(d)) });
    for (let j = 0; j < chunk.length; j += 1) {
      const res = (r.results || [])[j] || {};
      const domain = chunk[j];
      if (res.error) { await query('UPDATE postmaster_domains SET error = $2 WHERE domain = $1', [domain, res.error.message || 'Stats failed']); continue; }
      let page = res.response || {};
      await saveStats(domain, page.domainStats);
      for (let k = 0; page.nextPageToken && k < 10; k += 1) {
        page = await api('POST', `/domains/${encodeURIComponent(domain)}/domainStats:query`, statsRequest(domain, page.nextPageToken));
        await saveStats(domain, page.domainStats);
      }
      await query('UPDATE postmaster_domains SET stats_at = now(), error = NULL WHERE domain = $1', [domain]);
    }
  }
}
async function pullCompliance(domains) {
  let i = 0;
  const worker = async () => {
    while (i < domains.length) {
      const domain = domains[i++];
      try {
        const c = await api('GET', `/domains/${encodeURIComponent(domain)}/complianceStatus`);
        await query('UPDATE postmaster_domains SET compliance = $2 WHERE domain = $1', [domain, JSON.stringify(c.complianceData || null)]);
      } catch (err) { /* compliance is extra; stats still count */ }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

// ---- the sync: state of every client domain in Postmaster, then stats.
// add: also add the missing ones to Postmaster (and fetch their TXT records);
// scope 'active' limits that to domains in use; cf: put the TXT record on
// domains whose DNS is in Mithmill's Cloudflare and verify them right away.
let running = null;
const afterSync = { fn: null }; // set by the server: Domain Guard alerts after each sync
let progress = null; // { phase, done, total, ... } while a sync runs, then its result
function status() { return { running: Boolean(running), progress }; }
// only: a list of domains to work on (chosen on the page); add then adds all of them.
function sync({ add = false, scope = 'active', cf = true, only = null } = {}) {
  if (running) return running;
  progress = { phase: 'Listing Postmaster domains', done: 0, total: 0, started: new Date().toISOString() };
  running = (async () => {
    const out = { domains: 0, added: 0, verified: 0, unverified: 0, missing: 0, txt_added: 0, cf_zones: 0, errors: [] };
    try {
      const pm = await listPostmaster();
      const pick = only ? new Set(only.map((d) => String(d).toLowerCase())) : null;
      const ours = (await ourDomains()).filter((o) => !pick || pick.has(o.domain));
      out.domains = ours.length;
      let zones = new Map();
      if (cf && (await cloudflare.config()).token) {
        progress.phase = 'Reading Cloudflare zones';
        try { zones = await cloudflare.listZones(); } catch (err) { out.errors.push(`Cloudflare: ${err.message}`); }
        out.cf_zones = [...zones.keys()].filter((z) => ours.some((o) => o.domain === z)).length;
      }
      const { rows: known } = await query('SELECT domain, txt_token FROM postmaster_domains');
      const tokens = new Map(known.map((r) => [r.domain, r.txt_token]));
      const verified = [];
      let fatal = null;
      progress = { ...progress, phase: add ? 'Adding domains to Postmaster' : 'Checking domains', total: ours.length };
      let next = 0;
      const one = async ({ domain, active }) => {
        let d = pm.get(domain);
        if (!d && add && (pick || scope === 'all' || active)) {
          tokens.set(domain, await addDomain(domain));
          out.added += 1;
          d = { verificationState: 'UNVERIFIED' };
        }
        if (!d) { out.missing += 1; await upsert(domain, { state: 'missing' }); return; }
        if (d.verificationState === 'VERIFIED') {
          verified.push(domain);
          await upsert(domain, { state: 'verified', permission: d.permission });
          return;
        }
        const tok = tokens.get(domain) || await verificationToken(domain).catch(() => null);
        let force = false;
        if (tok && zones.has(domain)) {
          try {
            if (await cloudflare.ensureTxt(zones.get(domain), domain, tok)) out.txt_added += 1;
            force = true;
          } catch (err) { out.cf_errors = (out.cf_errors || 0) + 1; out.cf_error = err.message; }
        }
        if (await tryVerify(domain, tok, force).catch(() => false)) {
          out.verified += 1;
          verified.push(domain);
          await upsert(domain, { state: 'verified', permission: d.permission, token: tok });
        } else {
          out.unverified += 1;
          await upsert(domain, { state: 'unverified', permission: d.permission, token: tok });
        }
      };
      const worker = async () => {
        while (next < ours.length && !fatal) {
          const item = ours[next++];
          try { await one(item); } catch (err) {
            out.errors.push(`${item.domain}: ${err.message}`);
            await upsert(item.domain, { state: 'error', error: err.message.slice(0, 300) });
            if (/isn't enabled|isn't connected|expired or was removed/.test(err.message)) fatal = err;
          }
          progress.done += 1;
          progress.result = { ...out, errors: out.errors.length };
        }
      };
      await Promise.all([1, 2, 3].map(worker));
      if (fatal) throw fatal;
      if (verified.length) {
        progress.phase = 'Pulling Gmail stats';
        await pullStats(verified);
        await pullCompliance(verified);
      }
      progress.phase = 'Updating domain health';
      await refreshLevels();
      if (afterSync.fn) {
        progress.phase = 'Checking for high spam rates';
        try { out.alerts = await afterSync.fn(); } catch (err) { console.warn('[postmaster] alerts failed:', err.message); }
      }
      if (!pick) await setKey('postmaster_last_sync', new Date().toISOString()); // a run on chosen domains isn't a full sync
      if (out.cf_errors) out.errors.push(`Cloudflare refused ${out.cf_errors} TXT record${out.cf_errors === 1 ? '' : 's'}: ${out.cf_error}`);
      await setKey('postmaster_last_error', out.errors.length ? `${out.errors.length} domain${out.errors.length === 1 ? '' : 's'} failed, e.g. ${out.errors.slice(0, 2).join(' · ')}`.slice(0, 500) : null);
      progress = { phase: 'Done', done: ours.length, total: ours.length, finished: new Date().toISOString(), result: { ...out, errors: out.errors.length } };
      return out;
    } catch (err) {
      await setKey('postmaster_last_error', err.message.slice(0, 500));
      progress = { phase: 'Failed', error: err.message, finished: new Date().toISOString() };
      throw err;
    } finally {
      running = null;
    }
  })();
  return running;
}

// Every 12 hours while connected (Gmail's data updates daily).
async function tick() {
  try {
    const cfg = await config();
    if (!cfg.refresh) return;
    if (cfg.lastSync && Date.now() - new Date(cfg.lastSync).getTime() < 11.5 * 3600000) return;
    await sync();
  } catch (err) {
    console.warn('[postmaster] sync failed:', err.message);
  }
}

// Spam-rate thresholds (fractions): Google's target is under 0.1%; at 0.3%
// Gmail starts rejecting / spam-foldering.
const WARN = 0.001;
const BAD = 0.003;
// A domain's health from its latest reported day (if recent) and 7-day average:
// the worse of the two decides. 'none' = no Gmail data.
function level(h) {
  const recent = h.last_day && Date.now() - new Date(`${h.last_day}T00:00:00Z`).getTime() < 5 * 86400000 ? h.spam : null;
  const vals = [recent, h.spam7].filter((v) => v != null);
  if (!vals.length) return 'none';
  const worst = Math.max(...vals);
  return worst >= BAD ? 'bad' : worst >= WARN ? 'warn' : 'good';
}

// Postmaster state and Gmail numbers for these domains (Map domain → health):
// latest day, 7-day averages, 30-day spam-rate series, level.
async function health(domains) {
  const list = [...new Set(domains.map((d) => String(d).toLowerCase()))];
  const out = new Map();
  if (!list.length) return out;
  const { rows: pm } = await query('SELECT * FROM postmaster_domains WHERE domain = ANY($1)', [list]);
  const { rows: stats } = await query(`SELECT domain, day::text AS day, spam_rate, spf_rate, dkim_rate, dmarc_rate, error_rate
    FROM postmaster_stats WHERE domain = ANY($1) AND day > CURRENT_DATE - ${DAYS + 2} ORDER BY day`, [list]);
  const pmBy = new Map(pm.map((r) => [r.domain, r]));
  const statsBy = new Map();
  for (const s of stats) statsBy.set(s.domain, [...(statsBy.get(s.domain) || []), s]);
  const avg = (rows, k) => { const v = rows.map((s) => s[k]).filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  for (const domain of list) {
    const p = pmBy.get(domain) || {};
    const series = statsBy.get(domain) || [];
    const last = [...series].reverse().find((s) => s.spam_rate != null) || series[series.length - 1] || null;
    const week = series.slice(-7);
    const h = {
      state: p.state || 'missing', txt_token: p.state === 'verified' ? null : p.txt_token || null, error: p.error || null,
      checked_at: p.checked_at || null, stats_at: p.stats_at || null,
      last_day: last ? last.day : null, spam: last ? last.spam_rate : null,
      spam7: avg(week, 'spam_rate'), spf7: avg(week, 'spf_rate'), dkim7: avg(week, 'dkim_rate'), dmarc7: avg(week, 'dmarc_rate'), errors7: avg(week, 'error_rate'),
      series: series.map((s) => [s.day, s.spam_rate]),
      compliance: p.compliance || null,
    };
    h.level = level(h);
    out.set(domain, h);
  }
  return out;
}

// Stores each Postmaster domain's health on its row (for joins in every
// domain list). Runs after each sync and once at boot.
async function refreshLevels() {
  const { rows } = await query('SELECT domain FROM postmaster_domains');
  const h = await health(rows.map((r) => r.domain));
  for (const [domain, x] of h) {
    await query('UPDATE postmaster_domains SET level = $2, spam_now = $3, spam7 = $4, last_day = $5 WHERE domain = $1',
      [domain, x.level, x.spam, x.spam7, x.last_day]);
  }
  return h.size;
}

// The page's rows: every client domain with its Postmaster state and health.
async function overview() {
  const ours = await ourDomains();
  const h = await health(ours.map((o) => o.domain));
  const { rows: alerts } = await query('SELECT domain, max(alerted_at) AS alerted_at FROM domain_alerts WHERE cleared_at IS NULL GROUP BY domain');
  const alertBy = new Map(alerts.map((a) => [a.domain, a.alerted_at]));
  return ours.map((o) => ({ domain: o.domain, clients: o.clients || '', active: o.active, sources: o.sources || [], ...h.get(o.domain), alerted_at: alertBy.get(o.domain) || null }));
}

module.exports = { afterSync, health, refreshLevels, level, WARN, BAD, status, config, saveClient, disconnect, authUrl, finishConnect, sync, tick, overview, tryVerify, addDomain, PmError, SCOPES };

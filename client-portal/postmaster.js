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
async function api(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${await accessToken()}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data.error && data.error.message) || `HTTP ${res.status}`;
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
    SELECT domain, string_agg(DISTINCT who, ', ') AS clients, bool_or(active) AS active FROM (
      SELECT lower(d.domain) AS domain, COALESCE(NULLIF(u.company, ''), NULLIF(u.name, ''), u.email) AS who,
        EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id AND o.status = 'active') AS active
        FROM domains d JOIN users u ON u.id = d.user_id
      UNION ALL
      SELECT lower(a.domain), NULL, a.status = 'active' FROM active_domains a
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
// add: also add the missing ones to Postmaster (and fetch their TXT records).
let running = null;
function sync({ add = false } = {}) {
  if (running) return running;
  running = (async () => {
    const out = { domains: 0, added: 0, verified: 0, unverified: 0, missing: 0, errors: [] };
    try {
      const pm = await listPostmaster();
      const ours = await ourDomains();
      out.domains = ours.length;
      const verified = [];
      for (const { domain } of ours) {
        try {
          let d = pm.get(domain);
          if (!d && add) {
            const tok = await addDomain(domain);
            out.added += 1;
            await upsert(domain, { state: 'unverified', token: tok });
            d = { verificationState: 'UNVERIFIED' };
          }
          if (!d) { out.missing += 1; await upsert(domain, { state: 'missing' }); continue; }
          if (d.verificationState === 'VERIFIED') {
            verified.push(domain);
            await upsert(domain, { state: 'verified', permission: d.permission });
            continue;
          }
          const { rows: [row] } = await query('SELECT txt_token FROM postmaster_domains WHERE domain = $1', [domain]);
          const tok = (row && row.txt_token) || await verificationToken(domain).catch(() => null);
          if (await tryVerify(domain, tok).catch(() => false)) {
            out.verified += 1;
            verified.push(domain);
            await upsert(domain, { state: 'verified', permission: d.permission, token: tok });
          } else {
            out.unverified += 1;
            await upsert(domain, { state: 'unverified', permission: d.permission, token: tok });
          }
        } catch (err) {
          out.errors.push(`${domain}: ${err.message}`);
          await upsert(domain, { state: 'error', error: err.message.slice(0, 300) });
          if (/isn't enabled|isn't connected|expired or was removed/.test(err.message)) throw err;
        }
      }
      if (verified.length) {
        await pullStats(verified);
        await pullCompliance(verified);
      }
      await setKey('postmaster_last_sync', new Date().toISOString());
      await setKey('postmaster_last_error', out.errors.length ? out.errors.slice(0, 3).join(' · ').slice(0, 500) : null);
      return out;
    } catch (err) {
      await setKey('postmaster_last_error', err.message.slice(0, 500));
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

// The page's rows: every client domain with its Postmaster state, latest day,
// 7-day averages and a 30-day spam-rate series.
async function overview() {
  const ours = await ourDomains();
  const { rows: pm } = await query('SELECT * FROM postmaster_domains');
  const { rows: stats } = await query(`SELECT domain, day::text AS day, spam_rate, spf_rate, dkim_rate, dmarc_rate, error_rate
    FROM postmaster_stats WHERE day > CURRENT_DATE - ${DAYS + 2} ORDER BY day`);
  const pmBy = new Map(pm.map((r) => [r.domain, r]));
  const statsBy = new Map();
  for (const s of stats) statsBy.set(s.domain, [...(statsBy.get(s.domain) || []), s]);
  const avg = (list, k) => { const v = list.map((s) => s[k]).filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  return ours.map((o) => {
    const p = pmBy.get(o.domain) || {};
    const series = statsBy.get(o.domain) || [];
    const last = [...series].reverse().find((s) => s.spam_rate != null) || series[series.length - 1] || null;
    const week = series.slice(-7);
    return {
      domain: o.domain, clients: o.clients || '', active: o.active,
      state: p.state || 'missing', txt_token: p.state === 'verified' ? null : p.txt_token || null, error: p.error || null,
      checked_at: p.checked_at || null, stats_at: p.stats_at || null,
      last_day: last ? last.day : null, spam: last ? last.spam_rate : null,
      spam7: avg(week, 'spam_rate'), spf7: avg(week, 'spf_rate'), dkim7: avg(week, 'dkim_rate'), dmarc7: avg(week, 'dmarc_rate'), errors7: avg(week, 'error_rate'),
      series: series.map((s) => [s.day, s.spam_rate]),
      compliance: p.compliance || null,
    };
  });
}

module.exports = { config, saveClient, disconnect, authUrl, finishConnect, sync, tick, overview, tryVerify, addDomain, PmError, SCOPES };

// Background queue that connects mailboxes to sequencers, one at a time (a
// headless browser uses a few hundred MB, so never two at once). Each job's
// outcome goes on mailbox_connections (what the client sees) and on the job
// itself (with the step and on-screen details of a failure, for fixing).
const { query } = require('./db');
const onboarding = require('./onboarding');
const signin = require('./signin');
const sequencers = require('./sequencers');
const dnscheck = require('./dnscheck');

const JOB_TIMEOUT = 4 * 60 * 1000;
let busy = false;
let timer = null;

// consentUrl: for consent-based sequencers (PlusVibe), the sign-in link the
// client opens; stored encrypted and cleared on any other status.
const setConn = (mailboxId, sequencerId, status, error = '', consentUrl = null) => query(
  `INSERT INTO mailbox_connections (mailbox_id, sequencer_id, status, error, updated_at, consent_url, consent_at)
   VALUES ($1, $2, $3, $4, now(), $5, CASE WHEN $5::bytea IS NULL THEN NULL ELSE now() END)
   ON CONFLICT (mailbox_id, sequencer_id) DO UPDATE SET status = EXCLUDED.status, error = EXCLUDED.error, updated_at = now(),
     consent_url = EXCLUDED.consent_url, consent_at = EXCLUDED.consent_at`,
  [mailboxId, sequencerId, status, String(error).slice(0, 500), consentUrl ? onboarding.encrypt(consentUrl) : null]);

// The same for a pre-warmed stock inbox (admin panel).
const setConnP = (prewarmedId, sequencerId, status, error = '', consentUrl = null) => query(
  `INSERT INTO prewarmed_connections (prewarmed_id, sequencer_id, status, error, updated_at, consent_url, consent_at)
   VALUES ($1, $2, $3, $4, now(), $5, CASE WHEN $5::bytea IS NULL THEN NULL ELSE now() END)
   ON CONFLICT (prewarmed_id, sequencer_id) DO UPDATE SET status = EXCLUDED.status, error = EXCLUDED.error, updated_at = now(),
     consent_url = EXCLUDED.consent_url, consent_at = EXCLUDED.consent_at`,
  [prewarmedId, sequencerId, status, String(error).slice(0, 500), consentUrl ? onboarding.encrypt(consentUrl) : null]);
// A job's connection row, whichever kind of inbox it is for.
const setJobConn = (job, status, error = '', consentUrl = null) => (job.prewarmed_id
  ? setConnP(job.prewarmed_id, job.sequencer_id, status, error, consentUrl)
  : setConn(job.mailbox_id, job.sequencer_id, status, error, consentUrl));

// Google or Microsoft: where the mailbox really lives. The domain's live MX
// records decide (a mailbox typed "Google" on a Microsoft domain must get a
// Microsoft sign-in); then the last saved DNS check; then the mailbox's type.
const MX_GOOGLE = /(^|\.)(google\.com|googlemail\.com)$/i;
const MX_MICROSOFT = /(^|\.)(outlook\.com|office365\.us|protection\.outlook\.com)$/i;
const mxCache = new Map(); // domain -> { at, kind }
async function liveMx(domain) {
  const hit = mxCache.get(domain);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.kind;
  const kind = await lookupMx(domain);
  mxCache.set(domain, { at: Date.now(), kind });
  return kind;
}
async function lookupMx(domain) {
  try {
    const mx = await Promise.race([
      require('dns').promises.resolveMx(domain),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 8000)),
    ]);
    // The lowest-priority MX is where mail goes; a domain can list several providers.
    const hosts = mx.sort((a, b) => a.priority - b.priority).map((r) => String(r.exchange).replace(/\.$/, ''));
    for (const h of hosts) {
      if (MX_GOOGLE.test(h)) return 'google';
      if (MX_MICROSOFT.test(h)) return 'microsoft';
    }
  } catch { /* fall back below */ }
  return null;
}
async function providerOf(m) {
  const domain = String(m.email).split('@')[1].toLowerCase();
  const live = await liveMx(domain);
  if (live) return live;
  const { rows: [d] } = await query("SELECT dns->>'detected' AS detected FROM domains WHERE user_id = $1 AND domain = $2", [m.user_id, domain]);
  if (d && ['google', 'microsoft'].includes(d.detected)) return d.detected;
  return m.inbox_type ? dnscheck.providerOf({ inbox_type: m.inbox_type, label: m.inbox_label }) : null;
}

// Adds jobs for these mailboxes (skipping ones already connected or waiting).
async function enqueue(userId, sequencerId, mailboxIds, { retry = false } = {}) {
  let added = 0;
  for (const id of mailboxIds) {
    const { rows: [c] } = await query('SELECT status FROM mailbox_connections WHERE mailbox_id = $1 AND sequencer_id = $2', [id, sequencerId]);
    if (c && ['queued', 'running'].includes(c.status)) continue;
    if (c && c.status === 'authorize' && !retry) continue;
    if (c && c.status === 'connected' && !retry) continue;
    await query('INSERT INTO connect_jobs (user_id, sequencer_id, mailbox_id) VALUES ($1, $2, $3)', [userId, sequencerId, id]);
    await setConn(id, sequencerId, 'queued');
    added += 1;
  }
  kick();
  return added;
}
// Pre-warmed inboxes (admin panel), Google or Microsoft.
async function enqueuePrewarmed(userId, sequencerId, ids, { retry = false } = {}) {
  let added = 0;
  for (const id of ids) {
    const { rows: [c] } = await query('SELECT status FROM prewarmed_connections WHERE prewarmed_id = $1 AND sequencer_id = $2', [id, sequencerId]);
    if (c && ['queued', 'running'].includes(c.status)) continue;
    if (c && ['authorize', 'connected'].includes(c.status) && !retry) continue;
    await query('INSERT INTO connect_jobs (user_id, sequencer_id, prewarmed_id) VALUES ($1, $2, $3)', [userId, sequencerId, id]);
    await setConnP(id, sequencerId, 'queued');
    added += 1;
  }
  kick();
  return added;
}

async function runJob(job) {
  const step = (s) => { job.step = s; query('UPDATE connect_jobs SET step = $2 WHERE id = $1', [job.id, s]).catch(() => {}); };
  const { rows: [seq] } = await query('SELECT * FROM sequencer_accounts WHERE id = $1', [job.sequencer_id]);
  const { rows: [m] } = job.prewarmed_id
    ? await query('SELECT w.id, w.email, w.password, w.inbox_type, NULL::int AS user_id, p.label AS inbox_label FROM prewarmed w LEFT JOIN pricing p ON p.inbox_type = w.inbox_type WHERE w.id = $1', [job.prewarmed_id])
    : await query('SELECT m.*, p.label AS inbox_label FROM mailboxes m LEFT JOIN pricing p ON p.inbox_type = m.inbox_type WHERE m.id = $1', [job.mailbox_id]);
  if (!seq || !m) throw new sequencers.SeqError('The sequencer or mailbox was removed');
  const provider = sequencers.PROVIDERS[seq.provider];
  if (!provider || (!provider.connect && !provider.consent)) throw new sequencers.SeqError('This sequencer is CSV-only');
  const kind = await providerOf(m);
  if (!kind) throw new sequencers.SeqError('Unknown mailbox type: set it to a Google or Microsoft type (Mailboxes → type) and retry');
  // Automatic sequencer connection is offered for Microsoft mailboxes, and for the
  // Google Workspace mailboxes the portal set up itself (their 2FA key is ours and
  // the sequencer's app is trusted in their Admin console).
  const ourWorkspace = kind === 'google' && provider.consent && (await query(
    "SELECT 1 FROM gw_setups WHERE user_id = $1 AND lower(domain) = lower(split_part($2, '@', 2)) AND step <> 'failed' LIMIT 1",
    [m.user_id, m.email])).rows.length > 0;
  // Pre-warmed stock (admin panel) is Mithmill's own: Google and Microsoft both.
  if (kind !== 'microsoft' && !ourWorkspace && !job.prewarmed_id) throw new sequencers.SeqError('Automatic sequencer connection is for Microsoft mailboxes only. Add Google mailboxes in the sequencer directly (or with the CSV)');
  const creds = JSON.parse(onboarding.decrypt(seq.creds));
  if (provider.consent) {
    // API only: no browser, no mailbox password. Returns { authorizeUrl } or { note } when already connected.
    if (provider.restricted && !(await allowedUser(seq.user_id, seq.provider))) throw new sequencers.SeqError('Coming soon for this account');
    const res = await provider.startConsent({ creds, mailbox: { email: m.email, provider: kind }, step });
    if (!res.authorizeUrl || !provider.autoSignIn) return res;
    return autoApprove({ provider, creds, m, kind, res, step, job });
  }
  const mailbox = { email: m.email, password: onboarding.decrypt(m.password), provider: kind };

  step('Starting browser');
  const browser = await signin.launch();
  let page;
  try {
    page = await signin.newPage(browser);
    const work = provider.connect({ creds, mailbox, page, step });
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new sequencers.SeqError(`Timed out at "${job.step}"`)), JOB_TIMEOUT));
    return await Promise.race([work, timeout]);
  } catch (err) {
    if (!err.diag && page) err.diag = await signin.diag(page);
    throw err;
  } finally {
    await browser.close().catch(() => {});
  }
}

// Signs in to the sequencer's Google / Microsoft link as the mailbox, with the
// mailbox's credentials from the dashboard, then waits for the sequencer to
// report the mailbox ACTIVE. If the sign-in can't finish (e.g. 2-Step
// Verification), the link is kept so it can still be approved by hand.
async function autoApprove({ provider, creds, m, kind, res, step, job }) {
  const name = provider.name.replace(/ \(beta\)$/, '');
  const who = kind === 'microsoft' ? 'Microsoft' : 'Google';
  let browser;
  try {
    step(`${who}: signing in as the mailbox`);
    browser = await signin.launch();
    const page = await signin.newPage(browser);
    const work = signin.completeSignIn(page, res.authorizeUrl, kind, m.email, onboarding.decrypt(m.password), step);
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new sequencers.SeqError(`Timed out at "${job.step}"`)), JOB_TIMEOUT));
    await Promise.race([work, timeout]);
    step(`${name}: confirm`);
    for (let i = 0; i < 15; i += 1) {
      const accounts = await provider.verify(creds, [String(m.email).toLowerCase()]).catch(() => new Map());
      const acc = accounts.get(String(m.email).toLowerCase());
      if (acc && String(acc.status).toUpperCase() === 'ACTIVE') return { note: acc.id ? `Connected (${name} id ${acc.id})` : 'Connected' };
      await signin.sleep(6000);
    }
    // Signed in, but not confirmed yet: keep checking in the background.
    return { authorizeUrl: res.authorizeUrl, note: `Signed in; waiting for ${name} to confirm` };
  } catch (err) {
    console.warn(`[connect] job ${job.id} automatic ${who} sign-in failed: ${err.message}`);
    await query('UPDATE connect_jobs SET diag = $2 WHERE id = $1', [job.id, err.diag ? JSON.stringify(err.diag) : null]).catch(() => {});
    return { authorizeUrl: res.authorizeUrl, note: `Automatic sign-in failed: ${String(err.message).slice(0, 200)}. Fix that and Retry, or click Authorize` };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    // A job left 'running' by an instance that went away (a deploy) goes back in the queue, or fails after two tries.
    const { rows: stale } = await query(
      `UPDATE connect_jobs SET status = CASE WHEN attempts < 2 THEN 'queued' ELSE 'failed' END,
              error = CASE WHEN attempts < 2 THEN error ELSE 'Interrupted by a server restart' END,
              finished_at = CASE WHEN attempts < 2 THEN NULL ELSE now() END
        WHERE status = 'running' AND started_at < now() - interval '${Math.round((JOB_TIMEOUT * 2) / 60000)} minutes'
          AND worker_id IS NULL AND desk_by IS NULL
        RETURNING mailbox_id, prewarmed_id, sequencer_id, status`);
    for (const r of stale) await setJobConn(r, r.status, r.status === 'failed' ? 'Interrupted by a server restart. Retry' : '');
    for (;;) {
      const { rows: [job] } = await query(
        `UPDATE connect_jobs SET status = 'running', started_at = now(), attempts = attempts + 1
          WHERE id = (SELECT j.id FROM connect_jobs j
                        LEFT JOIN prewarmed w ON w.id = j.prewarmed_id LEFT JOIN mailboxes m ON m.id = j.mailbox_id
                       WHERE j.status = 'queued'
                         AND NOT ($1 AND COALESCE(w.inbox_type, m.inbox_type, '') ILIKE '%google%')
                         -- Google pre-warmed stock connects on our laptops / at the connect desk (handoff.js).
                         AND NOT (j.prewarmed_id IS NOT NULL AND COALESCE(w.inbox_type, '') ILIKE '%google%')
                       ORDER BY j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED)
          RETURNING *`, [await googlePaused()]);
      if (!job) { await verifyConsents(); break; }
      await setJobConn(job, 'running');
      try {
        const result = await runJob(job) || {};
        if (result.authorizeUrl) {
          // Waiting for the client to open the link and click Allow; verifyConsents() confirms it.
          await query("UPDATE connect_jobs SET status = 'done', step = $2, error = $3, finished_at = now() WHERE id = $1", [job.id, job.step || '', result.note || 'Sign-in link ready; waiting for approval']);
          await setJobConn(job, 'authorize', result.note || '', result.authorizeUrl);
          continue;
        }
        await query("UPDATE connect_jobs SET status = 'done', step = $2, error = $3, finished_at = now() WHERE id = $1", [job.id, job.step || '', result.note || '']);
        await setJobConn(job, 'connected', result.note || '');
        await query('UPDATE sequencer_accounts SET last_ok_at = now() WHERE id = $1', [job.sequencer_id]);
        if (job.prewarmed_id) await warmupOnEmails(job.sequencer_id, [await prewarmedEmail(job.prewarmed_id)]);
        else await warmupOn(job.sequencer_id, [job.mailbox_id]);
      } catch (err) {
        const msg = String(err.message || err).slice(0, 500);
        console.warn(`[connect] job ${job.id} failed at "${job.step || ''}": ${msg}`);
        await query("UPDATE connect_jobs SET status = 'failed', step = $2, error = $3, diag = $4, finished_at = now() WHERE id = $1",
          [job.id, job.step || '', msg, err.diag ? JSON.stringify(err.diag) : null]);
        await setJobConn(job, 'failed', msg);
        // Google refusing our sign-ins outright: stop Google sign-ins for a while instead of burning the queue.
        if (/may not be secure/.test(msg)) await pauseGoogle();
        // The same Workspace blocks the app for every inbox on this domain: don't sign the rest in for nothing.
        if (job.prewarmed_id && /blocks this sequencer's app/.test(msg)) {
          const { rows: same } = await query(
            `UPDATE connect_jobs j SET status = 'failed', error = $3, finished_at = now() FROM prewarmed w
              WHERE j.prewarmed_id = w.id AND j.status = 'queued' AND j.sequencer_id = $1
                AND lower(w.domain) = (SELECT lower(domain) FROM prewarmed WHERE id = $2) RETURNING j.prewarmed_id, j.sequencer_id, j.mailbox_id`,
            [job.sequencer_id, job.prewarmed_id, msg]);
          for (const r of same) await setJobConn(r, 'failed', msg);
          if (same.length) console.warn(`[connect] app blocked on this domain: ${same.length} queued inbox(es) skipped`);
        }
      }
    }
  } catch (err) {
    console.error('[connect] queue error:', err);
  } finally {
    busy = false;
  }
}

async function allowedUser(userId, providerKey) {
  const { rows: [u] } = await query('SELECT email, role FROM users WHERE id = $1', [userId]);
  return Boolean(u) && (['admin', 'staff'].includes(u.role) || sequencers.allowed(providerKey, u.email));
}

// Mailboxes waiting for the client's approval: ask the sequencer (one call per
// domain) and mark them connected only when it reports the mailbox ACTIVE.
// Links not used within LINK_TTL fail with "Retry for a new link".
const LINK_TTL_MS = 24 * 3600 * 1000;
const VERIFY_EVERY_MS = 10000;
let lastVerify = 0;
async function verifyConsents({ force = false } = {}) {
  if (!force && Date.now() - lastVerify < VERIFY_EVERY_MS) return;
  lastVerify = Date.now();
  const { rows } = await query(
    `SELECT c.mailbox_id, c.sequencer_id, c.consent_at, lower(m.email) AS email, s.provider, s.creds
       FROM mailbox_connections c JOIN mailboxes m ON m.id = c.mailbox_id JOIN sequencer_accounts s ON s.id = c.sequencer_id
      WHERE c.status = 'authorize'`);
  const { rows: pre } = await query(
    `SELECT c.prewarmed_id, c.sequencer_id, c.consent_at, lower(w.email) AS email, s.provider, s.creds
       FROM prewarmed_connections c JOIN prewarmed w ON w.id = c.prewarmed_id JOIN sequencer_accounts s ON s.id = c.sequencer_id
      WHERE c.status = 'authorize'`);
  rows.push(...pre);
  const bySeq = new Map();
  for (const r of rows) bySeq.set(r.sequencer_id, [...(bySeq.get(r.sequencer_id) || []), r]);
  for (const [seqId, list] of bySeq) {
    const provider = sequencers.PROVIDERS[list[0].provider];
    if (!provider || !provider.verify) continue;
    let accounts;
    try {
      accounts = await provider.verify(JSON.parse(onboarding.decrypt(list[0].creds)), list.map((r) => r.email));
    } catch (err) {
      console.warn(`[connect] verify sequencer ${seqId} failed: ${err.message}`);
      continue; // keep waiting; the next check tries again
    }
    const set = (r, ...a) => (r.prewarmed_id ? setConnP(r.prewarmed_id, seqId, ...a) : setConn(r.mailbox_id, seqId, ...a));
    for (const r of list) {
      const acc = accounts.get(r.email);
      if (acc && String(acc.status).toUpperCase() === 'ACTIVE') {
        await set(r, 'connected', acc.id ? `Connected (${provider.name.replace(/ \(beta\)$/, '')} id ${acc.id})` : 'Connected');
        await query('UPDATE sequencer_accounts SET last_ok_at = now() WHERE id = $1', [seqId]);
        if (r.prewarmed_id) await warmupOnEmails(seqId, [r.email]); else await warmupOn(seqId, [r.mailbox_id]);
      } else if (r.consent_at && Date.now() - new Date(r.consent_at).getTime() > LINK_TTL_MS) {
        await set(r, 'failed', 'The sign-in link wasn\'t approved within 24 hours. Retry for a new link');
      } else if (acc) {
        await query(`UPDATE ${r.prewarmed_id ? 'prewarmed_connections' : 'mailbox_connections'} SET error = $3 WHERE ${r.prewarmed_id ? 'prewarmed_id' : 'mailbox_id'} = $1 AND sequencer_id = $2 AND status = 'authorize'`,
          [r.prewarmed_id || r.mailbox_id, seqId, `${provider.name.replace(/ \(beta\)$/, '')} shows it as ${acc.status}. Authorize again if it stays like this`]);
      }
    }
  }
}

const prewarmedEmail = async (id) => (await query('SELECT lower(email) AS email FROM prewarmed WHERE id = $1', [id])).rows.map((r) => r.email)[0];
// Turns warm-up on in the sequencer for these addresses where it's off. Best effort.
async function warmupOnEmails(sequencerId, emails) {
  try {
    const { rows: [seq] } = await query('SELECT provider, creds FROM sequencer_accounts WHERE id = $1', [sequencerId]);
    const provider = seq && sequencers.PROVIDERS[seq.provider];
    const list = emails.filter(Boolean);
    if (!provider || !provider.verify || !provider.enableWarmup || !list.length) return;
    const creds = JSON.parse(onboarding.decrypt(seq.creds));
    const accounts = await provider.verify(creds, list);
    const cold = list.filter((e) => { const a = accounts.get(e); return a && a.warmup === false; }).map((e) => ({ ...accounts.get(e), email: e }));
    if (cold.length) await provider.enableWarmup(creds, cold);
  } catch (err) {
    console.warn(`[connect] warm-up on for sequencer ${sequencerId} failed: ${err.message}`);
  }
}
// Turns warm-up on in the sequencer for these mailboxes where it's off. Best effort.
async function warmupOn(sequencerId, mailboxIds) {
  try {
    const { rows: [seq] } = await query('SELECT provider, creds FROM sequencer_accounts WHERE id = $1', [sequencerId]);
    const provider = seq && sequencers.PROVIDERS[seq.provider];
    if (!provider || !provider.verify || !provider.enableWarmup) return;
    const { rows } = await query('SELECT lower(email) AS email FROM mailboxes WHERE id = ANY($1)', [mailboxIds]);
    const creds = JSON.parse(onboarding.decrypt(seq.creds));
    const accounts = await provider.verify(creds, rows.map((r) => r.email));
    const cold = rows.filter((r) => { const a = accounts.get(r.email); return a && a.warmup === false; }).map((r) => ({ ...accounts.get(r.email), email: r.email }));
    if (cold.length) await provider.enableWarmup(creds, cold);
  } catch (err) {
    console.warn(`[connect] warm-up on for sequencer ${sequencerId} failed: ${err.message}`);
  }
}

// ---- Daily health check: every mailbox marked connected is checked with its
// sequencer once a day. Disconnected ones (an error in the sequencer) are queued
// to reconnect; ones no longer in the sequencer are only flagged, since the
// client may have removed them on purpose. afterHealth.fn(userId, report) tells
// the client.
const HEALTH_EVERY_MS = 24 * 3600 * 1000;
const afterHealth = { fn: null };
const shortName = (p) => p.name.replace(/ \(beta\)$/, '');
async function healthCheck({ force = false } = {}) {
  const { rows: [last] } = await query("SELECT value FROM settings WHERE key = 'seq_health_last'");
  if (!force && last && Date.now() - new Date(last.value).getTime() < HEALTH_EVERY_MS - 10 * 60 * 1000) return null;
  await query("INSERT INTO settings (key, value) VALUES ('seq_health_last', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [new Date().toISOString()]);
  const { rows } = await query(
    `SELECT c.mailbox_id, c.sequencer_id, lower(m.email) AS email, s.user_id, s.provider, s.label, s.creds
       FROM mailbox_connections c JOIN mailboxes m ON m.id = c.mailbox_id JOIN sequencer_accounts s ON s.id = c.sequencer_id
      WHERE c.status = 'connected'`);
  const bySeq = new Map();
  for (const r of rows) bySeq.set(r.sequencer_id, [...(bySeq.get(r.sequencer_id) || []), r]);
  const report = new Map(); // userId -> { reconnecting: [], missing: [] }
  let checked = 0;
  for (const [seqId, list] of bySeq) {
    const provider = sequencers.PROVIDERS[list[0].provider];
    if (!provider || !provider.verify) continue;
    let accounts;
    try {
      accounts = await provider.verify(JSON.parse(onboarding.decrypt(list[0].creds)), list.map((r) => r.email));
    } catch (err) {
      console.warn(`[health] sequencer ${seqId} check failed: ${err.message}`);
      continue; // tomorrow's check tries again
    }
    // None found at all usually means a changed key or workspace, not every mailbox removed.
    if (!accounts.size && list.length > 3) { console.warn(`[health] sequencer ${seqId}: none of ${list.length} mailboxes found; skipped`); continue; }
    checked += list.length;
    const name = list[0].label || shortName(provider);
    const lost = [];
    const coldWarmup = []; // connected, but warm-up off / paused / dropped
    const repOf = (r) => { if (!report.has(r.user_id)) report.set(r.user_id, { reconnecting: [], missing: [], warmup: [] }); return report.get(r.user_id); };
    for (const r of list) {
      const acc = accounts.get(r.email);
      const rep = () => repOf(r);
      if (!acc) {
        await setConn(r.mailbox_id, seqId, 'failed', `Not in ${name} anymore (removed there?). Retry to add it back`);
        rep().missing.push({ email: r.email, seq: name });
      } else if (String(acc.status).toUpperCase() !== 'ACTIVE') {
        lost.push(r.mailbox_id);
        rep().reconnecting.push({ email: r.email, seq: name });
      } else if (acc.warmup === false) {
        coldWarmup.push({ r, acc });
      }
    }
    // Warm-up back on for connected mailboxes where it's off (reconnected ones get it after connecting).
    if (coldWarmup.length && provider.enableWarmup) {
      try {
        await provider.enableWarmup(JSON.parse(onboarding.decrypt(list[0].creds)), coldWarmup.map(({ r, acc }) => ({ ...acc, email: r.email })));
        for (const { r } of coldWarmup) repOf(r).warmup.push({ email: r.email, seq: name });
      } catch (err) { console.warn(`[health] sequencer ${seqId} warm-up on failed: ${err.message}`); }
    }
    if (lost.length) {
      for (const id of lost) await setConn(id, seqId, 'failed', `Disconnected in ${name}; reconnecting`);
      await enqueue(list[0].user_id, seqId, lost, { retry: true });
    }
  }
  const sum = (k) => [...report.values()].reduce((n, x) => n + x[k].length, 0);
  console.log(`[health] checked ${checked} connected mailboxes; ${sum('reconnecting')} reconnecting, ${sum('missing')} missing, warm-up turned on for ${sum('warmup')}`);
  if (afterHealth.fn) {
    for (const [userId, rep] of report) await afterHealth.fn(userId, rep).catch((err) => console.warn('[health] notify failed:', err.message));
  }
  return { checked, report };
}

// Re-queue failed pre-warmed connections (all sequencers, or one). Skips Google inboxes that
// failed on "verify it's you" and still have no 2FA key: they'd fail the same way.
async function retryFailedPrewarmed(userId, sequencerId = null) {
  const { rows } = await query(
    `SELECT c.prewarmed_id, c.sequencer_id FROM prewarmed_connections c JOIN prewarmed w ON w.id = c.prewarmed_id
      WHERE c.status = 'failed' AND ($1::int IS NULL OR c.sequencer_id = $1)
        AND NOT (w.totp_secret IS NULL AND c.error ILIKE '%verify it%')`, [sequencerId]);
  const bySeq = new Map();
  for (const r of rows) bySeq.set(r.sequencer_id, [...(bySeq.get(r.sequencer_id) || []), r.prewarmed_id]);
  let queued = 0;
  for (const [seq, ids] of bySeq) queued += await enqueuePrewarmed(userId, seq, ids, { retry: true });
  const { rows: [{ n }] } = await query(
    `SELECT count(*)::int AS n FROM prewarmed_connections c JOIN prewarmed w ON w.id = c.prewarmed_id
      WHERE c.status = 'failed' AND ($1::int IS NULL OR c.sequencer_id = $1)`, [sequencerId]);
  return { queued, skipped: n };
}

// Google sometimes refuses sign-ins from our servers for a while ("This browser or app may not be
// secure"). After 3 of those within 15 minutes, Google jobs wait 3 hours (Microsoft ones carry on).
const GOOGLE_PAUSE_MS = 3 * 3600e3;
async function googlePaused() {
  const { rows: [r] } = await query("SELECT value FROM settings WHERE key = 'connect_google_paused_until'");
  return Boolean(r && r.value && Date.parse(r.value) > Date.now());
}
async function pauseGoogle() {
  const { rows: [{ n }] } = await query("SELECT count(*)::int AS n FROM connect_jobs WHERE status = 'failed' AND error ILIKE '%may not be secure%' AND finished_at > now() - interval '15 minutes'");
  if (n < 3 || await googlePaused()) return;
  const until = new Date(Date.now() + GOOGLE_PAUSE_MS).toISOString();
  await query("INSERT INTO settings (key, value) VALUES ('connect_google_paused_until', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [until]);
  console.warn(`[connect] Google is refusing sign-ins; Google connections paused until ${until}`);
}
async function googlePauseUntil() {
  const { rows: [r] } = await query("SELECT value FROM settings WHERE key = 'connect_google_paused_until'");
  return r && r.value && Date.parse(r.value) > Date.now() ? r.value : null;
}

function kick() { setImmediate(() => { tick(); }); }

// Jobs interrupted by a restart go back in the queue (twice at most).
async function start() {
  if (process.env.CONNECT_WORKER === 'off') return;
  await query("UPDATE connect_jobs SET status = 'queued' WHERE status = 'running' AND attempts < 2");
  const { rows } = await query("UPDATE connect_jobs SET status = 'failed', error = 'Interrupted by a server restart', finished_at = now() WHERE status = 'running' RETURNING mailbox_id, prewarmed_id, sequencer_id");
  for (const r of rows) await setJobConn(r, 'failed', 'Interrupted by a server restart. Retry');
  await query("UPDATE mailbox_connections c SET status = 'queued' FROM connect_jobs j WHERE j.mailbox_id = c.mailbox_id AND j.sequencer_id = c.sequencer_id AND j.status = 'queued'");
  await query("UPDATE prewarmed_connections c SET status = 'queued' FROM connect_jobs j WHERE j.prewarmed_id = c.prewarmed_id AND j.sequencer_id = c.sequencer_id AND j.status = 'queued'");
  // One-off: tonight's "may not be secure" refusals go back in the queue; they run once Google sign-ins resume.
  const { rowCount: once4 } = await query("INSERT INTO settings (key, value) VALUES ('pw_requeue_insecure_20261225', now()::text) ON CONFLICT (key) DO NOTHING");
  if (once4) {
    await query("INSERT INTO settings (key, value) VALUES ('connect_google_paused_until', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [new Date(Date.now() + GOOGLE_PAUSE_MS).toISOString()]);
    const { rows } = await query(
      `UPDATE connect_jobs SET status = 'queued', error = '', finished_at = NULL, attempts = 0
        WHERE prewarmed_id IS NOT NULL AND status = 'failed' AND error ILIKE '%may not be secure%' AND finished_at > now() - interval '1 day'
        RETURNING prewarmed_id, sequencer_id, mailbox_id`);
    for (const r of rows) await setJobConn(r, 'queued');
    console.log(`[connect] Google sign-ins paused 3 h; ${rows.length} refused connection(s) re-queued`);
  }
  // One-off (asked by the owner): retry the failed pre-warmed connections with the second-consent fix.
  const { rowCount: once3 } = await query("INSERT INTO settings (key, value) VALUES ('pw_retry_failed_20261225', now()::text) ON CONFLICT (key) DO NOTHING");
  if (once3) {
    const { rows: [s] } = await query("SELECT s.user_id FROM sequencer_accounts s JOIN users u ON u.id = s.user_id WHERE u.role IN ('admin', 'staff') ORDER BY s.id LIMIT 1");
    if (s) { const r = await retryFailedPrewarmed(s.user_id); console.log(`[connect] retrying ${r.queued} failed pre-warmed connection(s); ${r.skipped} left (no 2FA key)`); }
  }
  // One-off: Google blocks Instantly on the pre-warmed Workspaces ("This app is blocked"), so the
  // queued Google pre-warmed connections would all fail after a sign-in each. Stop them; Connect re-queues.
  const { rowCount: once2 } = await query("INSERT INTO settings (key, value) VALUES ('pw_cancel_google_queue_20261224', now()::text) ON CONFLICT (key) DO NOTHING");
  if (once2) {
    const g = "SELECT id FROM prewarmed WHERE inbox_type = 'google_pre_warmed'";
    const { rowCount: n } = await query(`DELETE FROM connect_jobs WHERE status = 'queued' AND prewarmed_id IN (${g})`);
    await query(`DELETE FROM prewarmed_connections WHERE status = 'queued' AND prewarmed_id IN (${g})`);
    console.log(`[connect] cancelled ${n} queued Google pre-warmed connection(s) (app blocked by Workspace)`);
  }
  // One-off (asked by the owner): cancel the Microsoft pre-warmed inboxes still queued from the 24 Dec batch.
  const { rowCount: once } = await query("INSERT INTO settings (key, value) VALUES ('pw_cancel_ms_queue_20261224', now()::text) ON CONFLICT (key) DO NOTHING");
  if (once) {
    const ms = "SELECT id FROM prewarmed WHERE inbox_type = 'microsoft_pre_warmed'";
    const { rowCount: n } = await query(`DELETE FROM connect_jobs WHERE status = 'queued' AND prewarmed_id IN (${ms})`);
    await query(`DELETE FROM prewarmed_connections WHERE status = 'queued' AND prewarmed_id IN (${ms})`);
    console.log(`[connect] cancelled ${n} queued Microsoft pre-warmed connection(s)`);
  }
  timer = setInterval(tick, 15000);
  kick();
  // The daily health check: looked at hourly, runs once every 24 hours (survives restarts).
  const health = () => healthCheck().catch((err) => console.error('[health] failed:', err));
  setTimeout(health, 60 * 1000);
  setInterval(health, 3600 * 1000);
}

module.exports = { setJobConn, warmupOnEmails, providerOf, enqueue, enqueuePrewarmed, retryFailedPrewarmed, googlePauseUntil, start, kick, verifyConsents, healthCheck, afterHealth, timer: () => timer };

// Google pre-warmed connects, handed off from the server: our own laptops (connect
// workers) sign in with a real browser, and a person at the connect desk finishes
// the ones Google challenges. The server starts the sequencer's sign-in session
// (its API key stays here), hands out the sign-in link, and confirms the result
// with the sequencer. Microsoft and client mailboxes stay on the server (connector.js).
const crypto = require('crypto');
const { query } = require('./db');
const onboarding = require('./onboarding');
const sequencers = require('./sequencers');
const totp = require('./totp');
const connector = require('./connector');

const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const PAUSE_MS = 3 * 3600e3;
// A worker's failures that a person can finish at the desk (Google challenges / refusals).
const FOR_PERSON = /verify it|recovery email|didn.t finish in time|captcha|may not be secure|security check|wrong code|code was rejected|password field|Choose an account|Timed out/i;
const GOOGLE_PREWARMED = "w.inbox_type ILIKE '%google%'";

// ---- Workers
async function createWorker(name, dailyLimit, userId) {
  const token = `mmw_${crypto.randomBytes(24).toString('base64url')}`;
  const { rows: [w] } = await query(
    'INSERT INTO connect_workers (name, token_hash, daily_limit, created_by) VALUES ($1, $2, $3, $4) RETURNING id, name, daily_limit',
    [name, hash(token), dailyLimit, userId]);
  return { worker: w, token };
}
async function workerByToken(token, ip, version) {
  if (!token || !/^mmw_/.test(token)) return null;
  const { rows: [w] } = await query(
    `UPDATE connect_workers SET last_seen = now(), last_ip = COALESCE($2, last_ip), version = COALESCE($3, version)
      WHERE token_hash = $1 RETURNING *`, [hash(token), ip || null, version || null]);
  return w || null;
}
async function listWorkers() {
  const { rows } = await query(`SELECT w.id, w.name, w.daily_limit, w.enabled, w.paused_until, w.pause_reason, w.last_seen, w.last_ip, w.version, w.created_at,
      (SELECT count(*)::int FROM connect_jobs j WHERE j.worker_id = w.id AND j.started_at >= date_trunc('day', now())) AS today,
      (SELECT count(*)::int FROM connect_jobs j WHERE j.worker_id = w.id AND j.status = 'done' AND j.finished_at >= date_trunc('day', now())) AS today_ok,
      (SELECT j.step FROM connect_jobs j WHERE j.worker_id = w.id AND j.status = 'running' ORDER BY j.id DESC LIMIT 1) AS current_step
    FROM connect_workers w ORDER BY w.id`);
  return rows;
}

// ---- Jobs
// A laptop that went away mid-job (closed, offline) gives its job back after 6 min;
// a desk job left open for 20 min goes back to the desk queue.
async function recoverStale() {
  const { rows } = await query(`UPDATE connect_jobs SET status = 'queued', handoff = NULL,
        desk = desk OR desk_by IS NOT NULL, worker_id = NULL, desk_by = NULL
      WHERE status = 'running' AND ((worker_id IS NOT NULL AND started_at < now() - interval '6 minutes')
         OR (desk_by IS NOT NULL AND started_at < now() - interval '20 minutes'))
      RETURNING *`);
  for (const j of rows) await connector.setJobConn(j, j.desk ? 'desk' : 'queued', j.desk ? (j.error || 'Waiting at the connect desk') : '');
}

async function jobContext(job) {
  const { rows: [seq] } = await query('SELECT * FROM sequencer_accounts WHERE id = $1', [job.sequencer_id]);
  const { rows: [w] } = await query('SELECT id, email, password, totp_secret FROM prewarmed WHERE id = $1', [job.prewarmed_id]);
  if (!seq || !w) throw new sequencers.SeqError('The sequencer or inbox was removed');
  const provider = sequencers.PROVIDERS[seq.provider];
  if (!provider) throw new sequencers.SeqError('Unknown sequencer');
  return { seq, provider, creds: JSON.parse(onboarding.decrypt(seq.creds)), w, mailbox: { email: w.email, password: onboarding.decrypt(w.password), provider: 'google' } };
}

// Starts the sequencer's sign-in session for a job; returns the sign-in link.
async function prepare(job) {
  const { provider, creds, mailbox } = await jobContext(job);
  let out;
  if (provider.prepareOAuth) out = await provider.prepareOAuth({ creds, mailbox });
  else if (provider.consent) {
    const res = await provider.startConsent({ creds, mailbox, step: () => {} });
    if (!res.authorizeUrl) return { already: res.note || 'Connected' };
    out = { authUrl: res.authorizeUrl, state: { consent: true } };
  } else throw new sequencers.SeqError('This sequencer needs the server connect (no hand-off)');
  await query('UPDATE connect_jobs SET handoff = $2 WHERE id = $1', [job.id, JSON.stringify({ state: out.state, url: onboarding.encrypt(out.authUrl).toString('base64') })]);
  return { authUrl: out.authUrl };
}

async function succeed(job, note) {
  await query("UPDATE connect_jobs SET status = 'done', error = $2, desk = false, finished_at = now() WHERE id = $1", [job.id, note || 'Connected']);
  await connector.setJobConn(job, 'connected', note || 'Connected');
  await query('UPDATE sequencer_accounts SET last_ok_at = now() WHERE id = $1', [job.sequencer_id]);
  const { rows: [w] } = await query('SELECT lower(email) AS email FROM prewarmed WHERE id = $1', [job.prewarmed_id]);
  if (w) connector.warmupOnEmails(job.sequencer_id, [w.email]).catch(() => {});
}
async function failJob(job, msg, diag) {
  await query("UPDATE connect_jobs SET status = 'failed', error = $2, diag = COALESCE($3, diag), finished_at = now() WHERE id = $1",
    [job.id, String(msg).slice(0, 500), diag ? JSON.stringify(diag) : null]);
  await connector.setJobConn(job, 'failed', msg);
}
// Back in the queue for a person at the desk.
async function toDesk(job, msg, diag) {
  await query("UPDATE connect_jobs SET status = 'queued', desk = true, worker_id = NULL, desk_by = NULL, error = $2, diag = COALESCE($3, diag), handoff = NULL WHERE id = $1",
    [job.id, String(msg).slice(0, 500), diag ? JSON.stringify(diag) : null]);
  await connector.setJobConn(job, 'desk', msg);
}

const claimSql = (deskOnly) => `UPDATE connect_jobs SET status = 'running', started_at = now(), attempts = attempts + 1, step = '', error = '', %SET%
   WHERE id = (SELECT j.id FROM connect_jobs j JOIN prewarmed w ON w.id = j.prewarmed_id
                WHERE j.status = 'queued' AND ${GOOGLE_PREWARMED} %WHERE%
                ORDER BY ${deskOnly ? 'j.desk DESC, ' : ''}j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED)
   RETURNING *`;

// A laptop asks for its next job: { job } or { wait: seconds, reason }.
async function claimForWorker(worker) {
  await recoverStale().catch(() => {});
  if (!worker.enabled) return { wait: 60, reason: 'Turned off in the admin panel' };
  if (worker.paused_until && new Date(worker.paused_until) > new Date()) return { wait: 120, reason: `Paused until ${new Date(worker.paused_until).toISOString()}: ${worker.pause_reason}` };
  const { rows: [{ n }] } = await query("SELECT count(*)::int AS n FROM connect_jobs WHERE worker_id = $1 AND started_at >= date_trunc('day', now())", [worker.id]);
  if (n >= worker.daily_limit) return { wait: 600, reason: `Daily limit reached (${worker.daily_limit})` };
  // Spread the day's limit over about 8 hours, at least 30 s apart.
  const gapS = Math.max(30, Math.floor(8 * 3600 / Math.max(1, worker.daily_limit)));
  // (Jobs handed back after a refusal no longer carry this laptop's id, so the laptop keeps its own clock.)
  const since = worker.last_job_at ? (Date.now() - new Date(worker.last_job_at).getTime()) / 1000 : 1e9;
  if (since < gapS) return { wait: Math.ceil(gapS - since), reason: 'Pacing' };
  const { rows: [job] } = await query(claimSql(false).replace('%SET%', 'worker_id = $1, desk_by = NULL').replace('%WHERE%', 'AND NOT j.desk'), [worker.id]);
  if (!job) return { wait: 60, reason: 'Nothing queued' };
  await query('UPDATE connect_workers SET last_job_at = now() WHERE id = $1', [worker.id]);
  await connector.setJobConn(job, 'running');
  try {
    const p = await prepare(job);
    if (p.already) { await succeed(job, p.already); return { wait: 1, reason: 'Already connected' }; }
    const { mailbox } = await jobContext(job);
    return { job: { id: job.id, email: mailbox.email, password: mailbox.password, provider: 'google', authUrl: p.authUrl } };
  } catch (err) {
    await failJob(job, err.message, err.diag);
    return { wait: 5, reason: err.message };
  }
}

// The desk takes the next job (ones a laptop handed over first, then the queue), or a chosen one.
async function claimForDesk(userId, jobId = null) {
  await recoverStale().catch(() => {});
  const { rows: [job] } = jobId
    ? await query(claimSql(true).replace('%SET%', 'desk_by = $1, worker_id = NULL').replace('%WHERE%', 'AND j.id = $2'), [userId, jobId])
    : await query(claimSql(true).replace('%SET%', 'desk_by = $1, worker_id = NULL').replace('%WHERE%', ''), [userId]);
  if (!job) return null;
  await connector.setJobConn(job, 'running', 'At the connect desk');
  try {
    const p = await prepare(job);
    if (p.already) { await succeed(job, p.already); return claimForDesk(userId); }
  } catch (err) {
    await failJob(job, err.message, err.diag);
    throw err;
  }
  return deskView(job.id);
}
async function deskView(jobId) {
  const { rows: [j] } = await query(
    `SELECT j.id, j.status, j.error, j.desk, j.started_at, j.handoff, w.email, w.password, w.totp_secret, w.domain, s.label AS sequencer, s.provider
       FROM connect_jobs j JOIN prewarmed w ON w.id = j.prewarmed_id JOIN sequencer_accounts s ON s.id = j.sequencer_id WHERE j.id = $1`, [jobId]);
  if (!j) return null;
  return { id: j.id, status: j.status, why: j.desk ? j.error : '', email: j.email, password: onboarding.decrypt(j.password), has2fa: Boolean(j.totp_secret),
    domain: j.domain, sequencer: j.sequencer, provider: j.provider, started_at: j.started_at, authUrl: j.handoff && j.handoff.url ? onboarding.decrypt(Buffer.from(j.handoff.url, 'base64')) : null };
}

// Asks the sequencer whether the sign-in went through: 'connected' | 'pending' | 'failed'.
async function check(jobId) {
  const { rows: [job] } = await query('SELECT * FROM connect_jobs WHERE id = $1', [jobId]);
  if (!job) return { status: 'gone' };
  if (job.status === 'done') return { status: 'connected', note: job.error };
  if (job.status !== 'running' || !job.handoff) return { status: job.status };
  const { provider, creds, mailbox } = await jobContext(job);
  try {
    if (job.handoff.state && job.handoff.state.consent) {
      const acc = (await provider.verify(creds, [mailbox.email.toLowerCase()])).get(mailbox.email.toLowerCase());
      if (acc && String(acc.status).toUpperCase() === 'ACTIVE') { await succeed(job, 'Connected'); return { status: 'connected', note: 'Connected' }; }
      return { status: 'pending' };
    }
    const r = await provider.checkOAuth({ creds, state: job.handoff.state });
    if (r.done) { await succeed(job, r.note); return { status: 'connected', note: r.note }; }
    return { status: 'pending' };
  } catch (err) {
    return { status: 'error', error: err.message };
  }
}

// A laptop reports how its sign-in ended.
async function workerResult(worker, jobId, { ok, error, step, diag }) {
  const { rows: [job] } = await query('SELECT * FROM connect_jobs WHERE id = $1 AND worker_id = $2', [jobId, worker.id]);
  if (!job) return { status: 'gone' };
  if (step) await query('UPDATE connect_jobs SET step = $2 WHERE id = $1', [job.id, String(step).slice(0, 200)]);
  if (ok) {
    // Signed in: give the sequencer a minute to confirm.
    for (let i = 0; i < 20; i += 1) {
      const r = await check(job.id);
      if (r.status === 'connected') return r;
      if (r.status === 'error') { await failJob(job, r.error); return { status: 'failed', error: r.error }; }
      await new Promise((res) => setTimeout(res, 3000));
    }
    await toDesk(job, 'Signed in, but the sequencer didn\'t confirm. Finish it at the desk');
    return { status: 'desk' };
  }
  const msg = String(error || 'The sign-in failed').slice(0, 500);
  if (/may not be secure/.test(msg)) {
    // 3 refusals within 15 min pause this laptop for 3 h (the others carry on).
    const { rows: [{ refusals: n }] } = await query(`UPDATE connect_workers SET
        refusals = CASE WHEN refusal_since > now() - interval '15 minutes' THEN refusals + 1 ELSE 1 END,
        refusal_since = CASE WHEN refusal_since > now() - interval '15 minutes' THEN refusal_since ELSE now() END
      WHERE id = $1 RETURNING refusals`, [worker.id]);
    if (n >= 3) {
      await query('UPDATE connect_workers SET paused_until = $2, pause_reason = $3, refusals = 0, refusal_since = NULL WHERE id = $1',
        [worker.id, new Date(Date.now() + PAUSE_MS), 'Google refused sign-ins from this laptop ("This browser or app may not be secure")']);
    }
    // Back in the queue for another laptop later; after 3 tries, to the desk.
    if (job.attempts >= 3) { await toDesk(job, msg, diag); return { status: 'desk' }; }
    await query("UPDATE connect_jobs SET status = 'queued', worker_id = NULL, error = $2, finished_at = now(), handoff = NULL WHERE id = $1", [job.id, msg]);
    await connector.setJobConn(job, 'queued', 'Google refused this laptop; waiting for another try');
    return { status: 'queued' };
  }
  if (FOR_PERSON.test(msg)) { await toDesk(job, msg, diag); return { status: 'desk' }; }
  await failJob(job, msg, diag);
  return { status: 'failed' };
}

async function deskSkip(jobId, userId, note) {
  const { rows: [job] } = await query("SELECT * FROM connect_jobs WHERE id = $1 AND desk_by = $2 AND status = 'running'", [jobId, userId]);
  if (!job) return false;
  if (note === 'failed') await failJob(job, 'Marked failed at the connect desk');
  else await toDesk(job, job.error || 'Skipped at the connect desk');
  return true;
}

async function currentCode(jobId) {
  // The same key the server's sign-ins use: a sold copy's key first, then the stock one.
  const { rows: [w] } = await query(`SELECT COALESCE((SELECT m.totp_secret FROM mailboxes m WHERE lower(m.email) = lower(w.email) AND m.totp_secret IS NOT NULL
      ORDER BY m.totp_set_at DESC NULLS LAST LIMIT 1), w.totp_secret) AS totp_secret
    FROM connect_jobs j JOIN prewarmed w ON w.id = j.prewarmed_id WHERE j.id = $1`, [jobId]);
  if (!w || !w.totp_secret) return null;
  try { return totp.current(JSON.parse(onboarding.decrypt(w.totp_secret))); } catch { return null; }
}

async function summary() {
  const { rows: [s] } = await query(`SELECT
      count(*) FILTER (WHERE j.status = 'queued' AND NOT j.desk)::int AS queued,
      count(*) FILTER (WHERE j.status = 'queued' AND j.desk)::int AS desk,
      count(*) FILTER (WHERE j.status = 'running')::int AS running,
      count(*) FILTER (WHERE j.status = 'done' AND j.finished_at >= date_trunc('day', now()) AND j.worker_id IS NOT NULL)::int AS today_laptops,
      count(*) FILTER (WHERE j.status = 'done' AND j.finished_at >= date_trunc('day', now()) AND j.desk_by IS NOT NULL)::int AS today_desk,
      count(*) FILTER (WHERE j.status = 'failed' AND j.finished_at >= date_trunc('day', now()))::int AS today_failed
    FROM connect_jobs j JOIN prewarmed w ON w.id = j.prewarmed_id WHERE ${GOOGLE_PREWARMED}`);
  const { rows: deskList } = await query(`SELECT j.id, w.email, j.error, j.status, j.desk_by FROM connect_jobs j JOIN prewarmed w ON w.id = j.prewarmed_id
    WHERE ${GOOGLE_PREWARMED} AND ((j.status = 'queued' AND j.desk) OR (j.status = 'running' AND j.desk_by IS NOT NULL)) ORDER BY j.id LIMIT 200`);
  return { ...s, deskList };
}

module.exports = { hash, createWorker, workerByToken, listWorkers, claimForWorker, claimForDesk, deskView, check, workerResult, deskSkip, currentCode, summary, FOR_PERSON };

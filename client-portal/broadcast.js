// "Email clients": the owner writes one offer email and it goes to every
// direct client in the chosen groups, one at a time in the background (so a
// restart picks up where it left off). Each email has an unsubscribe link;
// opted-out clients are never included.
const crypto = require('crypto');
const { query } = require('./db');
const { sendMail } = require('./mailer');

const SEGMENTS = {
  live: 'Live clients',
  cancelled: 'Cancelled clients',
  never: 'Never ordered',
};
const PACE_MS = Number(process.env.BROADCAST_PACE_MS || 1500);

// Every direct client (not a reseller's) with the group they're in:
// live = at least one batch not cancelled; cancelled = batches, all cancelled.
const AUDIENCE_SQL = `
  SELECT u.id, u.email, COALESCE(u.name, '') AS name, COALESCE(u.company, '') AS company, u.marketing_opt_out,
         CASE WHEN bool_or(o.status <> 'cancelled') THEN 'live'
              WHEN count(o.id) > 0 THEN 'cancelled' ELSE 'never' END AS segment
    FROM users u LEFT JOIN orders o ON o.user_id = u.id
   WHERE u.role = 'client' AND u.reseller_id IS NULL AND u.email <> ''
   GROUP BY u.id`;

async function audience() {
  const { rows } = await query(AUDIENCE_SQL);
  return rows;
}

async function summary() {
  const rows = await audience();
  const counts = {};
  for (const k of Object.keys(SEGMENTS)) counts[k] = { total: 0, reachable: 0 };
  rows.forEach((r) => { counts[r.segment].total += 1; if (!r.marketing_opt_out) counts[r.segment].reachable += 1; });
  return { counts, optedOut: rows.filter((r) => r.marketing_opt_out).length };
}

const secret = () => process.env.SESSION_SECRET || '';
const unsubToken = (uid) => crypto.createHmac('sha256', secret()).update(`unsub:${uid}`).digest('hex').slice(0, 32);
const validToken = (uid, t) => {
  const want = Buffer.from(unsubToken(uid));
  const got = Buffer.from(String(t || ''));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
};
const appUrl = () => (process.env.APP_URL || 'https://client.mithmill.com').replace(/\/$/, '');
const unsubUrl = (uid) => `${appUrl()}/unsubscribe?u=${uid}&t=${unsubToken(uid)}`;

// {first_name}, {name}, {company} in the subject and body.
function personalize(s, r) {
  const name = String(r.name || '').trim();
  const first = name.split(/\s+/)[0] || 'there';
  return String(s)
    .replace(/\{\s*first_name\s*\}/gi, first)
    .replace(/\{\s*name\s*\}/gi, name || 'there')
    .replace(/\{\s*company\s*\}/gi, String(r.company || '').trim() || name || 'your team');
}

function message(b, r) {
  const subject = personalize(b.subject, r);
  const text = personalize(b.body, r);
  const cta = b.cta_label && b.cta_url ? { label: b.cta_label, url: b.cta_url } : undefined;
  const unsubscribe = r.user_id ? unsubUrl(r.user_id) : null;
  return {
    to: r.email, subject, heading: subject, text, cta, unsubscribe,
    reason: 'You are receiving this email because you are a MithMill client.',
  };
}

async function create({ subject, body, ctaLabel, ctaUrl, segments, userId }) {
  const segs = segments.filter((s) => SEGMENTS[s]);
  const people = (await audience()).filter((r) => segs.includes(r.segment) && !r.marketing_opt_out);
  if (!people.length) return null;
  const { rows: [b] } = await query(
    `INSERT INTO broadcasts (subject, body, cta_label, cta_url, segments, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [subject, body, ctaLabel || '', ctaUrl || '', segs, userId]);
  await query(`INSERT INTO broadcast_recipients (broadcast_id, user_id, email, name, company, segment)
               SELECT $1, x.id, x.email, x.name, x.company, x.segment
                 FROM jsonb_to_recordset($2::jsonb) AS x(id int, email text, name text, company text, segment text)
               ON CONFLICT DO NOTHING`, [b.id, JSON.stringify(people)]);
  kick();
  return { ...b, total: people.length };
}

let running = false;
async function work() {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const { rows: [r] } = await query(`
        SELECT r.*, b.subject AS b_subject, b.body AS b_body, b.cta_label, b.cta_url, u.marketing_opt_out
          FROM broadcast_recipients r JOIN broadcasts b ON b.id = r.broadcast_id
          LEFT JOIN users u ON u.id = r.user_id
         WHERE r.status = 'pending' AND b.status = 'sending'
         ORDER BY r.broadcast_id, r.email LIMIT 1`);
      if (!r) break;
      let status = 'skipped';
      if (!r.marketing_opt_out) {
        const ok = await sendMail(message({ subject: r.b_subject, body: r.b_body, cta_label: r.cta_label, cta_url: r.cta_url }, r));
        status = ok ? 'sent' : 'failed';
      }
      await query("UPDATE broadcast_recipients SET status = $3, sent_at = now() WHERE broadcast_id = $1 AND email = $2", [r.broadcast_id, r.email, status]);
      await finishDone();
      await new Promise((res) => setTimeout(res, PACE_MS));
    }
    await finishDone();
  } catch (err) {
    console.error('[broadcast]', err.message);
  } finally {
    running = false;
  }
}
async function finishDone() {
  await query(`UPDATE broadcasts b SET status = 'done', finished_at = now()
                WHERE status = 'sending' AND NOT EXISTS (SELECT 1 FROM broadcast_recipients r WHERE r.broadcast_id = b.id AND r.status = 'pending')`);
}
function kick() { setImmediate(() => work()); }

async function history() {
  const { rows } = await query(`
    SELECT b.id, b.subject, b.body, b.cta_label, b.cta_url, b.segments, b.status, b.created_at, b.finished_at,
           COALESCE(NULLIF(u.name, ''), u.email) AS sent_by,
           count(r.*)::int AS total,
           count(*) FILTER (WHERE r.status = 'sent')::int AS sent,
           count(*) FILTER (WHERE r.status = 'failed')::int AS failed,
           count(*) FILTER (WHERE r.status = 'pending')::int AS pending
      FROM broadcasts b LEFT JOIN users u ON u.id = b.created_by
      LEFT JOIN broadcast_recipients r ON r.broadcast_id = b.id
     GROUP BY b.id, u.name, u.email ORDER BY b.id DESC LIMIT 50`);
  return rows;
}

async function recipients(id) {
  const { rows } = await query(`SELECT email, name, company, segment, status, sent_at FROM broadcast_recipients
                                 WHERE broadcast_id = $1 ORDER BY status = 'failed' DESC, email`, [id]);
  return rows;
}

async function stop(id) {
  await query("UPDATE broadcasts SET status = 'stopped', finished_at = now() WHERE id = $1 AND status = 'sending'", [id]);
}
// Failed ones go back in the queue.
async function retry(id) {
  const { rowCount } = await query("UPDATE broadcast_recipients SET status = 'pending' WHERE broadcast_id = $1 AND status = 'failed'", [id]);
  if (rowCount) await query("UPDATE broadcasts SET status = 'sending', finished_at = NULL WHERE id = $1", [id]);
  kick();
  return rowCount;
}

async function unsubscribe(uid, token) {
  if (!validToken(uid, token)) return false;
  await query('UPDATE users SET marketing_opt_out = true WHERE id = $1', [uid]);
  return true;
}

module.exports = { SEGMENTS, summary, audience, create, history, recipients, stop, retry, kick, message, unsubscribe, validToken };

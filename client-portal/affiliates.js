// Affiliates: people the owner pays a % commission on the clients they bring.
//
// A client is linked to one affiliate (users.affiliate_id, from
// users.affiliate_since). When one of that client's invoices is paid, the
// affiliate earns their % of what was paid (after discount), held for a few
// days (in case of a refund) and then available until the owner records a
// payout. If the invoice is later voided, set back to unpaid or its amount
// changes, the commission follows: an open commission is changed in place, one
// already paid out gets a deduction line. The % is fixed when the commission
// is earned; later rate changes never touch past earnings.
const crypto = require('crypto');
const { query } = require('./db');
const { sendMail } = require('./mailer');
const onboarding = require('./onboarding');

const APP_URL = () => (process.env.APP_URL || 'https://client.mithmill.com').replace(/\/$/, '');
const TZ = process.env.BILLING_TZ || 'Asia/Dhaka';
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const money = (n) => `$${Number(n || 0).toFixed(2)}`;
const DURATIONS = ['lifetime', 'months', 'first'];

// Commission status, from the row: paid out, still on hold, or available.
const STATUS_SQL = `CASE WHEN c.payout_id IS NOT NULL THEN 'paid' WHEN c.available_at > now() THEN 'pending' ELSE 'available' END`;

async function holdDays() {
  const { rows: [r] } = await query("SELECT value FROM settings WHERE key = 'affiliate_hold_days'");
  const n = r ? Number(r.value) : 14;
  return Number.isInteger(n) && n >= 0 && n <= 120 ? n : 14;
}
async function setHoldDays(n) {
  await query(`INSERT INTO settings (key, value) VALUES ('affiliate_hold_days', $1)
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [String(n)]);
}

const newCode = () => crypto.randomBytes(5).toString('base64url').replace(/[-_]/g, '').toUpperCase().slice(0, 6).padEnd(6, 'X');
async function uniqueCode() {
  for (;;) {
    const code = newCode();
    const { rows } = await query('SELECT 1 FROM affiliates WHERE code = $1', [code]);
    if (!rows.length) return code;
  }
}
const referralLink = (code) => `${APP_URL()}/r/${code}`;

// Payout details (PayPal / Wise / bank) are stored encrypted.
const sealDetails = (text) => (text ? onboarding.encrypt(text) : null);
function openDetails(buf) {
  if (!buf) return '';
  try { return onboarding.decrypt(buf); } catch { return ''; }
}

// ---------------------------------------------------------------- earning

// The affiliate's % for one invoice: the client's own % if set, otherwise each
// line's mailbox type % (or the default %), weighted by the line totals.
async function rateFor(inv, aff) {
  if (inv.affiliate_rate !== null && inv.affiliate_rate !== undefined) return Number(inv.affiliate_rate);
  const def = Number(aff.default_rate);
  const types = aff.type_rates || {};
  const { rows: items } = await query('SELECT inbox_type, quantity, unit_price FROM invoice_items WHERE invoice_id = $1', [inv.id]);
  let total = 0;
  let weighted = 0;
  for (const it of items) {
    const line = Number(it.quantity) * Number(it.unit_price);
    const r = types[it.inbox_type] !== undefined && types[it.inbox_type] !== null && types[it.inbox_type] !== '' ? Number(types[it.inbox_type]) : def;
    total += line;
    weighted += line * r;
  }
  return total > 0 ? Math.round((weighted / total) * 1000) / 1000 : def;
}

// Whether a newly paid invoice earns the client's affiliate a commission.
async function eligible(inv, aff) {
  if (!aff || !aff.active || inv.reseller_id) return false;
  if (!inv.affiliate_since || new Date(inv.paid_at) < new Date(inv.affiliate_since)) return false;
  if (aff.duration === 'months') {
    const end = new Date(inv.affiliate_since);
    end.setUTCMonth(end.getUTCMonth() + Number(aff.duration_months || 0));
    if (new Date(inv.paid_at) >= end) return false;
  }
  if (aff.duration === 'first') {
    const { rows } = await query(
      `SELECT 1 FROM affiliate_commissions WHERE affiliate_id = $1 AND client_id = $2 AND kind = 'earned' AND invoice_id IS DISTINCT FROM $3 LIMIT 1`,
      [aff.user_id, inv.user_id, inv.id]);
    if (rows.length) return false;
    // Only the client's first paid invoice since they were linked.
    const { rows: [first] } = await query(
      `SELECT id FROM invoices WHERE user_id = $1 AND status = 'paid' AND paid_at >= $2 ORDER BY paid_at, id LIMIT 1`,
      [inv.user_id, inv.affiliate_since]);
    if (!first || first.id !== inv.id) return false;
  }
  return true;
}

// One invoice at a time (the server is a single process).
let chain = Promise.resolve();
const serial = (fn) => {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
};

// Brings an invoice's commission in line with the invoice. Safe to call any
// number of times; returns the change made (or null).
function syncInvoice(invoiceId) {
  return serial(async () => {
    const { rows: [inv] } = await query(
      `SELECT i.id, i.user_id, i.status, i.amount, i.paid_at, u.affiliate_id, u.affiliate_since, u.affiliate_rate, u.reseller_id,
              COALESCE(NULLIF(u.company, ''), NULLIF(u.name, ''), u.email) AS client_name
         FROM invoices i JOIN users u ON u.id = i.user_id WHERE i.id = $1`, [invoiceId]);
    if (!inv) return null;
    const { rows } = await query('SELECT * FROM affiliate_commissions WHERE invoice_id = $1 ORDER BY id', [invoiceId]);
    // Once earned, a commission stays with that affiliate even if the client is relinked.
    const affId = rows.length ? rows[0].affiliate_id : inv.affiliate_id;
    if (!affId) return null;
    const { rows: [aff] } = await query(
      'SELECT a.*, u.email, u.name FROM affiliates a JOIN users u ON u.id = a.user_id WHERE a.user_id = $1', [affId]);
    if (!aff) return null;
    const sum = round2(rows.reduce((t, r) => t + Number(r.amount), 0));
    const paid = inv.status === 'paid' && inv.paid_at && Number(inv.amount) > 0;
    let rate = rows.length ? Number(rows[0].rate) : null;
    let desired = 0;
    if (paid && rows.length) desired = round2((Number(inv.amount) * rate) / 100);
    else if (paid && await eligible(inv, aff)) {
      rate = await rateFor(inv, aff);
      desired = round2((Number(inv.amount) * rate) / 100);
    }
    const delta = round2(desired - sum);
    if (Math.abs(delta) < 0.005) return null;

    const open = rows.filter((r) => !r.payout_id);
    if (open.length) {
      const last = open[open.length - 1];
      const next = round2(Number(last.amount) + delta);
      if (Math.abs(next) < 0.005) await query('DELETE FROM affiliate_commissions WHERE id = $1', [last.id]);
      else await query('UPDATE affiliate_commissions SET amount = $1, base = $2 WHERE id = $3', [next, paid ? inv.amount : last.base, last.id]);
      return { invoiceId, affiliateId: affId, delta };
    }
    if (!rows.length) {
      const hold = await holdDays();
      const { rows: [c] } = await query(
        `INSERT INTO affiliate_commissions (affiliate_id, client_id, invoice_id, kind, base, rate, amount, note, earned_at, available_at)
         VALUES ($1, $2, $3, 'earned', $4, $5, $6, $7, $8, $8::timestamptz + make_interval(days => $9)) RETURNING *`,
        [affId, inv.user_id, inv.id, inv.amount, rate, desired, `Invoice #${inv.id} paid`, inv.paid_at, hold]);
      if (aff.notify_commission) await emailCommission(aff, c, inv.client_name, hold);
      return { invoiceId, affiliateId: affId, delta };
    }
    // Everything on this invoice was already paid out: a deduction (or top-up) line.
    await query(
      `INSERT INTO affiliate_commissions (affiliate_id, client_id, invoice_id, kind, base, rate, amount, note, earned_at, available_at)
       VALUES ($1, $2, $3, 'adjustment', $4, $5, $6, $7, now(), now())`,
      [affId, inv.user_id, inv.id, inv.amount, rate, delta,
        delta < 0 ? `Invoice #${inv.id} ${inv.status === 'void' ? 'voided' : inv.status === 'unpaid' ? 'set back to unpaid' : 'changed'}` : `Invoice #${inv.id} changed`]);
    return { invoiceId, affiliateId: affId, delta };
  });
}

// Every invoice whose commission may be out of line: paid invoices of linked
// clients with none yet, and invoices with commission whose status or amount
// moved. Runs hourly and after linking a client, so nothing is missed.
async function syncAll(clientId) {
  const { rows } = await query(
    `SELECT i.id FROM invoices i JOIN users u ON u.id = i.user_id
      WHERE ($1::int IS NULL OR i.user_id = $1)
        AND ((u.affiliate_id IS NOT NULL AND i.status = 'paid' AND i.paid_at >= u.affiliate_since
              AND NOT EXISTS (SELECT 1 FROM affiliate_commissions c WHERE c.invoice_id = i.id))
          OR i.id IN (SELECT c.invoice_id FROM affiliate_commissions c JOIN invoices x ON x.id = c.invoice_id
                       GROUP BY c.invoice_id, x.status, x.amount
                      HAVING (x.status <> 'paid' AND abs(SUM(c.amount)) >= 0.005)
                          OR (x.status = 'paid' AND abs(SUM(c.amount) - round(x.amount * min(c.rate) / 100, 2)) >= 0.005)))
      ORDER BY i.paid_at NULLS LAST, i.id`, [clientId || null]);
  const out = [];
  for (const { id } of rows) {
    const r = await syncInvoice(id);
    if (r) out.push(r);
  }
  return out;
}

// ---------------------------------------------------------------- totals

async function totals(affiliateIds) {
  const { rows } = await query(
    `SELECT c.affiliate_id,
            COALESCE(SUM(c.amount) FILTER (WHERE c.payout_id IS NULL AND c.available_at > now()), 0) AS pending,
            COALESCE(SUM(c.amount) FILTER (WHERE c.payout_id IS NULL AND c.available_at <= now()), 0) AS available,
            COALESCE(SUM(c.amount) FILTER (WHERE c.payout_id IS NOT NULL), 0) AS paid,
            COALESCE(SUM(c.amount), 0) AS earned,
            COALESCE(SUM(c.amount) FILTER (WHERE (c.earned_at AT TIME ZONE '${TZ}')::date >= date_trunc('month', now() AT TIME ZONE '${TZ}')::date), 0) AS month
       FROM affiliate_commissions c WHERE c.affiliate_id = ANY($1::int[]) GROUP BY c.affiliate_id`, [affiliateIds]);
  const by = {};
  for (const id of affiliateIds) by[id] = { pending: 0, available: 0, paid: 0, earned: 0, month: 0 };
  for (const r of rows) {
    by[r.affiliate_id] = {
      pending: round2(r.pending), available: round2(r.available), paid: round2(r.paid), earned: round2(r.earned), month: round2(r.month),
    };
  }
  return by;
}

// The affiliate's clients: company, live / cancelled, active mailboxes and what each earned them.
async function clients(affiliateId) {
  const { rows } = await query(
    `SELECT u.id, u.email, u.name, u.company, u.affiliate_since, u.affiliate_rate, u.password_set,
            (SELECT COALESCE(SUM(o.quantity) FILTER (WHERE o.status = 'active' AND o.inbox_type <> 'other'), 0) FROM orders o WHERE o.user_id = u.id)::int AS mailboxes,
            (SELECT count(*) FROM orders o WHERE o.user_id = u.id)::int AS orders,
            (SELECT count(*) FROM orders o WHERE o.user_id = u.id AND o.status <> 'cancelled')::int AS live_orders,
            (SELECT COALESCE(SUM(c.amount), 0) FROM affiliate_commissions c WHERE c.client_id = u.id AND c.affiliate_id = $1) AS earned
       FROM users u WHERE u.affiliate_id = $1 AND u.role = 'client' ORDER BY u.affiliate_since DESC NULLS LAST, u.id DESC`, [affiliateId]);
  return rows.map((r) => ({
    ...r,
    earned: round2(r.earned),
    status: r.live_orders ? 'live' : r.orders ? 'cancelled' : 'new',
  }));
}

async function ledger(affiliateId, limit = 1000) {
  const { rows } = await query(
    `SELECT c.id, c.client_id, c.invoice_id, c.kind, c.base, c.rate, c.amount, c.note, c.earned_at, c.available_at, c.payout_id, c.created_at,
            ${STATUS_SQL} AS status, CASE WHEN c.kind = 'manual' THEN '' ELSE COALESCE(NULLIF(u.company, ''), NULLIF(u.name, ''), u.email, 'Removed client') END AS client
       FROM affiliate_commissions c LEFT JOIN users u ON u.id = c.client_id
      WHERE c.affiliate_id = $1 ORDER BY c.earned_at DESC, c.id DESC LIMIT ${Number(limit)}`, [affiliateId]);
  return rows.map((r) => ({ ...r, base: round2(r.base), rate: Number(r.rate), amount: round2(r.amount) }));
}

async function payouts(affiliateId) {
  const { rows } = await query(
    `SELECT p.*, (SELECT count(*) FROM affiliate_commissions c WHERE c.payout_id = p.id)::int AS lines
       FROM affiliate_payouts p WHERE p.affiliate_id = $1 ORDER BY p.paid_on DESC, p.id DESC`, [affiliateId]);
  return rows.map((r) => ({ ...r, amount: round2(r.amount) }));
}

// ---------------------------------------------------------------- payouts

// Pays out everything available now: those lines are marked paid.
async function recordPayout(affiliateId, { method, reference, note, paidOn, createdBy }) {
  return serial(async () => {
    const { rows: [t] } = await query(
      `SELECT COALESCE(SUM(amount), 0) AS amount, count(*)::int AS n FROM affiliate_commissions
        WHERE affiliate_id = $1 AND payout_id IS NULL AND available_at <= now()`, [affiliateId]);
    const amount = round2(t.amount);
    if (!t.n || amount <= 0) return null;
    const { rows: [p] } = await query(
      `INSERT INTO affiliate_payouts (affiliate_id, amount, method, reference, note, paid_on, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`, [affiliateId, amount, method, reference, note, paidOn, createdBy]);
    await query('UPDATE affiliate_commissions SET payout_id = $1 WHERE affiliate_id = $2 AND payout_id IS NULL AND available_at <= now()', [p.id, affiliateId]);
    return { ...p, amount: round2(p.amount), lines: t.n };
  });
}

// ---------------------------------------------------------------- emails

async function emailCommission(aff, c, clientName, hold) {
  const amount = money(c.amount);
  await sendMail({
    to: aff.email,
    subject: `You earned ${amount} in commission`,
    text: `Hi ${aff.name || 'there'},\n\n${clientName} paid an invoice of ${money(c.base)}, so you earned ${amount} (${Number(c.rate)}%).\n\n` +
      `${hold ? `It becomes available for payout after ${hold} days.` : 'It is available for payout now.'}\n\nSee your earnings: ${APP_URL()}/#/affiliate/earnings\n\nMithmill`,
    heading: `You earned ${amount}`,
    cta: { label: 'See your earnings', url: `${APP_URL()}/#/affiliate/earnings` },
    reason: 'You receive this because you are a MithMill affiliate. You can ask MithMill to turn these emails off.',
  });
}

async function emailPayout(aff, p) {
  return sendMail({
    to: aff.email,
    subject: `Payout sent: ${money(p.amount)}`,
    text: `Hi ${aff.name || 'there'},\n\nWe've sent you a commission payout of ${money(p.amount)}` +
      `${p.method ? ` by ${p.method}` : ''}${p.reference ? ` (reference ${p.reference})` : ''}.\n${p.note ? `\n${p.note}\n` : ''}` +
      `\nSee your payouts: ${APP_URL()}/#/affiliate/payouts\n\nThank you for working with us,\nMithmill`,
    heading: `Payout sent: ${money(p.amount)}`,
    cta: { label: 'See your payouts', url: `${APP_URL()}/#/affiliate/payouts` },
    reason: 'You receive this because you are a MithMill affiliate.',
  });
}

// On the 1st of each month: last month's statement to each affiliate with anything to report.
async function monthlyStatements() {
  const { rows: [m] } = await query(
    `SELECT to_char(date_trunc('month', now() AT TIME ZONE '${TZ}') - interval '1 month', 'YYYY-MM') AS ym,
            to_char(date_trunc('month', now() AT TIME ZONE '${TZ}') - interval '1 month', 'FMMonth YYYY') AS label,
            extract(day FROM now() AT TIME ZONE '${TZ}')::int AS day`);
  if (m.day !== 1) return 0;
  const { rowCount } = await query(
    `INSERT INTO settings (key, value) VALUES ($1, now()::text) ON CONFLICT (key) DO NOTHING`, [`affiliate_statement_${m.ym}`]);
  if (!rowCount) return 0;
  const { rows: affs } = await query(
    "SELECT a.user_id, u.email, u.name FROM affiliates a JOIN users u ON u.id = a.user_id WHERE u.password_set AND NOT u.access_blocked");
  if (!affs.length) return 0;
  const tot = await totals(affs.map((a) => a.user_id));
  let sent = 0;
  for (const a of affs) {
    const { rows: [s] } = await query(
      `SELECT COALESCE(SUM(amount), 0) AS earned, count(*) FILTER (WHERE kind = 'earned')::int AS n
         FROM affiliate_commissions WHERE affiliate_id = $1 AND to_char(earned_at AT TIME ZONE '${TZ}', 'YYYY-MM') = $2`, [a.user_id, m.ym]);
    const { rows: [p] } = await query(
      `SELECT COALESCE(SUM(amount), 0) AS paid FROM affiliate_payouts WHERE affiliate_id = $1 AND to_char(paid_on, 'YYYY-MM') = $2`, [a.user_id, m.ym]);
    const t = tot[a.user_id];
    if (!Number(s.earned) && !Number(p.paid) && !t.pending && !t.available) continue;
    const lines = [
      `Earned in ${m.label}: ${money(s.earned)} (${s.n} paid invoice${s.n === 1 ? '' : 's'})`,
      `Paid out to you in ${m.label}: ${money(p.paid)}`,
      `On hold now: ${money(t.pending)}`,
      `Available for payout now: ${money(t.available)}`,
      `Paid out in total: ${money(t.paid)}`,
    ];
    await sendMail({
      to: a.email,
      subject: `Your MithMill affiliate statement for ${m.label}`,
      text: `Hi ${a.name || 'there'},\n\nHere is your affiliate statement for ${m.label}.\n\n${lines.join('\n')}\n\nSee the details: ${APP_URL()}/#/affiliate/earnings\n\nMithmill`,
      heading: `Your statement for ${m.label}`,
      cta: { label: 'See your earnings', url: `${APP_URL()}/#/affiliate/earnings` },
      reason: 'You receive this monthly statement because you are a MithMill affiliate.',
    });
    sent += 1;
  }
  return sent;
}

async function tick() {
  try {
    const changed = await syncAll();
    if (changed.length) console.log(`[affiliates] ${changed.length} commission change(s) synced`);
    const n = await monthlyStatements();
    if (n) console.log(`[affiliates] ${n} monthly statement(s) sent`);
  } catch (err) {
    console.error('[affiliates]', err.message);
  }
}

module.exports = {
  DURATIONS, STATUS_SQL, holdDays, setHoldDays, uniqueCode, referralLink, sealDetails, openDetails,
  syncInvoice, syncAll, totals, clients, ledger, payouts, recordPayout, emailPayout, tick, round2, money,
};

// A stray rejected promise (e.g. a browser closed under a pending step) is logged, never fatal:
// a crash would cut off every Workspace setup that's running.
process.on('unhandledRejection', (err) => console.warn('[server] unhandled rejection:', String((err && err.message) || err).split('\n')[0]));

const crypto = require('crypto');
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const { pool, query, migrate } = require('./db');
const { sendMail, enabled: mailEnabled, toHtml: mailHtml } = require('./mailer');
const billing = require('./billing');
const onboarding = require('./onboarding');
const mailboxes = require('./mailboxes');
const totp = require('./totp');
const dnscheck = require('./dnscheck');
const cloudflare = require('./cloudflare');
const registrars = require('./registrars');
const sequencers = require('./sequencers');
const connector = require('./connector');
const handoff = require('./handoff');
const gworkspace = require('./gworkspace');
const apppw = require('./apppw');
const signin = require('./signin');
const plusvibe = require('./plusvibe');
const audit = require('./audit');
const emailTemplate = require('./emailTemplate');
const brands = require('./brands');
const policy = require('./reseller-policy');
const agreementPdf = require('./agreementPdf');
const geo = require('./geo');
const brandlogos = require('./brandlogos');
const units = require('./units');
const prewarmed = require('./prewarmed');
const broadcast = require('./broadcast');
const affiliates = require('./affiliates');
const postmaster = require('./postmaster');

const PORT = process.env.PORT || 3000;
const SESSION_SECRET = process.env.SESSION_SECRET;
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const APP_URL = (process.env.APP_URL || '').replace(/\/$/, '');
const CRON_SECRET = process.env.CRON_SECRET;
const IS_PROD = process.env.NODE_ENV === 'production';
const INVITE_DAYS = 7;

if (!SESSION_SECRET) {
  console.error('SESSION_SECRET is not set');
  process.exit(1);
}

const app = express();
app.set('trust proxy', 1);
// req.ip = the visitor's real address, also behind Cloudflare (see geo.clientIp).
app.use((req, res, next) => {
  Object.defineProperty(req, 'ip', { value: geo.clientIp(req), configurable: true });
  next();
});
// Large enough for an onboarding CSV of a few thousand mailboxes.
app.use(express.json({ limit: '5mb' }));
app.use(cookieParser());

// ---------------------------------------------------------------- helpers

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const str = (v, max = 5000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const baseUrl = (req) => APP_URL || `${req.protocol}://${req.get('host')}`;

// imp: the owner's id while they "Watch" someone (signed into that person's
// account for up to WATCH_HOURS, with a way back to their own).
const WATCH_HOURS = 2;
function setSession(res, user, imp) {
  const hours = imp ? WATCH_HOURS : 14 * 24;
  const token = jwt.sign(imp ? { uid: user.id, imp } : { uid: user.id }, SESSION_SECRET, { expiresIn: `${hours}h` });
  res.cookie('session', token, {
    httpOnly: true, sameSite: 'lax', secure: IS_PROD, maxAge: hours * 3600000,
  });
}
const sessionToken = (req) => {
  try { return jwt.verify(req.cookies.session || '', SESSION_SECRET); } catch { return null; }
};

const auth = asyncRoute(async (req, res, next) => {
  if (req.user) return next();
  const token = sessionToken(req);
  if (!token) throw new HttpError(401, 'Please log in');
  const { rows: [user] } = await query(
    'SELECT id, email, name, company, role, separated, block_vpn, access_blocked, domains_access, perms, watch_ids FROM users WHERE id = $1', [token.uid],
  );
  if (!user) throw new HttpError(401, 'Please log in');
  if (token.imp) {
    // The owner watching: their access and VPN rules don't apply, the owner's must still hold.
    const { rows: [owner] } = await query("SELECT id, email, name, role, perms, watch_ids, access_blocked FROM users WHERE id = $1 AND role IN ('admin', 'staff')", [token.imp]);
    if (!owner) throw new HttpError(401, 'Please log in');
    // A team member watching: only while they still have the permission for this person, and view only.
    const ownerCanEdit = owner.role === 'admin' || (owner.perms || []).includes('watch_edit');
    if (owner.role === 'staff') {
      if (owner.access_blocked || !(owner.perms || []).includes('watch') || !(owner.watch_ids || []).includes(user.id)) throw new HttpError(401, 'Please log in');
      if (!ownerCanEdit && req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(403, 'View only: you can look around but not change anything here');
    }
    user.watchedBy = { id: owner.id, email: owner.email, name: owner.name, role: owner.role, canEdit: ownerCanEdit };
  } else {
    assertNotBlocked(user);
    if (user.role === 'reseller') await assertResellerActive(user.id);
    if (user.block_vpn) await assertNoVpn(req);
  }
  delete user.access_blocked;
  delete user.block_vpn;
  req.user = user;
  next();
});
// Things only the person themselves may do, not the owner while watching.
const notWatching = (req, res, next) => (req.user.watchedBy
  ? next(new HttpError(403, 'Not available while watching someone. Go back to your account first.')) : next());

// "Block VPN" (set by the owner per person on the Locations page or when
// inviting): over a VPN or proxy they can't accept an invite, log in or use the
// portal, so their real location is recorded. Returns the check's answer.
const VPN_MESSAGE = 'VPN detected. Please turn off your VPN or proxy to connect, then try again.';
async function assertNoVpn(req, userId) {
  const check = await geo.vpnCheck(req.ip);
  if (check && check.vpn) {
    if (userId) geo.record(userId, req.ip, 'vpn_blocked', req.get('user-agent'), true);
    throw new HttpError(403, VPN_MESSAGE, 'vpn');
  }
  return check ? false : null;
}

// "Portal access" off (owner, per person): they can't log in, accept an invite
// or use the portal until it's turned back on. Emails still go out. For a
// reseller this is resellers.active; for everyone else users.access_blocked.
const BLOCKED_MESSAGE = 'Your portal access is paused. Please contact MithMill.';
function assertNotBlocked(user) {
  if (user && user.access_blocked) throw new HttpError(403, BLOCKED_MESSAGE, 'blocked');
}

// The owner can turn a reseller's access off; they can't log in or use the portal then.
async function assertResellerActive(id) {
  const { rows: [r] } = await query('SELECT active FROM resellers WHERE user_id = $1', [id]);
  if (!r || !r.active) throw new HttpError(403, BLOCKED_MESSAGE, 'blocked');
}

// Team members ("staff") use the admin panel; the owner ("admin") also
// manages the team and settings.
const adminOnly = (req, res, next) => {
  if (req.user.role !== 'admin' && req.user.role !== 'staff') return next(new HttpError(403, 'Admins only'));
  next();
};
const ownerOnly = (req, res, next) => {
  if (req.user.role !== 'admin') return next(new HttpError(403, 'Only the account owner can do this'));
  next();
};
// Extra permissions the owner can grant a team member, one by one (Team page).
const PERMS = {
  reseller_invoices: 'Resellers\' clients, batches and invoices (invoices due)',
  resellers: 'Resellers page (resellers, their invoices due, payouts)',
  analytics: 'Analytics',
  broadcasts: 'Email clients (broadcasts)',
  postmaster: 'Gmail Postmaster',
  affiliates: 'Affiliates and referrals',
  leads: 'Website leads (Christmas deal, affiliate applications)',
  locations: 'Locations and VPN blocks',
  settings: 'Settings (pricing, Cloudflare, Google Workspace)',
  watch: 'Watch: open the portals you pick, view only',
  watch_edit: 'Edit the portals they watch (not just view)',
};
const can = (req, key) => req.user.role === 'admin' || (req.user.role === 'staff' && Array.isArray(req.user.perms) && req.user.perms.includes(key));
const ownerOr = (key) => (req, res, next) => (can(req, key) ? next() : next(new HttpError(403, 'Only the account owner can do this')));

// Only JSON bodies are accepted for writes. Combined with SameSite=Lax cookies
// this blocks cross-site form posts.
app.use('/api', (req, res, next) => {
  const hasBody = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0;
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && hasBody && !req.is('application/json')) {
    return next(new HttpError(415, 'JSON required'));
  }
  next();
});

// Basic brute-force protection for login: 10 attempts per email+IP per 15 min.
const loginAttempts = new Map();
function checkLoginRate(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || now - entry.start > 15 * 60000) {
    loginAttempts.set(key, { start: now, count: 1 });
    return;
  }
  entry.count += 1;
  if (entry.count > 10) throw new HttpError(429, 'Too many attempts. Try again in 15 minutes.');
}

// ---------------------------------------------------------------- auth

app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const email = str(req.body.email, 200).toLowerCase();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  checkLoginRate(`${email}|${req.ip}`);
  const { rows: [user] } = await query('SELECT * FROM users WHERE email = $1', [email]);
  if (!user || !user.password_set || !(await bcrypt.compare(password, user.password_hash))) {
    throw new HttpError(401, 'Wrong email or password');
  }
  loginAttempts.delete(`${email}|${req.ip}`);
  assertNotBlocked(user);
  if (user.role === 'reseller') await assertResellerActive(user.id);
  const vpn = user.block_vpn ? await assertNoVpn(req, user.id) : null;
  setSession(res, user);
  geo.record(user.id, req.ip, 'login', req.get('user-agent'), vpn);
  res.json({ ok: true, role: user.role });
}));

// "Forgot password?": emails a reset link (valid for 1 hour) to anyone with a
// working login. The answer is the same whether or not the email has an
// account, so it can't be used to find out who's a client.
const RESET_MINUTES = 60;
const lastReset = new Map();
app.post('/api/auth/forgot', asyncRoute(async (req, res) => {
  const email = str(req.body.email, 200).toLowerCase();
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email');
  checkLoginRate(`forgot|${req.ip}`);
  const done = () => res.json({ ok: true });
  // At most one reset email per address every 2 minutes.
  if (Date.now() - (lastReset.get(email) || 0) < 2 * 60000) return done();
  const { rows: [user] } = await query('SELECT id, email, name, role, password_set, access_blocked FROM users WHERE email = $1', [email]);
  // Not-yet-joined clients (and resellers' clients, who don't log in) need an invite, not a reset.
  if (!user || !user.password_set || user.access_blocked) return done();
  if (user.role === 'reseller') {
    const { rows: [r] } = await query('SELECT active FROM resellers WHERE user_id = $1', [user.id]);
    if (!r || !r.active) return done();
  }
  lastReset.set(email, Date.now());
  const token = crypto.randomBytes(24).toString('base64url');
  await query('DELETE FROM invites WHERE email = $1 AND accepted_at IS NULL', [email]);
  await query(
    `INSERT INTO invites (email, name, company, token, expires_at, role)
     VALUES ($1, $2, '', $3, now() + interval '${RESET_MINUTES} minutes', $4)`,
    [email, user.name || '', token, user.role]);
  const { rows: [rc] } = await query('SELECT reseller_id FROM users WHERE id = $1', [user.id]);
  const rb = rc && rc.reseller_id ? await brands.forClient(user.id) : null;
  if (rb) {
    const blink = rb.customDomain ? `https://${rb.customDomain}/#/invite/${token}` : `${baseUrl(req)}/?b=${rb.resellerId}#/invite/${token}`;
    await sendMail({
      to: email,
      subject: `Reset your ${rb.name} portal password`,
      text: `Hi ${user.name || 'there'},\n\nWe received a request to reset the password for your ${rb.name} portal account.\n\n` +
        `Set a new password here (the link works for ${RESET_MINUTES} minutes):\n\n${blink}\n\n` +
        `If you didn't ask for this, you can ignore this email. Your password stays the same.\n\n${rb.name}`,
      heading: 'Reset your password',
      cta: { label: 'Set a new password', url: blink },
      brand: rb,
      reason: `You receive this because someone asked to reset the password for this email on the ${rb.name} portal.`,
    });
    return done();
  }
  const link = `${baseUrl(req)}/#/invite/${token}`;
  await sendMail({
    to: email,
    subject: 'Reset your MithMill portal password',
    text: `Hi ${user.name || 'there'},\n\nWe received a request to reset the password for your MithMill portal account.\n\n` +
      `Set a new password here (the link works for ${RESET_MINUTES} minutes):\n\n${link}\n\n` +
      'If you didn\'t ask for this, you can ignore this email. Your password stays the same.\n\nMithmill',
    heading: 'Reset your password',
    cta: { label: 'Set a new password', url: link },
    reason: 'You receive this because someone asked to reset the password for this email on the MithMill portal.',
  });
  done();
}));

app.post('/api/auth/logout', (req, res) => {
  // Logging out while watching goes back to the owner's own account.
  const token = sessionToken(req);
  if (token && token.imp) {
    setSession(res, { id: token.imp });
    return res.json({ ok: true, role: 'back' });
  }
  res.clearCookie('session');
  res.json({ ok: true });
});

app.get('/api/me', auth, asyncRoute(async (req, res) => {
  const { watchedBy, ...me } = req.user;
  // A reseller's client: their portal shows the reseller's brand (when white-label) and has no New order page.
  if (me.role === 'client') {
    const { rows: [u] } = await query('SELECT reseller_id FROM users WHERE id = $1', [me.id]);
    if (u && u.reseller_id) {
      me.resellerClient = true;
      const b = await brands.forClient(me.id);
      if (b) me.brand = { id: b.resellerId, name: b.name, logo: b.logoPath, supportEmail: b.supportEmail };
    }
  }
  res.json(watchedBy ? { ...me, watching: { name: watchedBy.name, email: watchedBy.email, viewOnly: watchedBy.role === 'staff' && !watchedBy.canEdit } } : me);
}));

// The brand of the domain the portal is opened on (a reseller's own domain).
app.get('/api/brand-host', asyncRoute(async (req, res) => {
  const b = await brands.forHost(req.hostname);
  res.json({ brand: b ? { id: b.resellerId, name: b.name, logo: b.logoPath, host: b.customDomain } : null });
}));

// A white-label reseller's name and logo, for their clients' login page (?b=<id>).
app.get('/api/brand/:id', asyncRoute(async (req, res) => {
  const { rows: [r] } = await query('SELECT user_id FROM resellers WHERE user_id = $1 AND (white_label OR use_mixxbee) AND active', [Number(req.params.id) || 0]);
  if (!r) return res.json({ brand: null });
  const b = await brands.forReseller(r.user_id);
  res.json({ brand: { id: b.resellerId, name: b.name, logo: b.logoPath } });
}));

// "Watch": the owner opens a client's, reseller's or team member's dashboard as them.
app.post('/api/admin/watch/:id', auth, asyncRoute(async (req, res) => {
  if (req.user.watchedBy) throw new HttpError(400, 'Go back to your account first');
  // Team members: only the people the owner picked for them (Team -> Permissions -> Watch).
  if (req.user.role !== 'admin' && !(req.user.role === 'staff' && can(req, 'watch') && (req.user.watch_ids || []).includes(Number(req.params.id)))) {
    throw new HttpError(403, 'You can\'t open this portal');
  }
  const { rows: [u] } = await query(
    "SELECT id, email, name, company, role, reseller_id FROM users WHERE id = $1 AND role IN ('client', 'reseller', 'staff', 'affiliate')", [Number(req.params.id) || 0]);
  if (!u) throw new HttpError(404, 'Person not found');
  if (u.role === 'client' && u.reseller_id) throw new HttpError(400, 'Resellers\' clients don\'t have a dashboard. Watch the reseller instead.');
  setSession(res, u, req.user.id);
  await audit.record(req.user, 'watched', `${u.role === 'staff' ? 'team member' : u.role} ${(u.role === 'staff' ? u.name : u.company || u.name) || u.email} <${u.email}>`, []);
  res.json({ ok: true, role: u.role });
}));
app.post('/api/auth/stop-watching', asyncRoute(async (req, res) => {
  const token = sessionToken(req);
  if (!token || !token.imp) return res.json({ ok: true });
  const { rows: [owner] } = await query("SELECT id, role FROM users WHERE id = $1 AND role IN ('admin', 'staff')", [token.imp]);
  if (owner) setSession(res, owner); else res.clearCookie('session');
  res.json({ ok: true, role: owner ? owner.role : null });
}));

// Re-checks the signed-in user's portal password (before sensitive actions).
app.post('/api/auth/verify-password', auth, notWatching, asyncRoute(async (req, res) => {
  const pw = typeof req.body.password === 'string' ? req.body.password : '';
  checkLoginRate(`verify|${req.user.id}`);
  const { rows: [user] } = await query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!user || !pw || !(await bcrypt.compare(pw, user.password_hash))) throw new HttpError(400, 'That\'s not your Mithmill portal password');
  res.json({ ok: true });
}));
app.post('/api/auth/password', auth, notWatching, asyncRoute(async (req, res) => {
  const current = typeof req.body.current === 'string' ? req.body.current : '';
  const next = typeof req.body.password === 'string' ? req.body.password : '';
  checkLoginRate(`pw|${req.user.id}`);
  if (next.length < 8) throw new HttpError(400, 'New password must be at least 8 characters');
  const { rows: [user] } = await query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!(await bcrypt.compare(current, user.password_hash))) throw new HttpError(400, 'Current password is wrong');
  await query('UPDATE users SET password_hash = $1 WHERE id = $2', [await bcrypt.hash(next, 10), req.user.id]);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- invites

async function findInvite(token) {
  const { rows: [invite] } = await query(
    'SELECT * FROM invites WHERE token = $1 AND accepted_at IS NULL AND expires_at > now()',
    [str(token, 100)],
  );
  if (!invite) throw new HttpError(404, 'This link is invalid or has expired. Use "Forgot password?" on the login page to get a new one, or ask Mithmill.');
  return invite;
}

app.get('/api/invites/:token', asyncRoute(async (req, res) => {
  const invite = await findInvite(req.params.token);
  const { rows: [existing] } = await query('SELECT id, password_set, reseller_id FROM users WHERE email = $1', [invite.email]);
  const b = existing && existing.reseller_id ? await brands.forClient(existing.id) : null;
  res.json({ email: invite.email, name: invite.name, company: invite.company, reset: Boolean(existing && existing.password_set),
    brand: b ? { id: b.resellerId, name: b.name, logo: b.logoPath } : null });
}));

app.post('/api/invites/:token/accept', asyncRoute(async (req, res) => {
  const invite = await findInvite(req.params.token);
  const { rows: [before] } = await query('SELECT id, role, password_set, block_vpn, access_blocked FROM users WHERE email = $1', [invite.email]);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
  assertNotBlocked(before);
  if (before && before.role === 'reseller') await assertResellerActive(before.id);
  const blockVpn = invite.block_vpn || Boolean(before && before.block_vpn);
  const vpn = blockVpn ? await assertNoVpn(req, before && before.id) : null;
  const name = str(req.body.name, 200) || invite.name;
  const hash = await bcrypt.hash(password, 10);

  const { rows: [user] } = await query(
    `INSERT INTO users (email, name, company, password_hash, role, sold_by, added_by, separated, block_vpn) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, password_set = true,
       block_vpn = users.block_vpn OR EXCLUDED.block_vpn,
       name = CASE WHEN EXCLUDED.name <> '' THEN EXCLUDED.name ELSE users.name END,
       sold_by = CASE WHEN users.sold_by = '' THEN EXCLUDED.sold_by ELSE users.sold_by END,
       added_by = COALESCE(users.added_by, EXCLUDED.added_by)
     RETURNING *`,
    [invite.email, name, invite.company, hash, ['staff', 'reseller', 'affiliate'].includes(invite.role) ? invite.role : 'client', invite.sold_by || '',
      invite.role === 'client' ? invite.added_by : null, invite.role === 'staff' && invite.separated, blockVpn],
  );
  if (invite.invoice_cc || invite.invoice_bcc) {
    await query("UPDATE users SET invoice_cc = $1, invoice_bcc = $2 WHERE id = $3 AND invoice_cc = '' AND invoice_bcc = ''", [invite.invoice_cc, invite.invoice_bcc, user.id]);
  }
  if (invite.affiliate_id && user.role === 'client' && !user.affiliate_id && !user.reseller_id) await linkClient(user.id, invite.affiliate_id);
  await query('UPDATE invites SET accepted_at = now() WHERE id = $1', [invite.id]);
  geo.record(user.id, req.ip, before && before.password_set ? 'reset' : 'invite', req.get('user-agent'), vpn);
  setSession(res, user);
  res.json({ ok: true, role: user.role });
}));

// ---------------------------------------------------------------- client

// Standard prices with this client's overrides applied.
const CLIENT_PRICING_SQL = `
  SELECT p.inbox_type, p.label, p.description, p.active, p.needs_domains, p.per_domain, COALESCE(cp.price_per_mailbox, p.price_per_mailbox) AS price_per_mailbox
    FROM pricing p
    LEFT JOIN client_pricing cp ON cp.inbox_type = p.inbox_type AND cp.user_id = $1`;

const ORDER_COLUMNS = `o.id, o.inbox_type, p.label AS inbox_label, p.per_domain, o.quantity, o.price_per_mailbox,
  o.domains, o.usernames, o.domain_access_method, o.registrar, o.registrar_email, o.domain_access_notes,
  o.sequencer, o.sequencer_workspace, o.sequencer_email, o.sequencer_notes, o.notes, o.status,
  o.activated_at, o.next_billing_date, o.created_at, o.batch_name, o.billing_months, o.domain_invited, o.sequencer_invited, o.parent_order_id`;

// Automatic Google Workspace setup (beta clients only): the client's domains
// on our Cloudflare to choose from, and their setups' progress.
async function gwDashboard(user) {
  if (!gworkspace.isAutoClient(user)) return {};
  const [{ rows: domains }, { rows: setups }] = await Promise.all([
    query(`SELECT d.domain, d.cf_status FROM domains d WHERE d.user_id = $1 AND d.cf_zone_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM gw_setups g WHERE g.user_id = d.user_id AND g.domain = d.domain AND g.step <> 'failed')
           ORDER BY d.domain`, [user.id]),
    query('SELECT * FROM gw_setups WHERE user_id = $1 ORDER BY id DESC LIMIT 200', [user.id]),
  ]);
  return { gwAuto: true, gwDomains: domains, gwSetups: setups.map(gworkspace.publicSetup).map(({ diag, verification_code: code, ...x }) => x) };
}

app.get('/api/dashboard', auth, asyncRoute(async (req, res) => {
  const dashBrand = await brands.forClient(req.user.id);
  const uid = req.user.id;
  const settings = await getSettings();
  const [orders, invoices, notifications, pricing] = await Promise.all([
    query(`SELECT ${ORDER_COLUMNS}, (SELECT row_count FROM order_files f WHERE f.order_id = o.id) AS csv_rows
           FROM orders o JOIN pricing p ON p.inbox_type = o.inbox_type
           WHERE o.user_id = $1 ORDER BY o.created_at DESC`, [uid]),
    query(`SELECT id, order_id, description, amount, issue_date, due_date, status, paid_at, created_at
           FROM invoices WHERE user_id = $1 AND status <> 'void' ORDER BY COALESCE(issue_date, created_at::date) DESC, id DESC`, [uid]),
    query(`SELECT id, title, body, read_at, created_at FROM notifications
           WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`, [uid]),
    query(`${CLIENT_PRICING_SQL} WHERE p.inbox_type <> 'other' AND p.active ORDER BY p.sort_order`, [uid]),
  ]);
  const { rows: guard } = await query('SELECT domain FROM domain_alerts WHERE user_id = $1 AND cleared_at IS NULL ORDER BY domain', [uid]);

  const active = orders.rows.filter((o) => o.status === 'active');
  const pending = orders.rows.filter((o) => o.status === 'pending' || o.status === 'in_progress');
  const unpaid = invoices.rows.filter((i) => i.status === 'unpaid');
  const nextRenewal = active.map((o) => o.next_billing_date).filter(Boolean).sort()[0] || null;

  res.json({
    user: req.user,
    stats: {
      activeMailboxes: active.reduce((n, o) => n + (o.inbox_type === 'other' ? 0 : o.quantity), 0),
      pendingMailboxes: pending.reduce((n, o) => n + o.quantity, 0),
      activeBatches: active.length,
      monthlyBilling: active.reduce((n, o) => n + o.quantity * o.price_per_mailbox, 0),
      outstanding: unpaid.reduce((n, i) => n + i.amount, 0),
      unpaidInvoices: unpaid.length,
      nextRenewal,
    },
    orders: orders.rows,
    invoices: invoices.rows,
    notifications: notifications.rows,
    pricing: pricing.rows,
    guardAlerts: guard.map((g) => g.domain),
    ...(await gwDashboard(req.user)),
    paymentNote: dashBrand ? dashBrand.paymentNote : billing.PAYMENT_NOTE,
    today: billing.today(),
    csvRequiredMin: Number(settings.csv_required_min),
    cancelNote: settings.cancel_note,
    supportEmail: dashBrand ? dashBrand.supportEmail || settings.support_email : settings.support_email,
    brandName: dashBrand ? dashBrand.name : 'Mithmill',
    appUrl: baseUrl(req),
  });
}));

// ---------------------------------------------------------------- settings

const SETTING_DEFAULTS = {
  order_notify_emails: process.env.ORDER_NOTIFY_EMAILS || ADMIN_EMAIL,
  activity_emails: '',
  overdue_alert_emails: process.env.OVERDUE_ALERT_EMAILS || 'mithun@mithmill.com',
  website_url: 'https://mithmill.com',
  privacy_url: 'https://mithmill.com/privacy-policy',
  terms_url: 'https://mithmill.com/terms',
  csv_required_min: '10',
  support_email: (process.env.SUPPORT_EMAIL || 'support@mithmill.com').toLowerCase(),
  whatsapp: process.env.SUPPORT_WHATSAPP || '',
  cancel_note: `To cancel a subscription, email us at ${(process.env.SUPPORT_EMAIL || 'support@mithmill.com').toLowerCase()} or send us a message ` +
    'wherever you are connected with us (WhatsApp, Telegram, Slack, Skype…). Subscriptions can\'t be cancelled from the portal.',
};

// Email footer links/contact follow Settings.
async function syncEmailBrand() {
  const st = await getSettings();
  emailTemplate.setBrand({ website: st.website_url, privacyUrl: st.privacy_url, termsUrl: st.terms_url, supportEmail: st.support_email });
}

async function getSettings() {
  const { rows } = await query('SELECT key, value FROM settings');
  const out = { ...SETTING_DEFAULTS };
  for (const r of rows) if (r.key in out) out[r.key] = r.value;
  return out;
}

const emailList = (v) => String(v || '').split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(isEmail);

app.get('/api/onboarding-template.csv', (req, res) => {
  res.attachment('mithmill-onboarding-template.csv').type('text/csv').send(onboarding.TEMPLATE);
});

const ACCESS_METHODS = ['delegate', 'registrar_login', 'client_dns'];
const SEQUENCERS = ['Instantly', 'Smartlead', 'PlusVibe', 'EmailBison', 'ManyReach', 'Lemlist', 'Reply.io', 'Other', 'None'];

app.post('/api/orders', auth, asyncRoute(async (req, res) => {
  if (req.user.role !== 'client') throw new HttpError(403, 'Only clients place orders here');
  const { rows: [me] } = await query('SELECT reseller_id FROM users WHERE id = $1', [req.user.id]);
  if (me && me.reseller_id) throw new HttpError(403, 'Please contact your provider to order more mailboxes');
  const b = req.body;
  const { rows: [price] } = await query(`${CLIENT_PRICING_SQL} WHERE p.inbox_type = $2`,
    [req.user.id, str(b.inbox_type, 50)]);
  if (!price || price.inbox_type === 'other' || !price.active) throw new HttpError(400, 'Choose an inbox type');
  // Automatic Google Workspace setup (beta): the domains and users come from
  // the form; we create everything on our reseller platform and Cloudflare.
  let gwDomains = null;
  if (b.gw_auto && price.inbox_type === 'google_workspace' && gworkspace.isAutoClient(req.user)) {
    try {
      gwDomains = await gworkspace.validateOrder(req.user.id, b.gw_domains, req.user.email);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    b.quantity = gwDomains.reduce((n, d) => n + d.users.length, 0);
    b.domains = gwDomains.map((d) => d.domain).join('\n');
    b.usernames = gwDomains.flatMap((d) => d.users.map((u) => `${u.first_name} ${u.last_name} - ${u.username}@${d.domain}${u.is_admin ? ' (admin)' : ''}`)).join('\n');
    b.domain_invited = true;
    delete b.onboarding_csv;
  }

  // Onboarding sheet: optional, required for big orders, and the source of
  // domains/usernames when those fields are left empty.
  const settings = await getSettings();
  // Pre-warmed types come on our own domains: no domains, usernames, CSV or domain access to ask for.
  const ownDomains = price.needs_domains !== false;
  let sheet = null;
  if (ownDomains && b.onboarding_csv) {
    try {
      sheet = onboarding.validate(b.onboarding_csv);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
  }
  const quantity = Number.parseInt(b.quantity, 10) || (sheet ? sheet.users : NaN);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10000) {
    throw new HttpError(400, 'Number of mailboxes must be between 1 and 10000');
  }
  const perDomain = units.cap(price.inbox_type);
  if (sheet && !perDomain && quantity !== sheet.users) {
    throw new HttpError(400, `Your CSV has ${sheet.users} users but the order is for ${quantity} mailboxes. Make them match (one CSV row per mailbox).`);
  }
  if (sheet && perDomain && sheet.users > quantity * perDomain) {
    throw new HttpError(400, `Your CSV has ${sheet.users} users, but ${quantity} domain${quantity === 1 ? '' : 's'} include up to ${quantity * perDomain} inboxes (${perDomain} per domain). Order more domains or remove rows.`);
  }
  const csvMin = Number(settings.csv_required_min);
  if (ownDomains && csvMin > 0 && quantity >= csvMin && !sheet) {
    throw new HttpError(400, `Orders of ${csvMin} or more mailboxes need the onboarding CSV. Download the sample, fill it in and upload it.`);
  }
  const domains = str(b.domains, 20000) || (sheet ? sheet.domains.join('\n') : '');
  const usernames = str(b.usernames, 20000) ||
    (sheet ? sheet.rows.map((r) => `${r['Full name']} - ${r.Username}@${r['Domain name']}`).join('\n').slice(0, 20000) : '');
  if (ownDomains && !domains) throw new HttpError(400, 'Add at least one domain');
  if (ownDomains && !usernames) throw new HttpError(400, 'Add at least one username');
  // "I've sent the invitation": the client invited our support address to
  // their DNS and/or sequencer, so the access details aren't needed.
  const domainInvited = b.domain_invited === true;
  const sequencerInvited = b.sequencer_invited === true;
  const accessMethod = !ownDomains ? '' : domainInvited ? 'delegate' : str(b.domain_access_method, 50);
  if (ownDomains && !ACCESS_METHODS.includes(accessMethod)) throw new HttpError(400, 'Choose how we get domain access');
  const sequencer = str(b.sequencer, 50);
  if (!SEQUENCERS.includes(sequencer)) throw new HttpError(400, 'Choose your sequencer');
  const sequencerOther = str(b.sequencer_other, 100);
  if (sequencer === 'Other' && !sequencerOther) throw new HttpError(400, 'Tell us which sequencer you use');
  if (sequencerInvited && !str(b.sequencer_workspace, 200)) throw new HttpError(400, 'Add your sequencer workspace name');
  const sequencerNotes = [sequencer === 'Other' ? `Sequencer: ${sequencerOther}` : '', str(b.sequencer_notes)].filter(Boolean).join('\n');
  const registrarEmail = str(b.registrar_email, 200);
  const sequencerEmail = str(b.sequencer_email, 200);
  if (registrarEmail && !isEmail(registrarEmail)) throw new HttpError(400, 'Registrar login email looks invalid');
  if (sequencerEmail && !isEmail(sequencerEmail)) throw new HttpError(400, 'Sequencer login email looks invalid');

  const { rows: [order] } = await query(
    `INSERT INTO orders (user_id, inbox_type, quantity, price_per_mailbox, domains, usernames,
       domain_access_method, registrar, registrar_email, domain_access_notes,
       sequencer, sequencer_workspace, sequencer_email, sequencer_notes, notes, domain_invited, sequencer_invited)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
    [req.user.id, price.inbox_type, quantity, price.price_per_mailbox, domains, usernames,
     accessMethod, str(b.registrar, 200), registrarEmail, str(b.domain_access_notes),
     sequencer, str(b.sequencer_workspace, 200), sequencerEmail, sequencerNotes, str(b.notes), domainInvited, sequencerInvited],
  );
  if (sheet) {
    // Stored re-serialized in the template's column order, so the admin's download is clean.
    const csv = onboarding.toCsv([onboarding.COLUMNS, ...sheet.rows.map((r) => onboarding.COLUMNS.map((c) => r[c]))]);
    await query('INSERT INTO order_files (order_id, filename, row_count, data) VALUES ($1, $2, $3, $4)',
      [order.id, str(b.onboarding_filename, 200) || 'onboarding.csv', sheet.users, onboarding.encrypt(csv)]);
  }

  if (gwDomains) {
    await query("UPDATE orders SET status = 'in_progress', admin_notes = 'Automatic Google Workspace setup' WHERE id = $1", [order.id]);
    await gworkspace.createSetups(order.id, req.user.id, gwDomains);
  }
  const total = billing.money(quantity * price.price_per_mailbox);
  await billing.notify(req.user, `Order #${order.id} received`,
    `We received your order for ${units.count(price.inbox_type, quantity, price.label)} (${total}/month). We'll let you know as soon as they're active.`);

  const notifyTo = emailList(settings.order_notify_emails);
  if (notifyTo.length) {
    sendMail({
      to: notifyTo.join(', '),
      subject: `New order #${order.id}: ${quantity} × ${price.label} from ${req.user.company || req.user.email}`,
      text: `${req.user.name} <${req.user.email}> placed order #${order.id}.\n\n` +
        `Type: ${price.label}\nMailboxes: ${quantity}\nMonthly: ${total}\n` +
        `Onboarding CSV: ${sheet ? `uploaded (${sheet.users} rows) - download it from the order in the admin panel` : 'not uploaded'}\n\n` +
        `${ownDomains ? `DNS invitation to ${settings.support_email}: ${domainInvited ? 'sent' : 'not sent (see domain access)'}` : 'Pre-warmed: no client domains (we provide them)'}\n` +
        `Sequencer invitation: ${sequencerInvited ? `sent (${sequencer === 'Other' ? sequencerOther : sequencer}, workspace "${str(b.sequencer_workspace, 200)}")` : 'not sent'}\n\n` +
        `Domains:\n${domains}\n\nOpen the admin panel: ${baseUrl(req)}/#/admin/orders/${order.id}`,
      heading: `New order #${order.id} from ${req.user.company || req.user.name || req.user.email}`,
      cta: { label: 'Open the order', url: `${baseUrl(req)}/#/admin/orders/${order.id}` },
      reason: 'You receive this because you are on the MithMill new-order notification list (Settings).',
    });
  }
  syncBatchDomains(order.id);
  res.status(201).json({ id: order.id });
}));

app.post('/api/notifications/read', auth, asyncRoute(async (req, res) => {
  await query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [req.user.id]);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------- admin

const admin = express.Router();
admin.use(auth, adminOnly);

// Clients, batches and invoices are shared by the admin panel and the reseller
// portal: this router is mounted under both /api/admin and /api/reseller, and
// every route checks the caller may see the client involved.
const shared = express.Router();
shared.use(auth, (req, res, next) => (
  ['admin', 'staff', 'reseller'].includes(req.user.role) ? next() : next(new HttpError(403, 'Not allowed'))));

// A reseller has to sign the current Reseller Agreement before using their dashboard.
async function signedAgreement(resellerId) {
  const { rows: [a] } = await query(
    'SELECT id, version, signer_name, signer_title, signed_at FROM reseller_agreements WHERE reseller_id = $1 AND version = $2 ORDER BY signed_at DESC LIMIT 1',
    [resellerId, policy.VERSION]);
  return a || null;
}
const requireAgreement = asyncRoute(async (req, res, next) => {
  // The agreement itself (reading, signing, downloading) is always reachable.
  // The owner watching a reseller can use their dashboard (but can't sign for them).
  if (req.user.role !== 'reseller' || req.user.watchedBy || req.path.startsWith('/agreement')) return next();
  if (!(await signedAgreement(req.user.id))) throw new HttpError(428, 'Please read and sign the Reseller Agreement first.');
  next();
});
shared.use(requireAgreement);

// The owner sees every client; team members only Mithmill's own (not
// resellers'), and a separated team member only the clients they added; a
// reseller only their own. client: { reseller_id, added_by }.
const separated = (req) => req.user.role === 'staff' && req.user.separated;
// A team member granted resellers' clients (or the Resellers page) sees those too.
const seesResellers = (req) => req.user.role === 'staff' && (can(req, 'reseller_invoices') || can(req, 'resellers'));
function canSee(req, client) {
  if (req.user.role === 'admin') return true;
  if (req.user.role === 'reseller') return client.reseller_id === req.user.id;
  if (client.reseller_id != null && seesResellers(req)) return true;
  return client.reseller_id == null && (!separated(req) || client.added_by === req.user.id);
}
async function assertClient(req, userId) {
  const { rows: [c] } = await query("SELECT * FROM users WHERE id = $1 AND role = 'client'", [Number(userId) || 0]);
  if (!c || !canSee(req, c)) throw new HttpError(404, 'Client not found');
  return c;
}
async function assertOrder(req, id) {
  const { rows: [o] } = await query('SELECT u.reseller_id, u.added_by FROM orders o JOIN users u ON u.id = o.user_id WHERE o.id = $1', [Number(id) || 0]);
  if (!o || !canSee(req, o)) throw new HttpError(404, 'Batch not found');
}
async function assertInvoice(req, id) {
  const { rows: [i] } = await query('SELECT u.reseller_id, u.added_by FROM invoices i JOIN users u ON u.id = i.user_id WHERE i.id = $1', [Number(id) || 0]);
  if (!i || !canSee(req, i)) throw new HttpError(404, 'Invoice not found');
}
// SQL condition on `users u` for list queries, matching canSee.
const clientScope = (req) => (req.user.role === 'admin' ? 'true'
  : req.user.role === 'reseller' ? `u.reseller_id = ${Number(req.user.id)}`
    : `(${separated(req) ? `u.reseller_id IS NULL AND u.added_by = ${Number(req.user.id)}` : 'u.reseller_id IS NULL'}${seesResellers(req) ? ' OR u.reseller_id IS NOT NULL' : ''})`);

async function activityRecipients() {
  const st = await getSettings();
  return emailList(st.activity_emails || st.order_notify_emails);
}

// Wraps an admin route so its change lands in the activity log (and, for team
// members, in the owner's inbox) with a before/after of every field.
// snap: audit snapshot name; getId(req, responseBody) -> id of the thing.
function audited(action, snap, getId, handler) {
  return asyncRoute(async (req, res, next) => {
    const id0 = getId(req, null);
    const before = id0 != null && !['added', 'invited'].includes(action) ? await audit.snapshots[snap](id0) : null;
    let payload;
    const send = res.json.bind(res);
    res.json = (body) => { payload = body; return res; };
    try {
      await handler(req, res, next);
    } finally {
      res.json = send;
    }
    if (payload === undefined) return;
    try {
      const id1 = getId(req, payload);
      const after = ['deleted', 'revoked'].includes(action) || id1 == null ? null : await audit.snapshots[snap](id1);
      const changes = audit.diff(before, after);
      if (!(action === 'edited' && !changes.length)) {
        await audit.record(req.user, action, (after || before || { title: snap }).title, changes,
          { recipients: await activityRecipients(), appUrl: baseUrl(req) });
      }
    } catch (err) {
      console.error('Activity log failed:', err);
    }
    send(payload);
  });
}
const byParam = (req) => req.params.id;

// Everything the panel lists. The owner also gets resellers' clients (marked
// with reseller_id; the main pages leave them out and the Resellers page shows them).
shared.get('/overview', asyncRoute(async (req, res) => {
  const scope = clientScope(req);
  const reseller = req.user.role === 'reseller';
  const [orders, clients, invites, invoices, pricing, clientPricing] = await Promise.all([
    query(`SELECT ${ORDER_COLUMNS}, o.admin_notes, (SELECT count(*) FROM gw_setups g WHERE g.order_id = o.id)::int AS gw_count, o.from_invoice_id, o.cancel_reason, u.sold_by AS seller, o.user_id, u.email, u.name, u.company, u.reseller_id,
             f.row_count AS csv_rows, f.filename AS csv_filename
           FROM orders o JOIN pricing p ON p.inbox_type = o.inbox_type JOIN users u ON u.id = o.user_id
           LEFT JOIN order_files f ON f.order_id = o.id
           WHERE ${scope}
           ORDER BY (o.status IN ('pending','in_progress')) DESC, o.created_at DESC`),
    query(`SELECT u.id, u.email, u.name, u.company, u.created_at, u.password_set, u.reseller_id, u.sold_by AS seller, u.access_blocked, u.invoice_cc, u.invoice_bcc, u.affiliate_id,
             EXISTS (SELECT 1 FROM invites i WHERE i.email = u.email AND i.accepted_at IS NULL AND i.expires_at > now()) AS invited,
             COALESCE(SUM(o.quantity) FILTER (WHERE o.status = 'active' AND o.inbox_type <> 'other'), 0)::int AS active_mailboxes,
             COALESCE(SUM(o.quantity * o.price_per_mailbox) FILTER (WHERE o.status = 'active'), 0) AS monthly,
             count(o.id)::int AS batch_count,
             (SELECT count(*) FROM invoices i WHERE i.user_id = u.id)::int AS invoice_count,
             (SELECT count(*) FROM mailboxes mb WHERE mb.user_id = u.id)::int AS mailbox_count,
             (SELECT count(*) FROM domains dm WHERE dm.user_id = u.id)::int AS domain_count,
             (SELECT count(*) FROM domains dm WHERE dm.user_id = u.id AND dm.dns_status IN ('warning', 'error'))::int AS domain_issues,
             (SELECT count(*) FROM domains dm JOIN postmaster_domains pd ON pd.domain = lower(dm.domain) WHERE dm.user_id = u.id AND pd.level = 'bad')::int AS spam_bad,
             (SELECT count(*) FROM domains dm JOIN postmaster_domains pd ON pd.domain = lower(dm.domain) WHERE dm.user_id = u.id AND pd.level = 'warn')::int AS spam_warn,
             (SELECT count(*) FROM domains dm JOIN postmaster_domains pd ON pd.domain = lower(dm.domain) WHERE dm.user_id = u.id AND pd.level = 'good')::int AS spam_good
           FROM users u LEFT JOIN orders o ON o.user_id = u.id
           WHERE u.role = 'client' AND ${scope} GROUP BY u.id ORDER BY u.created_at DESC`),
    reseller ? { rows: [] } : query(`SELECT id, email, name, company, expires_at, created_at FROM invites
           WHERE accepted_at IS NULL AND expires_at > now() AND role = 'client'
             ${separated(req) ? `AND added_by = ${Number(req.user.id)}` : ''} ORDER BY created_at DESC`),
    query(`SELECT i.*, u.email, u.name, u.company, u.reseller_id, u.sold_by AS seller,
             (SELECT COALESCE(NULLIF(r.brand_name, ''), ru.company, ru.email) FROM resellers r JOIN users ru ON ru.id = r.user_id WHERE r.user_id = u.reseller_id) AS reseller_name,
             ARRAY(SELECT DISTINCT t FROM (
               SELECT it.inbox_type AS t FROM invoice_items it WHERE it.invoice_id = i.id AND it.inbox_type NOT IN ('', 'other')
               UNION SELECT o.inbox_type FROM orders o WHERE o.id = i.order_id) x) AS inbox_types
           FROM invoices i JOIN users u ON u.id = i.user_id
           WHERE ${scope}
           ORDER BY (i.status = 'unpaid') DESC, i.due_date DESC, i.id DESC LIMIT 500`),
    query("SELECT * FROM pricing WHERE inbox_type <> 'other' ORDER BY sort_order"),
    reseller ? { rows: [] } : query('SELECT user_id, inbox_type, price_per_mailbox FROM client_pricing'),
  ]);
  res.json({
    orders: orders.rows, clients: clients.rows, invites: invites.rows,
    invoices: invoices.rows, pricing: pricing.rows, clientPricing: clientPricing.rows, settings: reseller ? {} : await getSettings(),
    sellers: reseller ? [] : (await query("SELECT COALESCE(NULLIF(name, ''), email) AS name FROM users WHERE role IN ('admin', 'staff') ORDER BY role, name")).rows.map((r) => r.name),
    affiliates: req.user.role === 'admin' ? (await query(
      `SELECT a.user_id AS id, COALESCE(NULLIF(u.name, ''), u.email) AS name, a.active FROM affiliates a JOIN users u ON u.id = a.user_id
        WHERE u.role = 'affiliate' ORDER BY 2`)).rows : [],
    mailEnabled: mailEnabled(), today: billing.today(),
    whiteLabel: reseller ? (await query('SELECT white_label OR use_mixxbee AS wl FROM resellers WHERE user_id = $1', [req.user.id])).rows[0].wl : undefined,
    clientLoginUrl: reseller ? ((await brands.forReseller(req.user.id)) || {}).loginUrl : undefined,
  });
}));

shared.patch('/orders/:id', audited('edited', 'order', byParam, async (req, res) => {
  const id = Number(req.params.id);
  await assertOrder(req, id);
  const { rows: [order] } = await query(
    `SELECT o.*, p.label, u.email, u.name FROM orders o
     JOIN pricing p ON p.inbox_type = o.inbox_type JOIN users u ON u.id = o.user_id WHERE o.id = $1`, [id],
  );
  if (!order) throw new HttpError(404, 'Order not found');
  const client = { id: order.user_id, email: order.email, name: order.name };

  if (typeof req.body.domains === 'string') {
    await query('UPDATE orders SET domains = $1 WHERE id = $2', [str(req.body.domains, 20000), id]);
    syncBatchDomains(id);
  }
  if (typeof req.body.usernames === 'string') {
    await query('UPDATE orders SET usernames = $1 WHERE id = $2', [str(req.body.usernames, 20000), id]);
  }
  if (typeof req.body.batch_name === 'string') {
    await query('UPDATE orders SET batch_name = $1 WHERE id = $2', [str(req.body.batch_name, 200), id]);
  }
  if (typeof req.body.admin_notes === 'string') {
    await query('UPDATE orders SET admin_notes = $1 WHERE id = $2', [str(req.body.admin_notes), id]);
  }

  if (req.body.billing_cycle !== undefined) {
    const months = parseCycle(req.body);
    if (months !== billing.cycleMonths(order)) {
      await query('UPDATE orders SET billing_months = $1 WHERE id = $2', [months, id]);
      // Keep the renewal on the same day, one new cycle after the current period started.
      if (order.status === 'active' && order.next_billing_date) {
        const day = order.billing_day || Number(order.next_billing_date.slice(8));
        let periodStart = order.next_billing_date;
        // step back one old cycle to find the current period's start
        const [y, m] = periodStart.split('-').map(Number);
        const back = y * 12 + (m - 1) - billing.cycleMonths(order);
        periodStart = `${Math.floor(back / 12)}-${String((back % 12) + 1).padStart(2, '0')}-01`;
        let next = billing.nextBillingDate(periodStart, day, months);
        while (next <= billing.today()) next = billing.nextBillingDate(next, day, months);
        await query("UPDATE invoices SET status = 'void' WHERE order_id = $1 AND status = 'unpaid' AND period_start = $2", [id, order.next_billing_date]);
        await query('UPDATE orders SET next_billing_date = $1 WHERE id = $2', [next, id]);
        order.next_billing_date = next;
      }
      order.billing_months = months;
    }
  }

  const newPrice = req.body.price_per_mailbox !== undefined ? Number(req.body.price_per_mailbox) : order.price_per_mailbox;
  const newQty = req.body.quantity !== undefined ? Number(req.body.quantity) : order.quantity;
  if (!(newPrice >= 0)) throw new HttpError(400, 'Price must be 0 or more');
  if (!Number.isInteger(newQty) || newQty < 1 || newQty > 10000) throw new HttpError(400, 'Mailboxes must be between 1 and 10000');
  if (newPrice !== order.price_per_mailbox || newQty !== order.quantity) {
    await query('UPDATE orders SET price_per_mailbox = $1, quantity = $2 WHERE id = $3', [newPrice, newQty, id]);
    // Keep an already-issued, unpaid invoice for the upcoming renewal in step.
    await query(
      `UPDATE invoices SET amount = $1 WHERE order_id = $2 AND period_start = $3 AND status = 'unpaid'`,
      [newPrice * newQty * billing.cycleMonths(order), id, order.next_billing_date],
    );
    await query(
      `UPDATE invoice_items SET quantity = $1, unit_price = $2
        WHERE invoice_id IN (SELECT id FROM invoices WHERE order_id = $3 AND period_start = $4 AND status = 'unpaid')`,
      [newQty, newPrice * billing.cycleMonths(order), id, order.next_billing_date],
    );
    Object.assign(order, { price_per_mailbox: newPrice, quantity: newQty });
  }

  if (req.body.next_billing_date !== undefined) {
    const d = str(req.body.next_billing_date, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new HttpError(400, 'Billing date must be YYYY-MM-DD');
    if (d !== order.next_billing_date) {
      if (d <= billing.today()) throw new HttpError(400, 'The renewal date must be after today');
      await query('UPDATE orders SET next_billing_date = $1, billing_day = $2 WHERE id = $3',
        [d, Number(d.slice(8)), id]);
      // The renewal invoice issued for the old date no longer applies.
      await query(
        `UPDATE invoices SET status = 'void'
          WHERE order_id = $1 AND status = 'unpaid' AND period_start = $2`,
        [id, order.next_billing_date],
      );
    }
  }

  let invoiceId = null;
  const status = req.body.status;
  if (status && status !== order.status) {
    if (!['pending', 'in_progress', 'active', 'cancelled'].includes(status)) throw new HttpError(400, 'Bad status');
    if (status === 'active') {
      // Activation starts billing: first month invoiced today, renewal one month later.
      const start = billing.today();
      const day = Number(start.slice(8));
      const next = order.next_billing_date && order.next_billing_date > start
        ? order.next_billing_date
        : billing.nextBillingDate(start, day, billing.cycleMonths(order));
      await query(
        `UPDATE orders SET status = 'active', activated_at = COALESCE(activated_at, now()), cancelled_at = NULL,
           next_billing_date = $1, billing_day = COALESCE(billing_day, $2) WHERE id = $3`,
        [next, day, id],
      );
      if (req.body.create_invoice !== false && !order.activated_at) {
        const inv = await billing.createOrderInvoice(order, start,
          `Batch #${id}: ${units.times(order.inbox_type, order.quantity, order.label)}, first ${billing.cycleMonths(order) === 1 ? 'month' : 'period'}`, 'First period');
        if (inv) invoiceId = inv.id;
      }
      await billing.notify(client, `Your ${units.count(order.inbox_type, order.quantity, order.label)} are active`,
        `Batch #${id} is now active. Your next renewal is on ${billing.prettyDate(next)} ` +
        `(${billing.money(billing.cycleAmount(order))}).`);
    } else {
      await query('UPDATE orders SET status = $1 WHERE id = $2', [status, id]);
      if (status === 'in_progress') {
        await billing.notify(client, `Order #${id} is being set up`,
          `We've started setting up your ${units.count(order.inbox_type, order.quantity, order.label)}.`);
      } else if (status === 'cancelled') {
        // Stop renewals: no next billing date, and unpaid upcoming invoices void.
        await query('UPDATE orders SET next_billing_date = NULL, cancelled_at = now() WHERE id = $1', [id]);
        // Its parts go with it.
        await query("UPDATE orders SET status = 'cancelled', next_billing_date = NULL, cancelled_at = now() WHERE parent_order_id = $1 AND status <> 'cancelled'", [id]);
        await query(
          `UPDATE invoices SET status = 'void'
            WHERE order_id = $1 AND status = 'unpaid' AND period_start IS NOT NULL AND period_start >= $2`,
          [id, billing.today()],
        );
        const domainNote = billing.domainsLine(await billing.subscriptionDomains(order.user_id, [id]));
        await billing.notify(client, `Batch #${id} cancelled`,
          `Your ${units.count(order.inbox_type, order.quantity, order.label)} (batch #${id}) have been cancelled and will not renew.${domainNote ? `\n\n${domainNote}` : ''}`);
      }
    }
  }
  res.json({ ok: true, invoiceId });
}));

// Removes a batch entirely (e.g. added by mistake). Its unpaid invoices are
// voided; paid invoices stay as history.
// ---- cancelling subscriptions, with a reason and an email to the client

const CANCEL_REASONS = { requested: 'Requested by client', no_payment: 'No payment made', other: 'Other' };

// Cancels the given batches (all of one client): they stop renewing and their
// upcoming unpaid invoices are voided. The client gets one email worded for
// the reason: a thank-you when they asked for it, or a note that the payment
// never came after several follow-ups.
async function cancelBatches(req, ids, { reason, note, notify, voidInvoiceId }) {
  if (!CANCEL_REASONS[reason]) throw new HttpError(400, 'Choose a reason for the cancellation');
  if (reason === 'other' && !note) throw new HttpError(400, 'Write the reason for the cancellation');
  const orders = [];
  // Cancelling a batch cancels its parts too.
  const { rows: parts } = await query("SELECT id FROM orders WHERE parent_order_id = ANY($1) AND status <> 'cancelled'", [ids.map(Number)]);
  for (const id of [...new Set([...ids.map(Number), ...parts.map((p) => p.id)])]) {
    await assertOrder(req, id);
    const { rows: [o] } = await query(
      `SELECT o.*, p.label, u.email, u.name FROM orders o JOIN pricing p ON p.inbox_type = o.inbox_type
        JOIN users u ON u.id = o.user_id WHERE o.id = $1`, [id]);
    if (o.status !== 'cancelled') orders.push(o);
  }
  if (!orders.length) throw new HttpError(400, 'Those batches are already cancelled');
  if (new Set(orders.map((o) => o.user_id)).size > 1) throw new HttpError(400, 'Cancel one client\'s batches at a time');
  const why = reason === 'other' ? note : CANCEL_REASONS[reason];
  for (const o of orders) {
    await query(`UPDATE orders SET status = 'cancelled', next_billing_date = NULL, cancelled_at = now(), cancel_reason = $2 WHERE id = $1`,
      [o.id, why]);
    await query(
      `UPDATE invoices SET status = 'void'
        WHERE order_id = $1 AND status = 'unpaid' AND period_start IS NOT NULL AND period_start >= $2`, [o.id, billing.today()]);
    await audit.record(req.user, 'cancelled', `batch #${o.id}${o.batch_name ? ` "${o.batch_name}"` : ''} (${o.email})`,
      [{ field: 'Reason', from: '', to: why }], { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  }
  if (voidInvoiceId) {
    await assertInvoice(req, voidInvoiceId);
    await query("UPDATE invoices SET status = 'void' WHERE id = $1 AND status = 'unpaid'", [Number(voidInvoiceId)]);
  }

  const first = orders[0];
  const brand = await brands.forClient(first.user_id);
  const brandName = brand ? brand.name : 'MithMill';
  const domainNote = billing.domainsLine(await billing.subscriptionDomains(first.user_id, orders.map((o) => o.id)));
  const what = orders.map((o) => `• ${o.batch_name ? `${o.batch_name} (batch #${o.id})` : `Batch #${o.id}`}: ${billing.whatLabel(o)}`).join('\n') +
    (domainNote ? `\n\n${domainNote}` : '');
  const plural = orders.length > 1;
  let title;
  let body;
  if (reason === 'no_payment') {
    title = 'Your subscription has been cancelled';
    body = `Your subscription has been cancelled, as we didn't receive the payment after multiple follow-ups:\n\n${what}\n\n` +
      `${plural ? 'They' : 'It'} won't renew. If you'd still like to keep them, reply to this email and we'll help you reactivate your subscription.`;
  } else {
    title = 'Your subscription has been cancelled';
    body = `${reason === 'requested' ? 'As you requested, your' : 'Your'} subscription has been cancelled:\n\n${what}\n\n` +
      `${reason === 'other' ? `Reason: ${note}\n\n` : ''}${plural ? 'They' : 'It'} won't renew, and you won't be charged for ${plural ? 'them' : 'it'} again.\n\n` +
      `Thank you for choosing ${brandName}. We hope to see you again soon, and we'd love to help with your next order whenever you need more mailboxes.`;
  }
  if (note && reason !== 'other') body += `\n\n${note}`;
  let emailed = false;
  if (notify) {
    await billing.notify({ id: first.user_id, email: first.email, name: first.name }, title, body,
      { always: true, paymentNote: false, heading: title });
    emailed = true;
  }
  return { cancelled: orders.map((o) => o.id), emailed, to: first.email };
}

shared.post('/orders/:id/cancel', asyncRoute(async (req, res) => {
  res.json(await cancelBatches(req, [req.params.id], {
    reason: str(req.body.reason, 20), note: str(req.body.note, 2000), notify: req.body.notify !== false,
  }));
}));

// From an invoice: its batch and the batches made from its recurring lines.
shared.post('/invoices/:id/cancel', asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  await assertInvoice(req, id);
  const { rows: [inv] } = await query('SELECT order_id FROM invoices WHERE id = $1', [id]);
  const { rows: related } = await query(
    "SELECT id FROM orders WHERE (id = $1 OR from_invoice_id = $2) AND status <> 'cancelled'", [inv.order_id, id]);
  const allowed = new Set(related.map((r) => r.id));
  const ids = (Array.isArray(req.body.order_ids) ? req.body.order_ids.map(Number) : [...allowed]).filter((x) => allowed.has(x));
  if (!ids.length) throw new HttpError(400, 'This invoice has no active subscription to cancel');
  res.json(await cancelBatches(req, ids, {
    reason: str(req.body.reason, 20), note: str(req.body.note, 2000), notify: req.body.notify !== false,
    voidInvoiceId: req.body.void_invoice === true ? id : null,
  }));
}));

shared.delete('/orders/:id', audited('deleted', 'order', byParam, async (req, res) => {
  const id = Number(req.params.id);
  await assertOrder(req, id);
  const { rows: [o] } = await query('SELECT id FROM orders WHERE id = $1', [id]);
  if (!o) throw new HttpError(404, 'Batch not found');
  await query("UPDATE invoices SET status = 'void' WHERE order_id = $1 AND status = 'unpaid'", [id]);
  await query('DELETE FROM orders WHERE id = $1', [id]);
  res.json({ ok: true });
}));

admin.post('/invites', audited('invited', 'invite', (req, body) => (body ? body.id : null), async (req, res) => {
  const email = str(req.body.email, 200).toLowerCase();
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email');
  const { rows: [found] } = await query('SELECT role, name, company, password_set, reseller_id, added_by FROM users WHERE email = $1', [email]);
  if (found && found.role !== 'client') throw new HttpError(400, found.role === 'reseller' ? 'That email belongs to a reseller' : 'That email belongs to a team member');
  // A reseller's client is invited in the reseller's brand (from their reseller page or the reseller's portal).
  if (found && found.reseller_id) throw new HttpError(400, 'That email belongs to a reseller\'s client: invite them from the reseller\'s page or the reseller\'s portal');
  if (found && !canSee(req, found)) throw new HttpError(400, 'A client with that email already exists');
  // A client you added yourself but who never joined gets a normal invite, not a reset.
  const existing = found && found.password_set ? found : null;
  const name = str(req.body.name, 200) || (found && found.name) || '';
  const company = str(req.body.company, 200) || (found && found.company) || '';

  const token = crypto.randomBytes(24).toString('base64url');
  const soldBy = str(req.body.sold_by, 100);
  // An existing client keeps theirs unless one is given; a new one gets it when they accept.
  if (found && soldBy) await query('UPDATE users SET sold_by = $1 WHERE email = $2', [soldBy, email]);
  const blockVpn = req.user.role === 'admin' && req.body.block_vpn === true;
  if (found && blockVpn) await query('UPDATE users SET block_vpn = true WHERE email = $1', [email]);
  const copies = invoiceCopies(req.body);
  if (found && req.body.cc_on === true) await query('UPDATE users SET invoice_cc = $1, invoice_bcc = $2 WHERE email = $3', [copies.cc, copies.bcc, email]);
  const affiliateId = await affiliateFromForm(req);
  if (found && affiliateId !== undefined) {
    const { rows: [f] } = await query('SELECT id, affiliate_id FROM users WHERE email = $1', [email]);
    if (f.affiliate_id !== affiliateId) await linkClient(f.id, affiliateId);
  }
  const { rows: [created] } = await query(
    `INSERT INTO invites (email, name, company, token, expires_at, sold_by, added_by, block_vpn, invoice_cc, invoice_bcc, affiliate_id)
     VALUES ($1, $2, $3, $4, now() + interval '${INVITE_DAYS} days', $5, $6, $7, $8, $9, $10) RETURNING id`,
    [email, name, company, token, soldBy, req.user.id, blockVpn, copies.cc, copies.bcc, found ? null : affiliateId || null],
  );
  const link = `${baseUrl(req)}/#/invite/${token}`;
  const emailed = await sendMail({
    to: email,
    subject: existing ? 'Reset your Mithmill portal password' : "You're invited to the Mithmill client portal",
    text: existing
      ? `Hi ${name || 'there'},\n\nUse this link to set a new password for the Mithmill client portal ` +
        `(valid for ${INVITE_DAYS} days):\n\n${link}\n\nMithmill`
      : `Hi ${name || 'there'},\n\nYou've been invited to the Mithmill client portal, where you can see your ` +
        `mailboxes and billing and place new orders.\n\nSet your password here (valid for ${INVITE_DAYS} days):\n\n` +
        `${link}\n\n${billing.PAYMENT_NOTE}\n\nMithmill`,
    heading: existing ? 'Reset your password' : "You're invited to the MithMill client portal",
    cta: { label: existing ? 'Set a new password' : 'Accept invitation', url: link },
    note: existing ? null : billing.PAYMENT_NOTE,
    reason: existing
      ? 'You receive this because a password reset was requested for your MithMill client portal account. If that wasn\'t you, ignore this email.'
      : 'You receive this because MithMill invited you to its client portal. If you weren\'t expecting it, you can ignore this email.',
  });
  res.status(201).json({ id: created.id, link, emailed, reset: Boolean(existing) });
}));

// Billing cycle from the admin forms: monthly, yearly, or custom (every N months).
function parseCycle(b) {
  if (b.billing_cycle === 'yearly') return 12;
  if (b.billing_cycle === 'custom') {
    const n = Number(b.custom_months);
    if (!Number.isInteger(n) || n < 1 || n > 36) throw new HttpError(400, 'Custom cycle must be 1 to 36 months');
    return n;
  }
  return 1;
}

// Invites a reseller's client to the portal (or re-sends a password link if
// they've joined), in the reseller's brand when white-label is on.
async function inviteResellerClient(req, client) {
  const token = crypto.randomBytes(24).toString('base64url');
  await query('DELETE FROM invites WHERE email = $1 AND accepted_at IS NULL', [client.email]);
  await query(
    `INSERT INTO invites (email, name, company, token, expires_at, sold_by, added_by)
     VALUES ($1, $2, $3, $4, now() + interval '${INVITE_DAYS} days', '', $5)`,
    [client.email, client.name || '', client.company || '', token, req.user.watchedBy ? req.user.watchedBy.id : req.user.id]);
  const brand = await brands.forClient(client.id);
  const name = brand ? brand.name : 'Mithmill';
  const link = brand && brand.customDomain ? `https://${brand.customDomain}/#/invite/${token}`
    : `${baseUrl(req)}/${brand ? `?b=${brand.resellerId}` : ''}#/invite/${token}`;
  const reset = Boolean(client.password_set);
  const emailed = await sendMail({
    to: client.email,
    subject: reset ? `Reset your ${name} portal password` : `You're invited to the ${name} client portal`,
    text: reset
      ? `Hi ${client.name || 'there'},\n\nUse this link to set a new password for the ${name} client portal (valid for ${INVITE_DAYS} days):\n\n${link}\n\n${name}`
      : `Hi ${client.name || 'there'},\n\nYou've been invited to the ${name} client portal, where you can see your mailboxes, ` +
        `domains, invoices and renewals.\n\nSet your password here (valid for ${INVITE_DAYS} days):\n\n${link}\n\n${name}`,
    heading: reset ? 'Reset your password' : `You're invited to the ${name} client portal`,
    cta: { label: reset ? 'Set a new password' : 'Accept invitation', url: link },
    brand,
    reason: `You receive this because ${name} invited you to its client portal.`,
  });
  return { link, emailed, reset };
}

shared.post('/clients/:id/invite', asyncRoute(async (req, res) => {
  const client = await assertClient(req, req.params.id);
  if (!client.reseller_id) throw new HttpError(400, 'Invite this client from Clients & invites');
  if (client.access_blocked) throw new HttpError(400, 'This client\'s portal access is blocked');
  const r = await inviteResellerClient(req, client);
  await audit.record(req.user, 'invited', `reseller's client ${client.company || client.name || client.email} <${client.email}>`, []);
  res.json(r);
}));

// Adds a client without inviting them, so existing batches and billing can be
// loaded first. They get their password when they accept an invite later.
// A reseller's clients belong to that reseller (reseller_id) and never log in.
// "CC & BCC on invoice emails" (client add/edit): off clears them.
function invoiceCopies(body) {
  if (body.cc_on !== true) return { cc: '', bcc: '' };
  const cc = ccList(body.invoice_cc, 'CC');
  const bcc = ccList(body.invoice_bcc, 'BCC').filter((x) => !cc.includes(x));
  return { cc: cc.join(', '), bcc: bcc.join(', ') };
}

shared.post('/clients', audited('added', 'user', (req, body) => (body ? body.id : null), async (req, res) => {
  const email = str(req.body.email, 200).toLowerCase();
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email');
  const reseller = req.user.role === 'reseller';
  const { rows: [found] } = await query('SELECT id, role, reseller_id FROM users WHERE email = $1', [email]);
  if (found) {
    if (reseller) throw new HttpError(400, found.reseller_id === req.user.id ? 'You already have a client with that email' : 'That email can\'t be used. Use a different one.');
    throw new HttpError(400, found.role === 'client' ? 'A client with that email already exists' : 'That email belongs to a team member');
  }
  const copies = invoiceCopies(req.body);
  const affiliateId = reseller ? undefined : await affiliateFromForm(req);
  const unusable = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
  const { rows: [user] } = await query(
    `INSERT INTO users (email, name, company, password_hash, password_set, reseller_id, sold_by, added_by, block_vpn, invoice_cc, invoice_bcc) VALUES ($1, $2, $3, $4, false, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [email, str(req.body.name, 200), str(req.body.company, 200), unusable, reseller ? req.user.id : null, reseller ? '' : str(req.body.sold_by, 100), req.user.id,
      req.user.role === 'admin' && req.body.block_vpn === true, copies.cc, copies.bcc],
  );
  if (affiliateId) await linkClient(user.id, affiliateId);
  res.status(201).json({ id: user.id });
}));

// Edits a client's details. Changing the login email is owner-only; the old
// address is told, and pending invites to it stop working.
shared.patch('/clients/:id', audited('edited', 'user', byParam, async (req, res) => {
  const id = Number(req.params.id);
  const client = await assertClient(req, id);
  const email = req.body.email === undefined ? client.email : str(req.body.email, 200).toLowerCase();
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email');
  const name = req.body.name === undefined ? client.name : str(req.body.name, 200);
  const company = req.body.company === undefined ? client.company : str(req.body.company, 200);
  const emailChanged = email !== client.email;
  if (emailChanged) {
    if (req.user.role === 'staff') throw new HttpError(403, 'Only the account owner can change a client\'s email');
    const { rows: [taken] } = await query('SELECT role FROM users WHERE email = $1 AND id <> $2', [email, id]);
    if (taken && req.user.role === 'reseller') throw new HttpError(400, 'That email can\'t be used. Use a different one.');
    if (taken) throw new HttpError(400, taken.role === 'client' ? 'Another client already uses that email' : 'That email belongs to a team member');
  }
  // Sold by (who gets the commission on this client) is for MithMill's team only.
  const soldBy = req.user.role === 'reseller' || req.body.sold_by === undefined ? client.sold_by : str(req.body.sold_by, 100);
  await query('UPDATE users SET email = $1, name = $2, company = $3, sold_by = $4 WHERE id = $5', [email, name, company, soldBy, id]);
  if (req.body.cc_on !== undefined) {
    const copies = invoiceCopies(req.body);
    await query('UPDATE users SET invoice_cc = $1, invoice_bcc = $2 WHERE id = $3', [copies.cc, copies.bcc, id]);
  }
  const affiliateId = client.reseller_id ? undefined : await affiliateFromForm(req);
  if (affiliateId !== undefined) {
    const { rows: [cur] } = await query('SELECT affiliate_id FROM users WHERE id = $1', [id]);
    if ((cur.affiliate_id || null) !== affiliateId) await linkClient(id, affiliateId);
  }
  if (emailChanged) {
    await query('DELETE FROM invites WHERE email = $1 AND accepted_at IS NULL', [client.email]);
    if (client.password_set) {
      const url = baseUrl(req);
      await sendMail({
        to: client.email,
        subject: 'Your Mithmill portal login email was changed',
        text: `Hi ${name || 'there'},\n\nThe login email for your Mithmill client portal account was changed from ${client.email} to ${email}. ` +
          `From now on, log in with ${email}.\n\nIf you didn't ask for this, please contact us right away.\n\nMithmill`,
        heading: 'Your login email was changed',
      });
      await sendMail({
        to: email,
        subject: 'Your Mithmill portal login email was updated',
        text: `Hi ${name || 'there'},\n\nThis is now the login email for your Mithmill client portal account (it was ${client.email}). ` +
          `Your password stays the same.\n\nLog in: ${url}\n\nMithmill`,
        heading: 'Your login email was updated',
        cta: { label: 'Log in to your portal', url },
      });
    }
  }
  res.json({ ok: true, emailChanged });
}));

// Deletes a client and everything of theirs: batches, invoices (paid ones
// too), notifications, pricing and uploaded CSVs. Owner-only; can't be undone.
// Owner, or a reseller for their own clients.
shared.delete('/clients/:id', audited('deleted', 'user', byParam, async (req, res) => {
  const id = Number(req.params.id);
  if (req.user.role === 'staff') throw new HttpError(403, 'Only the account owner can do this');
  const client = await assertClient(req, id);
  await query('DELETE FROM invites WHERE email = $1 AND accepted_at IS NULL', [client.email]);
  await query('DELETE FROM users WHERE id = $1', [id]);
  res.json({ ok: true });
}));

// ---- Mailboxes: the logins delivered to a client, uploaded as a CSV.

const MAILBOX_LIST = `SELECT m.id, m.email, m.is_admin, m.order_id, o.batch_name, m.inbox_type, p.label AS inbox_label, m.created_on, m.created_at, m.updated_at,
    (m.totp_secret IS NOT NULL) AS has_2fa, (o.status = 'cancelled') AS batch_cancelled,
    (m.app_password IS NOT NULL) AS has_app_pw, m.app_pw_status, m.app_pw_error, m.app_pw_at, m.pw_status, m.pw_error, m.pw_at,
    (SELECT COALESCE(json_agg(json_build_object('sequencer_id', c.sequencer_id, 'label', s.label, 'provider', s.provider, 'status', c.status, 'error', c.error, 'updated_at', c.updated_at) ORDER BY s.id), '[]')
       FROM mailbox_connections c JOIN sequencer_accounts s ON s.id = c.sequencer_id WHERE c.mailbox_id = m.id) AS connections,
    (SELECT d.dns->>'detected' FROM domains d WHERE d.user_id = m.user_id AND d.domain = lower(split_part(m.email, '@', 2)) LIMIT 1) AS mx_detected
  FROM mailboxes m LEFT JOIN orders o ON o.id = m.order_id LEFT JOIN pricing p ON p.inbox_type = m.inbox_type
  WHERE m.user_id = $1 ORDER BY m.is_admin DESC, m.email`;
const MAILBOX_ROWS = `SELECT m.*, p.label AS inbox_label FROM mailboxes m LEFT JOIN pricing p ON p.inbox_type = m.inbox_type
  WHERE m.user_id = $1 ORDER BY m.is_admin DESC, m.email`;
const isoDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');
const mailboxCsv = (rows) => mailboxes.toCsv([['email', 'password', 'admin', 'type', 'created'],
  ...rows.map((m) => [m.email, onboarding.decrypt(m.password), m.is_admin ? 'yes' : '', m.inbox_label || '', isoDate(m.created_on)])]);

// "Google Workspace", "google_workspace", "gws"… -> a mailbox type key, or
// undefined. Exact key/label first, then a label containing it, then the
// plainest type on the provider it names (Google / Microsoft).
// A CSV's type text → one of our inbox types. Exact name first, then a name that
// contains it (or all its words, in any order), then the provider. A provider-only
// hint ("Outlook", "M365") picks the provider's main type, never Azure by default;
// for pre-warmed stock ({ prewarm: true }) any non-exact match goes to the
// provider's pre-warmed type.
function matchType(raw, types, { prewarm = false } = {}) {
  const n = (s) => String(s || '').toLowerCase().replace(/pre[\s_-]*warm(ed)?/g, 'prewarmed').replace(/[^a-z0-9]/g, '');
  const words = (s) => String(s || '').toLowerCase().replace(/pre[\s_-]*warm(ed)?/g, 'prewarmed').split(/[^a-z0-9]+/).filter(Boolean);
  const r = n(raw);
  if (!r) return undefined;
  // Shortest name wins; outside pre-warmed uploads a non-pre-warmed type comes first.
  const plain = (list) => {
    const main = prewarm || /prewarmed/.test(r) ? list : list.filter((t) => !/prewarmed/.test(n(t.label)));
    return [...(main.length ? main : list)].sort((a, b) => a.label.length - b.label.length)[0];
  };
  const exact = types.find((t) => n(t.inbox_type) === r || n(t.label) === r);
  if (exact) return exact.inbox_type;
  const provider = dnscheck.providerOf({ inbox_type: raw, label: /^(gws|gsuite)$/.test(r) ? 'google' : raw });
  const prewarmOf = (p) => p && types.find((t) => dnscheck.providerOf(t) === p && /prewarmed/.test(n(t.label)));
  const pick = (t) => (prewarm && prewarmOf(dnscheck.providerOf(t))) || t;
  const partial = types.filter((t) => n(t.label).includes(r) || r.includes(n(t.label)));
  if (partial.length) return pick(plain(partial)).inbox_type;
  const rw = words(raw);
  const byWords = types.filter((t) => { const tw = words(t.label); return rw.every((w) => tw.some((x) => x.startsWith(w) || w.startsWith(x))); });
  if (byWords.length) return pick(plain(byWords)).inbox_type;
  if (!provider) return undefined;
  if (prewarm && prewarmOf(provider)) return prewarmOf(provider).inbox_type;
  const same = types.filter((t) => dnscheck.providerOf(t) === provider);
  // The provider's own brand (Microsoft …, Google …) before Azure or other variants.
  const brand = same.filter((t) => (provider === 'microsoft' ? /microsoft|m365/ : /google/).test(n(t.label)) && !/prewarmed/.test(n(t.label)));
  return (brand.length ? plain(brand) : same.length ? plain(same) : {}).inbox_type;
}
async function assertMailbox(req, id) {
  const { rows: [m] } = await query('SELECT * FROM mailboxes WHERE id = $1', [Number(id) || 0]);
  if (!m) throw new HttpError(404, 'Mailbox not found');
  await assertClient(req, m.user_id);
  return m;
}

app.get('/api/mailboxes-template.csv', (req, res) => {
  res.attachment('mailboxes-sample.csv').type('text/csv').send(mailboxes.TEMPLATE);
});
app.get('/api/domains-template.csv', (req, res) => {
  res.attachment('domains-sample.csv').type('text/csv').send(mailboxes.DOMAIN_TEMPLATE);
});
// The samples' rows, for the upload guides in the admin panel.
app.get('/api/upload-samples', (req, res) => res.json({ mailboxes: mailboxes.SAMPLE, domains: mailboxes.DOMAIN_SAMPLE }));

shared.get('/clients/:id/mailboxes', asyncRoute(async (req, res) => {
  const client = await assertClient(req, req.params.id);
  const { rows } = await query(MAILBOX_LIST, [client.id]);
  const { rows: batches } = await query(
    `SELECT o.id, o.batch_name, o.quantity, o.status, p.label FROM orders o JOIN pricing p ON p.inbox_type = o.inbox_type
      WHERE o.user_id = $1 ORDER BY o.created_at DESC`, [client.id]);
  res.json({ client: { id: client.id, email: client.email, name: client.name, company: client.company, password_set: client.password_set }, mailboxes: rows, batches, types: await domainTypes() });
}));

// Upload: adds the CSV's mailboxes, updating any already there (same email);
// replace: true first removes the client's others (or that batch's, if one is chosen).
shared.post('/clients/:id/mailboxes', asyncRoute(async (req, res) => {
  const client = await assertClient(req, req.params.id);
  let list;
  try {
    list = mailboxes.parse(req.body.csv);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  const orderId = req.body.order_id ? Number(req.body.order_id) : null;
  let batchType = null;
  if (orderId) {
    const { rows: [o] } = await query('SELECT id, inbox_type FROM orders WHERE id = $1 AND user_id = $2', [orderId, client.id]);
    if (!o) throw new HttpError(400, 'That batch isn\'t this client\'s');
    batchType = o.inbox_type === 'other' ? null : o.inbox_type;
  }
  // Each mailbox's type: the CSV's, else the form's, else the batch's.
  const types = await domainTypes();
  const formType = req.body.inbox_type && req.body.inbox_type !== 'csv' ? matchType(req.body.inbox_type, types) : null;
  const unknown = [...new Set(list.filter((m) => m.type && !matchType(m.type, types)).map((m) => m.type))];
  if (unknown.length) throw new HttpError(400, `Unknown mailbox type: ${unknown.slice(0, 3).map((t) => `"${t}"`).join(', ')}. Use one of: ${types.map((t) => t.label).join(', ')}`);
  list.forEach((m) => { m.inbox_type = (m.type && matchType(m.type, types)) || formType || batchType || null; });
  const result = await inTransaction(async (db) => {
    let removed = 0;
    if (req.body.replace === true) {
      const r = await db.query(
        `DELETE FROM mailboxes WHERE user_id = $1 AND NOT (email = ANY($2))${orderId ? ' AND order_id = $3' : ''}`,
        orderId ? [client.id, list.map((m) => m.email), orderId] : [client.id, list.map((m) => m.email)]);
      removed = r.rowCount;
    }
    let added = 0;
    let updated = 0;
    for (const m of list) {
      const { rows: [row] } = await db.query(
        `INSERT INTO mailboxes (user_id, order_id, email, password, is_admin, inbox_type, created_on, totp_secret, totp_set_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $8::bytea IS NULL THEN NULL ELSE now() END)
         ON CONFLICT (user_id, email) DO UPDATE SET password = EXCLUDED.password, is_admin = EXCLUDED.is_admin,
           order_id = COALESCE(EXCLUDED.order_id, mailboxes.order_id), inbox_type = COALESCE(EXCLUDED.inbox_type, mailboxes.inbox_type),
           created_on = COALESCE(EXCLUDED.created_on, mailboxes.created_on),
           totp_secret = COALESCE(EXCLUDED.totp_secret, mailboxes.totp_secret), totp_set_at = COALESCE(EXCLUDED.totp_set_at, mailboxes.totp_set_at),
           updated_at = now()
         RETURNING (xmax = 0) AS inserted`,
        [client.id, orderId, m.email, onboarding.encrypt(m.password), m.is_admin, m.inbox_type, m.created, m.totp ? sealTotp(m.totp) : null]);
      if (row.inserted) added += 1; else updated += 1;
    }
    return { added, updated, removed };
  });
  const { rows: [{ total }] } = await query('SELECT count(*)::int AS total FROM mailboxes WHERE user_id = $1', [client.id]);
  const domainSync = await domainsFromMailboxes(client.id, list, orderId);
  await prewarmed.syncSold().catch((err) => console.warn('[prewarmed] sold sync:', err.message));
  const admins = list.filter((m) => m.is_admin).length;
  await audit.record(req.user, 'added', `${list.length} mailbox login${list.length === 1 ? '' : 's'} for ${client.company || client.name || client.email} <${client.email}>`,
    [{ field: 'Uploaded', from: '', to: `${result.added} new, ${result.updated} updated${result.removed ? `, ${result.removed} removed` : ''}${admins ? `, ${admins} admin` : ''}` }],
    { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  let notified = false;
  if (req.body.notify === true && (result.added || result.updated)) {
    await billing.notify(client, 'Your mailboxes are ready',
      `Your mailbox logins are ready: ${total} mailbox${total === 1 ? '' : 'es'}. Open the Mailboxes page in your portal to see each email and password.`,
      { paymentNote: false });
    notified = Boolean(client.password_set);
  }
  res.json({ ...result, total, notified, domains: domainSync });
}));

// The domains of uploaded mailboxes go on the client's Domains list, with
// the mailbox type most of that domain's mailboxes have, then get a DNS check.
async function domainsFromMailboxes(userId, list, orderId) {
  const byDomain = new Map();
  for (const m of list) {
    const d = dnscheck.clean(m.email.split('@')[1]);
    if (!d) continue;
    const e = byDomain.get(d) || { counts: {} };
    if (m.inbox_type) e.counts[m.inbox_type] = (e.counts[m.inbox_type] || 0) + 1;
    byDomain.set(d, e);
  }
  const ids = [];
  let added = 0;
  for (const [domain, { counts }] of byDomain) {
    const type = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    const { rows: [row] } = await query(
      `INSERT INTO domains (user_id, order_id, domain, inbox_type) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, domain) DO UPDATE SET inbox_type = COALESCE(EXCLUDED.inbox_type, domains.inbox_type),
         order_id = COALESCE(EXCLUDED.order_id, domains.order_id)
       RETURNING id, (xmax = 0) AS inserted`, [userId, orderId, domain, type ? type[0] : null]);
    ids.push(row.id);
    if (row.inserted) added += 1;
  }
  // A big upload doesn't wait for every DNS lookup; the Domains page shows "Checking" meanwhile.
  if (ids.length > 30) checkDomains(ids).catch((err) => console.error('Domain check failed:', err));
  else await checkDomains(ids);
  return { total: ids.length, added };
}

shared.get('/clients/:id/mailboxes.csv', asyncRoute(async (req, res) => {
  const client = await assertClient(req, req.params.id);
  const { rows } = await query(MAILBOX_ROWS, [client.id]);
  res.attachment(`mailboxes-${client.email.split('@')[0]}.csv`).type('text/csv').send(mailboxCsv(rows));
}));

shared.get('/mailboxes/:id/password', asyncRoute(async (req, res) => {
  const m = await assertMailbox(req, req.params.id);
  res.json({ password: onboarding.decrypt(m.password) });
}));

shared.patch('/mailboxes/:id', asyncRoute(async (req, res) => {
  const m = await assertMailbox(req, req.params.id);
  if (typeof req.body.is_admin === 'boolean') await query('UPDATE mailboxes SET is_admin = $2, updated_at = now() WHERE id = $1', [m.id, req.body.is_admin]);
  if (req.body.inbox_type !== undefined) {
    const type = req.body.inbox_type ? matchType(req.body.inbox_type, await domainTypes()) : null;
    if (req.body.inbox_type && !type) throw new HttpError(400, 'Choose a mailbox type');
    await query('UPDATE mailboxes SET inbox_type = $2, updated_at = now() WHERE id = $1', [m.id, type]);
  }
  if (typeof req.body.password === 'string') {
    const pw = req.body.password.trim();
    if (!pw) throw new HttpError(400, 'Enter a password');
    await query('UPDATE mailboxes SET password = $2, updated_at = now() WHERE id = $1', [m.id, onboarding.encrypt(pw.slice(0, 500))]);
  }
  res.json({ ok: true });
}));

// ---- 2-Step Verification codes. The secret is stored encrypted and never
// leaves the server; clients get the current code of their OWN mailboxes only.
const sealTotp = (cfg) => onboarding.encrypt(JSON.stringify(cfg));
const openTotp = (buf) => { try { return buf ? JSON.parse(onboarding.decrypt(buf)) : null; } catch { return null; } };
const codeHits = new Map(); // user id -> recent code requests, to stop scraping
function codeLimit(req) {
  const now = Date.now();
  const hits = (codeHits.get(req.user.id) || []).filter((t) => now - t < 60000);
  if (hits.length >= 240) throw new HttpError(429, 'Too many code requests. Wait a minute and try again.');
  hits.push(now);
  codeHits.set(req.user.id, hits);
  if (codeHits.size > 5000) codeHits.clear();
}
function codeOf(m) {
  if (m.batch_status === 'cancelled') throw new HttpError(403, 'This mailbox\'s batch is cancelled, so its 2FA codes are no longer shown');
  const cfg = openTotp(m.totp_secret);
  if (!cfg) throw new HttpError(404, '2-Step Verification isn\'t set up for this mailbox');
  return { email: m.email, ...totp.current(cfg) };
}
signin.setCodeLookup(async (email) => {
  let { rows: [m] } = await query('SELECT totp_secret FROM mailboxes WHERE lower(email) = lower($1) AND totp_secret IS NOT NULL ORDER BY totp_set_at DESC NULLS LAST LIMIT 1', [email]);
  // Pre-warmed stock signs in with its own key (sequencer connect from the admin panel).
  if (!m) ({ rows: [m] } = await query('SELECT totp_secret FROM prewarmed WHERE lower(email) = lower($1) AND totp_secret IS NOT NULL', [email]));
  const cfg = m && openTotp(m.totp_secret);
  return cfg ? totp.current(cfg) : null;
});

shared.get('/mailboxes/:id/code', asyncRoute(async (req, res) => {
  codeLimit(req);
  const m = await assertMailbox(req, req.params.id);
  res.set('Cache-Control', 'no-store').json(codeOf({ ...m, batch_status: null })); // the team always can
}));

// Attach (key / otpauth link) or remove (empty) one mailbox's authenticator.
shared.put('/mailboxes/:id/totp', asyncRoute(async (req, res) => {
  const m = await assertMailbox(req, req.params.id);
  const raw = String(req.body.key || '').trim();
  if (!raw) {
    await query('UPDATE mailboxes SET totp_secret = NULL, totp_set_at = NULL, updated_at = now() WHERE id = $1', [m.id]);
    await audit.record(req.user, 'updated', `2FA for ${m.email}`, [{ field: '2-Step Verification', from: m.totp_secret ? 'On' : 'Off', to: 'Removed' }],
      { recipients: await activityRecipients(), appUrl: baseUrl(req) });
    return res.json({ ok: true, has_2fa: false });
  }
  const one = totp.parseOne(raw);
  if (!one) throw new HttpError(400, 'That isn\'t an authenticator setup key. Paste the key Google shows under "Can\'t scan it?" (32 letters and digits), or an otpauth:// link');
  if (one.email && one.email !== m.email.toLowerCase()) throw new HttpError(400, `That link is for ${one.email}, not ${m.email}`);
  await query('UPDATE mailboxes SET totp_secret = $2, totp_set_at = now(), updated_at = now() WHERE id = $1', [m.id, sealTotp(one.cfg)]);
  await audit.record(req.user, 'updated', `2FA for ${m.email}`, [{ field: '2-Step Verification', from: m.totp_secret ? 'On' : 'Off', to: m.totp_secret ? 'Key replaced' : 'On' }],
    { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  res.json({ ok: true, has_2fa: true, ...totp.current(one.cfg) });
}));

// Bulk: "email, key" lines, otpauth:// links or Google Authenticator export
// links (from its "Transfer accounts" QR codes), matched by email to the
// mailboxes of one client, or (clientId null) of every client this person can see.
async function importTotp(req, clientId) {
  const text = String(req.body.text || '');
  if (text.length > 2000000) throw new HttpError(400, 'That\'s too much at once. Split it up.');
  const { items, bad } = totp.parseBulk(text);
  if (!items.length) throw new HttpError(400, bad.length ? `Nothing usable. Couldn't read: ${bad.slice(0, 3).join(' · ')}` : 'Paste at least one key');
  const { rows: own } = clientId
    ? await query('SELECT m.id, lower(m.email) AS email, m.user_id FROM mailboxes m WHERE m.user_id = $1', [clientId])
    : await query(`SELECT m.id, lower(m.email) AS email, m.user_id FROM mailboxes m JOIN users u ON u.id = m.user_id
        WHERE u.role = 'client' AND lower(m.email) = ANY($1) AND ${clientScope(req)}`, [items.map((i) => i.email)]);
  const byEmail = new Map();
  for (const r of own) byEmail.set(r.email, [...(byEmail.get(r.email) || []), r]);
  const done = new Set();
  const clients = new Set();
  const unknown = [];
  await inTransaction(async (db) => {
    for (const it of items) {
      const list = byEmail.get(it.email);
      if (!list) { unknown.push(it.email); continue; }
      for (const r of list) {
        await db.query('UPDATE mailboxes SET totp_secret = $2, totp_set_at = now(), updated_at = now() WHERE id = $1', [r.id, sealTotp(it.cfg)]);
        clients.add(r.user_id);
      }
      done.add(it.email);
    }
  });
  if (done.size) {
    await audit.record(req.user, 'updated', `2FA for ${done.size} mailbox${done.size === 1 ? '' : 'es'}`,
      [{ field: '2-Step Verification', from: '', to: [...done].slice(0, 10).join(', ') + (done.size > 10 ? ` +${done.size - 10} more` : '') }],
      { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  }
  return { updated: done.size, clients: clients.size, unknown: [...new Set(unknown)], bad };
}
shared.post('/clients/:id/totp', asyncRoute(async (req, res) => {
  const client = await assertClient(req, req.params.id);
  res.json(await importTotp(req, client.id));
}));
shared.post('/totp-import', asyncRoute(async (req, res) => res.json(await importTotp(req, null))));

shared.delete('/mailboxes/:id', asyncRoute(async (req, res) => {
  const m = await assertMailbox(req, req.params.id);
  await query('DELETE FROM mailboxes WHERE id = $1', [m.id]);
  res.json({ ok: true });
}));

shared.delete('/clients/:id/mailboxes', asyncRoute(async (req, res) => {
  const client = await assertClient(req, req.params.id);
  const { rowCount } = await query('DELETE FROM mailboxes WHERE user_id = $1', [client.id]);
  await audit.record(req.user, 'deleted', `all ${rowCount} mailbox logins for ${client.company || client.name || client.email} <${client.email}>`, [],
    { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  res.json({ ok: true, removed: rowCount });
}));

// ---- Domains: a client's sending domains, the mailbox type each is on, and
// an automatic DNS check (MX/SPF/DMARC/DKIM) when added and once a day.

// Gmail health columns (from the last Postmaster sync) for any list joined
// with postmaster_domains pd.
const PM_COLS = 'pd.level AS pm_level, pd.state AS pm_state, pd.spam_now AS pm_spam, pd.spam7 AS pm_spam7, pd.last_day::text AS pm_day';
const DOMAIN_LIST = `SELECT ${PM_COLS}, d.id, d.domain, d.inbox_type, p.label AS inbox_label, d.order_id, o.batch_name, d.dns, d.dns_status, d.dns_checked_at, d.created_at,
    d.cf_status, d.cf_nameservers, d.cf_error, d.cf_checked_at, d.ns_status, d.ns_error, d.ns_updated_at, d.added_by_client,
    d.registrar_account_id, h.provider AS host_provider, h.label AS host_label,
    (SELECT count(*) FROM mailboxes m WHERE m.user_id = d.user_id AND m.email LIKE '%@' || d.domain)::int AS mailbox_count,
    (SELECT min(m.created_on) FROM mailboxes m WHERE m.user_id = d.user_id AND m.email LIKE '%@' || d.domain) AS created_on
  FROM domains d LEFT JOIN pricing p ON p.inbox_type = d.inbox_type LEFT JOIN orders o ON o.id = d.order_id
  LEFT JOIN registrar_accounts h ON h.id = d.registrar_account_id
  LEFT JOIN postmaster_domains pd ON pd.domain = lower(d.domain)
  WHERE d.user_id = $1 ORDER BY d.domain`;

// Checks these domains' DNS (a few at a time). A domain with no mailbox type
// yet gets one from what its MX records point to.
async function checkDomains(ids) {
  if (!ids.length) return;
  const { rows } = await query('SELECT d.id, d.domain, d.inbox_type, p.label FROM domains d LEFT JOIN pricing p ON p.inbox_type = d.inbox_type WHERE d.id = ANY($1)', [ids]);
  const { rows: types } = await query("SELECT inbox_type, label FROM pricing WHERE active AND inbox_type <> 'other' ORDER BY sort_order");
  const work = [...rows];
  await Promise.all(Array.from({ length: Math.min(6, work.length) }, async () => {
    for (let d = work.shift(); d; d = work.shift()) {
      const expected = d.inbox_type ? dnscheck.providerOf(d) : null;
      const result = await dnscheck.check(d.domain, expected);
      let type = d.inbox_type;
      if (!type && dnscheck.PROVIDERS[result.detected]) {
        // The plainest type on that provider (Google Workspace, not "Google Pre Warmed").
        const match = types.filter((t) => dnscheck.providerOf(t) === result.detected).sort((a, b) => a.label.length - b.label.length)[0];
        if (match) type = match.inbox_type;
      }
      const final = type && type !== d.inbox_type ? await dnscheck.check(d.domain, dnscheck.providerOf(types.find((t) => t.inbox_type === type))) : result;
      await query('UPDATE domains SET dns = $2, dns_status = $3, dns_checked_at = now(), inbox_type = $4 WHERE id = $1',
        [d.id, final, final.status, type]);
    }
  }));
}

// Adds the domains written on batches (orders.domains) that aren't listed yet.
// Returns the new domain ids.
async function importBatchDomains(where, params) {
  const { rows: orders } = await query(`SELECT id, user_id, inbox_type, domains FROM orders WHERE status <> 'cancelled' AND ${where}`, params);
  const ids = [];
  for (const o of orders) {
    const raw = [...new Set(String(o.domains || '').split(/[\s,;]+/).map(dnscheck.clean).filter(Boolean))];
    const names = [...new Set((await Promise.all(raw.map(dnscheck.splitGlued))).flat())];
    for (const name of names) {
      const { rows: [d] } = await query(
        `INSERT INTO domains (user_id, order_id, domain, inbox_type) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, domain) DO NOTHING RETURNING id`, [o.user_id, o.id, name, o.inbox_type === 'other' ? null : o.inbox_type]);
      if (d) ids.push(d.id);
    }
  }
  return ids;
}
// After a batch is added or its domains change: list them and check their DNS.
function syncBatchDomains(orderId) {
  importBatchDomains('id = $1', [orderId]).then(checkDomains).catch((err) => console.error('Domain sync failed:', err));
}

async function domainTypes() {
  return (await query("SELECT inbox_type, label FROM pricing WHERE inbox_type <> 'other' ORDER BY sort_order")).rows;
}
async function assertDomain(req, id) {
  const { rows: [d] } = await query('SELECT * FROM domains WHERE id = $1', [Number(id) || 0]);
  if (!d) throw new HttpError(404, 'Domain not found');
  await assertClient(req, d.user_id);
  return d;
}

shared.get('/clients/:id/domains', asyncRoute(async (req, res) => {
  const client = await assertClient(req, req.params.id);
  const [{ rows }, { rows: batches }, types] = await Promise.all([
    query(DOMAIN_LIST, [client.id]),
    query(`SELECT o.id, o.batch_name, o.quantity, o.status, o.inbox_type, p.label FROM orders o JOIN pricing p ON p.inbox_type = o.inbox_type
            WHERE o.user_id = $1 ORDER BY o.created_at DESC`, [client.id]),
    domainTypes(),
  ]);
  res.json({ client: { id: client.id, email: client.email, name: client.name, company: client.company }, domains: rows, batches, types });
}));

// Adds domains: one per line, optionally "domain, mailbox type". The type is
// the line's, else the form's, else the chosen batch's, else detected from DNS.
shared.post('/clients/:id/domains', asyncRoute(async (req, res) => {
  const client = await assertClient(req, req.params.id);
  const types = await domainTypes();
  const typeOf = (s) => matchType(s, types);
  const orderId = req.body.order_id ? Number(req.body.order_id) : null;
  let batchType = null;
  if (orderId) {
    const { rows: [o] } = await query('SELECT inbox_type FROM orders WHERE id = $1 AND user_id = $2', [orderId, client.id]);
    if (!o) throw new HttpError(400, 'That batch isn\'t this client\'s');
    batchType = o.inbox_type === 'other' ? null : o.inbox_type;
  }
  const formType = req.body.inbox_type && req.body.inbox_type !== 'auto' ? typeOf(req.body.inbox_type) : null;
  if (req.body.inbox_type && req.body.inbox_type !== 'auto' && !formType) throw new HttpError(400, 'Choose a mailbox type');
  const entries = new Map();
  const bad = [];
  String(req.body.text || '').split(/\r?\n/).forEach((line) => {
    const parts = line.split(/[,;\t]/).map((p) => p.trim()).filter(Boolean);
    if (!parts.length || /^domain/i.test(parts[0])) return;
    // "a.com b.com" on one line, or "a.com, Google Workspace".
    const second = parts[1] && !dnscheck.clean(parts[1]) ? typeOf(parts[1]) : undefined;
    if (parts[1] && !dnscheck.clean(parts[1]) && !second) { bad.push(`"${parts[1]}" isn't a mailbox type`); return; }
    const names = second !== undefined ? [parts[0]] : parts.flatMap((p) => p.split(/\s+/));
    if (names.some((raw) => !dnscheck.clean(raw))) { bad.push(`"${line.trim()}"`); return; }
    names.forEach((raw) => entries.set(dnscheck.clean(raw), second || formType || batchType || null));
  });
  if (bad.length) throw new HttpError(400, `Not valid: ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ` and ${bad.length - 5} more` : ''}`);
  for (const [name, type] of [...entries]) {
    const parts = await dnscheck.splitGlued(name);
    if (parts.length > 1) { entries.delete(name); parts.forEach((p) => entries.set(p, type)); }
  }
  if (!entries.size) throw new HttpError(400, 'Enter at least one domain');
  if (entries.size > 300) throw new HttpError(400, 'Add at most 300 domains at a time');
  const ids = [];
  let added = 0;
  for (const [domain, type] of entries) {
    const { rows: [d] } = await query(
      `INSERT INTO domains (user_id, order_id, domain, inbox_type) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, domain) DO UPDATE SET inbox_type = COALESCE($5, domains.inbox_type), order_id = COALESCE(EXCLUDED.order_id, domains.order_id)
       RETURNING id, (xmax = 0) AS inserted`, [client.id, orderId, domain, type, type]);
    ids.push(d.id);
    if (d.inserted) added += 1;
  }
  await checkDomains(ids);
  await audit.record(req.user, 'added', `${entries.size} domain${entries.size === 1 ? '' : 's'} for ${client.company || client.name || client.email} <${client.email}>`,
    [{ field: 'Domains', from: '', to: [...entries.keys()].join('\n') }], { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  const { rows: checked } = await query('SELECT dns_status, count(*)::int AS n FROM domains WHERE id = ANY($1) GROUP BY dns_status', [ids]);
  res.json({ added, updated: entries.size - added, status: Object.fromEntries(checked.map((r) => [r.dns_status, r.n])) });
}));

shared.post('/clients/:id/domains/import', asyncRoute(async (req, res) => {
  const client = await assertClient(req, req.params.id);
  const ids = await importBatchDomains('user_id = $1', [client.id]);
  await checkDomains(ids);
  res.json({ added: ids.length });
}));

shared.post('/clients/:id/domains/check', asyncRoute(async (req, res) => {
  const client = await assertClient(req, req.params.id);
  const { rows } = await query('SELECT id FROM domains WHERE user_id = $1', [client.id]);
  await checkDomains(rows.map((r) => r.id));
  res.json({ checked: rows.length });
}));

shared.post('/domains/:id/check', asyncRoute(async (req, res) => {
  const d = await assertDomain(req, req.params.id);
  await checkDomains([d.id]);
  res.json({ ok: true });
}));

shared.patch('/domains/:id', asyncRoute(async (req, res) => {
  const d = await assertDomain(req, req.params.id);
  if (req.body.inbox_type !== undefined) {
    const types = await domainTypes();
    const type = req.body.inbox_type ? (types.find((t) => t.inbox_type === req.body.inbox_type) || {}).inbox_type : null;
    if (req.body.inbox_type && !type) throw new HttpError(400, 'Choose a mailbox type');
    await query('UPDATE domains SET inbox_type = $2 WHERE id = $1', [d.id, type]);
  }
  if (req.body.order_id !== undefined) {
    const orderId = req.body.order_id ? Number(req.body.order_id) : null;
    if (orderId) {
      const { rows: [o] } = await query('SELECT id FROM orders WHERE id = $1 AND user_id = $2', [orderId, d.user_id]);
      if (!o) throw new HttpError(400, 'That batch isn\'t this client\'s');
    }
    await query('UPDATE domains SET order_id = $2 WHERE id = $1', [d.id, orderId]);
  }
  // The DNS expectations depend on the mailbox type.
  await checkDomains([d.id]);
  res.json({ ok: true });
}));

shared.delete('/domains/:id', asyncRoute(async (req, res) => {
  const d = await assertDomain(req, req.params.id);
  await query('DELETE FROM domains WHERE id = $1', [d.id]);
  res.json({ ok: true });
}));

app.get('/api/domains', auth, (req, res, next) => (req.user.role === 'client' ? next() : next(new HttpError(403, 'Clients only'))), asyncRoute(async (req, res) => {
  const { rows } = await query(DOMAIN_LIST, [req.user.id]);
  res.json({ domains: rows });
}));

// Catch-up: the domains of mailboxes already uploaded (e.g. before uploads
// filled in Domains) that aren't listed yet, with their mailboxes' most
// common type and batch. Their DNS is checked by the next recheck.
async function domainsFromAllMailboxes() {
  const { rows } = await query(`SELECT user_id, lower(split_part(email, '@', 2)) AS domain,
      mode() WITHIN GROUP (ORDER BY inbox_type) FILTER (WHERE inbox_type IS NOT NULL) AS inbox_type,
      min(order_id) AS order_id
    FROM mailboxes GROUP BY 1, 2`);
  let added = 0;
  for (const r of rows) {
    const domain = dnscheck.clean(r.domain);
    if (!domain) continue;
    const { rowCount } = await query(
      'INSERT INTO domains (user_id, order_id, domain, inbox_type) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id, domain) DO NOTHING',
      [r.user_id, r.order_id, domain, r.inbox_type]);
    added += rowCount;
  }
  return added;
}

// Repairs domains that were two domains typed together (see dnscheck.splitGlued):
// the glued row becomes the two real domains, and the batch's text is fixed.
async function repairGluedDomains() {
  const { rows } = await query("SELECT * FROM domains WHERE dns_status = 'error'");
  let fixed = 0;
  for (const d of rows) {
    const parts = await dnscheck.splitGlued(d.domain);
    if (parts.length < 2) continue;
    const ids = [];
    for (const p of parts) {
      const { rows: [n] } = await query(
        `INSERT INTO domains (user_id, order_id, domain, inbox_type) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, domain) DO UPDATE SET order_id = COALESCE(domains.order_id, EXCLUDED.order_id),
           inbox_type = COALESCE(domains.inbox_type, EXCLUDED.inbox_type) RETURNING id`, [d.user_id, d.order_id, p, d.inbox_type]);
      ids.push(n.id);
    }
    await query('DELETE FROM domains WHERE id = $1', [d.id]);
    if (d.order_id) await query('UPDATE orders SET domains = replace(domains, $2, $3) WHERE id = $1', [d.order_id, d.domain, parts.join('\n')]);
    await checkDomains(ids);
    console.log(`Domains: split "${d.domain}" into ${parts.join(' + ')}`);
    fixed += 1;
  }
  return fixed;
}

// Once a day per domain (checked hourly, a few at a time).
async function recheckDomains() {
  try {
    const { rows } = await query(
      "SELECT id FROM domains WHERE dns_checked_at IS NULL OR dns_checked_at < now() - interval '24 hours' ORDER BY dns_checked_at NULLS FIRST LIMIT 60");
    await checkDomains(rows.map((r) => r.id));
    await refreshZones();
  } catch (err) {
    console.error('Domain DNS recheck failed:', err);
  }
}

// ---- Cloudflare: domains go onto Mithmill's Cloudflare account and their
// nameservers are switched at the client's domain host (registrar).

// Adds the domain to Cloudflare (or refreshes its zone) and, when it has a
// domain host with an API, switches the nameservers there. Never throws: the
// outcome is stored on the domain (cf_status / cf_error, ns_status / ns_error).
async function connectDomain(id) {
  const { rows: [d] } = await query(
    'SELECT d.*, h.provider, h.creds FROM domains d LEFT JOIN registrar_accounts h ON h.id = d.registrar_account_id WHERE d.id = $1', [id]);
  if (!d) return null;
  let zone;
  try {
    zone = d.cf_zone_id ? await cloudflare.getZone(d.cf_zone_id) : await cloudflare.addZone(d.domain);
  } catch (err) {
    await query("UPDATE domains SET cf_status = 'error', cf_error = $2, cf_checked_at = now() WHERE id = $1", [id, err.message.slice(0, 500)]);
    return { ok: false, error: err.message };
  }
  await query("UPDATE domains SET cf_zone_id = $2, cf_status = $3, cf_nameservers = $4, cf_error = '', cf_checked_at = now() WHERE id = $1",
    [id, zone.id, zone.status, JSON.stringify(zone.nameservers)]);
  const p = d.provider && registrars.PROVIDERS[d.provider];
  if (zone.status === 'active') {
    await query("UPDATE domains SET ns_status = 'done', ns_error = '' WHERE id = $1", [id]);
  } else if (!p || p.manual) {
    await query("UPDATE domains SET ns_status = 'manual', ns_error = '' WHERE id = $1", [id]);
  } else if (d.ns_status !== 'updated') {
    try {
      await p.setNameservers(JSON.parse(onboarding.decrypt(d.creds)), d.domain, zone.nameservers);
      await query("UPDATE domains SET ns_status = 'updated', ns_error = '', ns_updated_at = now() WHERE id = $1", [id]);
      await query('UPDATE registrar_accounts SET last_ok_at = now(), last_error = \'\' WHERE id = $1', [d.registrar_account_id]);
      await cloudflare.activationCheck(zone.id);
    } catch (err) {
      await query("UPDATE domains SET ns_status = 'failed', ns_error = $2 WHERE id = $1", [id, err.message.slice(0, 500)]);
      return { ok: false, error: err.message };
    }
  }
  return { ok: true, status: zone.status };
}

// Pending zones: is Cloudflare seeing the new nameservers yet? When one turns
// active, the client hears about it. Runs hourly with the DNS recheck.
async function refreshZones(ids) {
  const { rows } = ids
    ? await query('SELECT id, user_id, domain, cf_status FROM domains WHERE id = ANY($1) AND cf_zone_id IS NOT NULL', [ids])
    : await query("SELECT id, user_id, domain, cf_status FROM domains WHERE cf_zone_id IS NOT NULL AND cf_status <> 'active' LIMIT 100");
  for (const d of rows) {
    const before = d.cf_status;
    await connectDomain(d.id);
    const { rows: [now] } = await query('SELECT cf_status FROM domains WHERE id = $1', [d.id]);
    if (before !== 'active' && now.cf_status === 'active') {
      const { rows: [u] } = await query('SELECT id, email, name FROM users WHERE id = $1', [d.user_id]);
      await billing.notify(u, `${d.domain} is active on Cloudflare`,
        `Your domain ${d.domain} is now active: its nameservers point to our Cloudflare, so we can manage its DNS for your mailboxes.`, { paymentNote: false });
    }
  }
}

admin.get('/cloudflare', ownerOr('settings'), asyncRoute(async (req, res) => {
  const cfg = await cloudflare.config();
  res.json({ accountId: cfg.accountId, email: cfg.email, tokenSet: Boolean(cfg.token), tokenHint: registrars.mask(cfg.token) });
}));
admin.put('/cloudflare', ownerOr('settings'), asyncRoute(async (req, res) => {
  const accountId = str(req.body.account_id, 64);
  const token = str(req.body.api_token, 300).replace(/^Bearer\s+/i, '').replace(/\s+/g, '');
  const email = str(req.body.email, 200).toLowerCase();
  if (email && !isEmail(email)) throw new HttpError(400, 'Enter a valid email, or leave it empty for an API token');
  if (!/^[0-9a-f]{32}$/i.test(accountId)) throw new HttpError(400, 'The Account ID is 32 letters and numbers (Cloudflare dashboard → your account → Overview, right side)');
  const current = await cloudflare.config();
  if (!token && !current.token) throw new HttpError(400, 'Enter the API token');
  let result;
  try {
    result = await cloudflare.test({ accountId, token: token || current.token, email });
  } catch (err) {
    throw new HttpError(400, `${err.message}. Nothing was saved.`);
  }
  await cloudflare.save({ accountId, token, email });
  await audit.record(req.user, 'edited', 'Cloudflare connection', [{ field: 'Account', from: '', to: result.account }]);
  res.json({ ok: true, account: result.account });
}));
admin.post('/cloudflare/test', ownerOr('settings'), asyncRoute(async (req, res) => {
  try { res.json({ ok: true, ...(await cloudflare.test()) }); } catch (err) { throw new HttpError(400, err.message); }
}));

// Google Workspace reseller platform (automatic setup).
admin.get('/gworkspace', ownerOr('settings'), asyncRoute(async (req, res) => {
  const cfg = await gworkspace.config();
  const st = await getSettingsRaw(['gw_plusvibe_client_id', 'plusvibe_google_client_id']);
  res.json({ url: cfg.url, plan: cfg.plan, keySet: Boolean(cfg.key), keyHint: registrars.mask(cfg.key), clients: gworkspace.AUTO_CLIENTS,
    plusvibeClientId: st.gw_plusvibe_client_id || '', plusvibeFound: st.plusvibe_google_client_id || '' });
}));
admin.put('/gworkspace', ownerOr('settings'), asyncRoute(async (req, res) => {
  const url = str(req.body.url, 300).replace(/\/+$/, '');
  const key = str(req.body.api_key, 500).replace(/\s+/g, '');
  const plan = str(req.body.plan, 50) || 'business_starter';
  if (/@/.test(url) && !/^https?:\/\//i.test(url)) throw new HttpError(400, 'That\'s an email (your browser filled it in). Enter the reseller platform\'s address, like https://api.mithmill.com');
  if (!/^https?:\/\/[^\s/]+/i.test(url)) throw new HttpError(400, 'Enter the reseller platform\'s address, like https://api.mithmill.com');
  const current = await gworkspace.config();
  if (!key && !current.key) throw new HttpError(400, 'Enter the API key');
  let me;
  try {
    me = await gworkspace.test({ url, key: key || current.key, plan });
  } catch (err) {
    throw new HttpError(400, `${err.message}. Nothing was saved.`);
  }
  await gworkspace.save({ url, key, plan });
  await audit.record(req.user, 'edited', 'Google Workspace automation', [{ field: 'Platform', from: current.url, to: url }]);
  gworkspace.kick();
  res.json({ ok: true, name: me.name || me.company || '', ip: me.your_ip || '' });
}));
// The address(es) our server's requests come from: what the reseller
// platform must whitelist. Asked a few times, since Render can use more than one.
admin.get('/gworkspace/our-ip', ownerOr('settings'), asyncRoute(async (req, res) => {
  const ask = (u, pick) => fetch(u, { signal: AbortSignal.timeout(6000) }).then((r) => r.json()).then(pick).catch(() => null);
  const got = await Promise.all([
    ...[0, 1, 2].map(() => ask('https://api.ipify.org?format=json', (j) => j.ip)),
    ask('https://api64.ipify.org?format=json', (j) => j.ip),
  ]);
  const ips = [...new Set(got.filter(Boolean))];
  if (!ips.length) throw new HttpError(502, 'Couldn\'t look up our server\'s IP right now. Try again in a minute');
  res.json({ ips });
}));
admin.post('/gworkspace/test', ownerOr('settings'), asyncRoute(async (req, res) => {
  try {
    const me = await gworkspace.test();
    res.json({ ok: true, name: me.name || me.company || '', ip: me.your_ip || '' });
  } catch (err) { throw new HttpError(400, err.message); }
}));
admin.get('/gw-setups', asyncRoute(async (req, res) => {
  if (req.query.source === 'import') {
    const { rows } = await query(`SELECT g.*, u.name AS client_name, u.company AS client_company, u.email AS client_email
      FROM gw_setups g JOIN users u ON u.id = g.user_id WHERE g.source = 'import' ORDER BY g.id DESC LIMIT 200`);
    return res.json(rows.map((r) => ({ ...gworkspace.publicSetup(r), client: r.client_company || r.client_name || r.client_email })));
  }
  const { rows } = await query('SELECT * FROM gw_setups WHERE order_id = $1 ORDER BY id', [Number(req.query.order_id) || 0]);
  res.json(rows.map(gworkspace.publicSetup));
}));
// An existing Workspace (created elsewhere or the client's own tenant): users from
// a CSV, and the steps still to do. Runs in its Admin console, no reseller platform.
admin.get('/gw-import/clients', ownerOr('settings'), asyncRoute(async (req, res) => {
  const { rows } = await query("SELECT id, name, company, email FROM users WHERE role = 'client' ORDER BY lower(COALESCE(NULLIF(company, ''), name, email))");
  res.json(rows);
}));
admin.post('/gw-import', ownerOr('settings'), asyncRoute(async (req, res) => {
  const userId = Number(req.body.user_id) || 0;
  const { rows: [client] } = await query("SELECT id, name, company FROM users WHERE id = $1 AND role = 'client'", [userId]);
  if (!client) throw new HttpError(400, 'Choose the client');
  const pending = Array.isArray(req.body.pending) ? req.body.pending.map(String) : [];
  const csv = String(req.body.csv || '');
  if (csv.length > 2e6) throw new HttpError(400, 'The CSV is too big (2 MB at most)');
  let domains;
  try { domains = await gworkspace.validateImport(userId, csv, pending); } catch (err) { throw new HttpError(400, err.message); }
  const ids = await gworkspace.createImport(userId, domains);
  const users = domains.reduce((n, d) => n + d.users.length, 0);
  await audit.record(req.user, 'created', `Workspace import for ${client.company || client.name}: ${domains.map((d) => d.domain).join(', ')} (${users} users; to do: ${pending.join(', ') || 'nothing'})`, []);
  res.json({ ok: true, setups: ids.length, domains: domains.map((d) => d.domain), users });
}));
admin.post('/gw-setups/:id/code', asyncRoute(async (req, res) => {
  try {
    await gworkspace.setCode(Number(req.params.id) || 0, req.body.code);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  await audit.record(req.user, 'edited', `Workspace setup #${req.params.id}: verification code added by hand`, []);
  res.json({ ok: true });
}));
admin.post('/gw-setups/:id/retry', asyncRoute(async (req, res) => {
  if (!(await gworkspace.retry(Number(req.params.id) || 0))) throw new HttpError(400, 'Only a failed setup can be retried');
  await audit.record(req.user, 'retried', `Workspace setup #${req.params.id}`, []);
  res.json({ ok: true });
}));

// Owner / team: add a client's domain to Cloudflare (with its domain host, if any).
shared.post('/domains/:id/cloudflare', asyncRoute(async (req, res) => {
  const d = await assertDomain(req, req.params.id);
  const r = await connectDomain(d.id);
  res.json(r);
}));

// ---- The client's domain hosts and their own domains.
const clientOnly = (req, res, next) => (req.user.role === 'client' ? next() : next(new HttpError(403, 'Clients only')));
const HOST_LIST = `SELECT h.id, h.provider, h.label, h.hint, h.last_ok_at, h.last_error, h.created_at,
    (SELECT count(*) FROM domains d WHERE d.registrar_account_id = h.id)::int AS domain_count
  FROM registrar_accounts h WHERE h.user_id = $1 ORDER BY h.created_at`;

app.get('/api/domain-hosts', auth, clientOnly, asyncRoute(async (req, res) => {
  const [{ rows }, cfg] = await Promise.all([query(HOST_LIST, [req.user.id]), cloudflare.config()]);
  let ip = '';
  try { ip = await registrars.myIp(); } catch { ip = ''; }
  res.json({ hosts: rows, providers: registrars.publicList(), cloudflareReady: Boolean(cfg.accountId && cfg.token), serverIp: ip });
}));

app.post('/api/domain-hosts', auth, clientOnly, asyncRoute(async (req, res) => {
  const provider = str(req.body.provider, 30);
  let creds;
  try {
    creds = registrars.cleanCreds(provider, req.body.creds);
    await registrars.PROVIDERS[provider].test(creds);
  } catch (err) {
    throw new HttpError(400, err instanceof registrars.HostError ? `${err.message}. Check the keys and try again.` : err.message);
  }
  const p = registrars.PROVIDERS[provider];
  const secret = p.fields.find((f) => f.secret) || p.fields[0];
  const label = str(req.body.label, 100) || (p.manual ? creds.host_name || 'Other host' : p.name);
  const { rows: [h] } = await query(
    'INSERT INTO registrar_accounts (user_id, provider, label, creds, hint, last_ok_at) VALUES ($1, $2, $3, $4, $5, now()) RETURNING id',
    [req.user.id, provider, label, onboarding.encrypt(JSON.stringify(creds)), p.manual ? '' : registrars.mask(creds[secret.key])]);
  res.status(201).json({ id: h.id });
}));

app.delete('/api/domain-hosts/:id', auth, clientOnly, asyncRoute(async (req, res) => {
  const { rowCount } = await query('DELETE FROM registrar_accounts WHERE id = $1 AND user_id = $2', [Number(req.params.id) || 0, req.user.id]);
  if (!rowCount) throw new HttpError(404, 'Domain host not found');
  res.json({ ok: true });
}));

// The client adds domains (one per line) from one of their domain hosts:
// each goes onto Cloudflare and its nameservers are switched.
app.post('/api/domains', auth, clientOnly, asyncRoute(async (req, res) => {
  const hostId = Number(req.body.host_id) || 0;
  const { rows: [host] } = await query('SELECT id FROM registrar_accounts WHERE id = $1 AND user_id = $2', [hostId, req.user.id]);
  if (!host) throw new HttpError(400, 'Choose the domain host these domains are registered at');
  const cfg = await cloudflare.config();
  if (!cfg.accountId || !cfg.token) throw new HttpError(503, 'Adding domains isn\'t available yet. Please contact us.');
  const names = [];
  const bad = [];
  for (const raw of String(req.body.text || '').split(/[\s,;]+/).filter(Boolean)) {
    const d = dnscheck.clean(raw);
    if (!d) { bad.push(raw); continue; }
    for (const part of await dnscheck.splitGlued(d)) if (!names.includes(part)) names.push(part);
  }
  if (bad.length) throw new HttpError(400, `Not valid domains: ${bad.slice(0, 5).join(', ')}`);
  if (!names.length) throw new HttpError(400, 'Enter at least one domain');
  if (names.length > 100) throw new HttpError(400, 'Add at most 100 domains at a time');
  const ids = [];
  for (const name of names) {
    const { rows: [d] } = await query(
      `INSERT INTO domains (user_id, domain, registrar_account_id, added_by_client) VALUES ($1, $2, $3, true)
       ON CONFLICT (user_id, domain) DO UPDATE SET registrar_account_id = EXCLUDED.registrar_account_id,
         ns_status = CASE WHEN domains.ns_status = 'failed' THEN NULL ELSE domains.ns_status END
       RETURNING id`, [req.user.id, name, host.id]);
    ids.push(d.id);
  }
  const results = [];
  for (const id of ids) results.push(await connectDomain(id));
  checkDomains(ids).catch((err) => console.error('Domain check failed:', err));
  await audit.record(req.user, 'added', `${names.length} domain${names.length === 1 ? '' : 's'} (client, to Cloudflare)`,
    [{ field: 'Domains', from: '', to: names.join('\n') }], { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  res.json({ added: names.length, ok: results.filter((r) => r && r.ok).length, failed: results.filter((r) => r && !r.ok).length });
}));

const clientDomain = async (req) => {
  const { rows: [d] } = await query('SELECT * FROM domains WHERE id = $1 AND user_id = $2', [Number(req.params.id) || 0, req.user.id]);
  if (!d) throw new HttpError(404, 'Domain not found');
  return d;
};
// Retry: re-adds to Cloudflare / switches the nameservers again; or just refreshes the status.
app.post('/api/domains/:id/connect', auth, clientOnly, asyncRoute(async (req, res) => {
  const d = await clientDomain(req);
  if (d.ns_status === 'failed') await query('UPDATE domains SET ns_status = NULL WHERE id = $1', [d.id]);
  if (req.body && Number(req.body.host_id)) {
    const { rows: [h] } = await query('SELECT id FROM registrar_accounts WHERE id = $1 AND user_id = $2', [Number(req.body.host_id), req.user.id]);
    if (!h) throw new HttpError(400, 'Domain host not found');
    await query('UPDATE domains SET registrar_account_id = $2, ns_status = NULL WHERE id = $1', [d.id, h.id]);
  }
  await refreshZones([d.id]);
  if (!d.cf_zone_id) await connectDomain(d.id);
  res.json({ ok: true });
}));
app.delete('/api/domains/:id', auth, clientOnly, asyncRoute(async (req, res) => {
  const d = await clientDomain(req);
  if (!d.added_by_client) throw new HttpError(403, 'This domain was added by us. Ask us if it should be removed.');
  await query('DELETE FROM domains WHERE id = $1', [d.id]);
  res.json({ ok: true });
}));

// ---- Sequencers: the client connects Instantly / Smartlead / … and their
// mailboxes are added to it in the background (connector.js).
const SEQ_LIST = `SELECT s.id, s.provider, s.label, s.hint, s.last_ok_at, s.created_at,
    (SELECT count(*) FROM mailbox_connections c WHERE c.sequencer_id = s.id AND c.status = 'connected')::int AS connected,
    (SELECT count(*) FROM mailbox_connections c WHERE c.sequencer_id = s.id AND c.status IN ('queued', 'running'))::int AS pending,
    (SELECT count(*) FROM mailbox_connections c WHERE c.sequencer_id = s.id AND c.status = 'failed')::int AS failed,
    (SELECT count(*) FROM mailbox_connections c WHERE c.sequencer_id = s.id AND c.status = 'authorize')::int AS awaiting
  FROM sequencer_accounts s WHERE s.user_id = $1 ORDER BY s.created_at`;

app.get('/api/sequencers', auth, clientOnly, asyncRoute(async (req, res) => {
  const { rows } = await query(SEQ_LIST, [req.user.id]);
  if (rows.some((r) => r.awaiting)) connector.kick(); // re-check waiting approvals (rate-limited inside)
  res.json({ sequencers: rows, providers: sequencers.publicList(req.user.email) });
}));

app.post('/api/sequencers', auth, clientOnly, asyncRoute(async (req, res) => {
  const provider = str(req.body.provider, 30);
  if (!sequencers.allowed(provider, req.user.email)) throw new HttpError(403, 'This sequencer is coming soon for your account');
  let creds;
  let tested;
  try {
    creds = sequencers.cleanCreds(provider, req.body.creds);
    tested = await sequencers.PROVIDERS[provider].test(creds);
  } catch (err) {
    throw new HttpError(400, err instanceof sequencers.SeqError ? `${err.message}. Check and try again.` : err.message);
  }
  const p = sequencers.PROVIDERS[provider];
  const secret = p.fields.find((f) => f.secret);
  const label = str(req.body.label, 100) || (tested && tested.label) || (provider === 'other' ? creds.name : p.name.replace(/ \(beta\)$/, ''));
  const { rows: [s] } = await query(
    'INSERT INTO sequencer_accounts (user_id, provider, label, creds, hint) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [req.user.id, provider, label, onboarding.encrypt(JSON.stringify(creds)), secret ? registrars.mask(creds[secret.key]) : '']);
  res.status(201).json({ id: s.id });
}));

// PlusVibe: the workspaces an API key can see, to pick one before saving.
// The key is only used for this call; it's saved (encrypted) by POST /api/sequencers.
app.post('/api/sequencers/plusvibe/workspaces', auth, clientOnly, asyncRoute(async (req, res) => {
  if (!sequencers.allowed('plusvibe', req.user.email)) throw new HttpError(403, 'PlusVibe is coming soon for your account');
  const apiKey = str(req.body.api_key, 500);
  if (!apiKey) throw new HttpError(400, 'Paste your PlusVibe API key first');
  try {
    res.json({ workspaces: await plusvibe.listWorkspaces(apiKey) });
  } catch (err) {
    console.warn(`[plusvibe] load workspaces for user ${req.user.id} failed: ${err.code || ''} ${err.status || ''} ${err.message}`);
    throw new HttpError(400, err.message);
  }
}));

// Consent-based sequencers: send the client to the sign-in link for one of
// their mailboxes (the link is stored encrypted and never put in page data).
app.get('/api/sequencers/:id/authorize/:mailboxId', auth, clientOnly, asyncRoute(async (req, res) => {
  const { rows: [c] } = await query(
    `SELECT c.consent_url FROM mailbox_connections c
       JOIN sequencer_accounts s ON s.id = c.sequencer_id AND s.user_id = $3
       JOIN mailboxes m ON m.id = c.mailbox_id AND m.user_id = $3
      WHERE c.sequencer_id = $1 AND c.mailbox_id = $2 AND c.status = 'authorize'`,
    [Number(req.params.id) || 0, Number(req.params.mailboxId) || 0, req.user.id]);
  if (!c || !c.consent_url) return res.redirect('/#/mailboxes');
  res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').redirect(onboarding.decrypt(c.consent_url));
}));

app.delete('/api/sequencers/:id', auth, clientOnly, asyncRoute(async (req, res) => {
  const { rowCount } = await query('DELETE FROM sequencer_accounts WHERE id = $1 AND user_id = $2', [Number(req.params.id) || 0, req.user.id]);
  if (!rowCount) throw new HttpError(404, 'Sequencer not found');
  res.json({ ok: true });
}));

// Connect mailboxes (all of the client's, or the chosen ones) to a sequencer.
// retry: also redo ones already connected / failed.
app.post('/api/sequencers/:id/connect', auth, clientOnly, asyncRoute(async (req, res) => {
  const { rows: [s] } = await query('SELECT * FROM sequencer_accounts WHERE id = $1 AND user_id = $2', [Number(req.params.id) || 0, req.user.id]);
  if (!s) throw new HttpError(404, 'Sequencer not found');
  if (!sequencers.PROVIDERS[s.provider] || sequencers.PROVIDERS[s.provider].csvOnly) throw new HttpError(400, 'This sequencer is CSV-only: download the CSV and import it there');
  if (!sequencers.allowed(s.provider, req.user.email)) throw new HttpError(403, 'This sequencer is coming soon for your account');
  const ids = Array.isArray(req.body.mailbox_ids) ? req.body.mailbox_ids.map(Number).filter(Boolean) : null;
  const MB = 'SELECT m.id, m.email, m.user_id, m.inbox_type, p.label AS inbox_label FROM mailboxes m LEFT JOIN pricing p ON p.inbox_type = m.inbox_type';
  const { rows } = ids
    ? await query(`${MB} WHERE m.user_id = $1 AND m.id = ANY($2)`, [req.user.id, ids])
    : await query(`${MB} WHERE m.user_id = $1 ORDER BY m.is_admin DESC, m.email`, [req.user.id]);
  if (!rows.length) throw new HttpError(400, 'No mailboxes to connect yet');
  // Automatic connection is for Microsoft mailboxes only.
  const ms = [];
  for (const m of rows) if ((await connector.providerOf(m)) === 'microsoft') ms.push(m.id);
  if (!ms.length) throw new HttpError(400, 'Automatic sequencer connection is for Microsoft mailboxes only. Select Microsoft mailboxes');
  const added = await connector.enqueue(req.user.id, s.id, ms, { retry: req.body.retry === true });
  res.json({ queued: added, skipped: ms.length - added, notMicrosoft: rows.length - ms.length });
}));

app.get('/api/sequencers/:id/export.csv', auth, clientOnly, asyncRoute(async (req, res) => {
  const { rows: [s] } = await query('SELECT label FROM sequencer_accounts WHERE id = $1 AND user_id = $2', [Number(req.params.id) || 0, req.user.id]);
  if (!s) throw new HttpError(404, 'Sequencer not found');
  const { rows } = await query(
    `SELECT m.email, m.password, m.inbox_type, p.label AS inbox_label FROM mailboxes m LEFT JOIN pricing p ON p.inbox_type = m.inbox_type
      WHERE m.user_id = $1 ORDER BY m.is_admin DESC, m.email`, [req.user.id]);
  const lines = rows.map((m) => sequencers.csvRow({
    email: m.email, password: onboarding.decrypt(m.password), provider: dnscheck.providerOf({ inbox_type: m.inbox_type, label: m.inbox_label }),
  }));
  res.attachment(`mailboxes-for-${s.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.csv`).type('text/csv').send(mailboxes.toCsv([sequencers.CSV_HEADER, ...lines]));
}));

// ---- Mithmill's own sequencers (admin panel), for the Pre-warmed stock.
// Owned by whoever on the team added them; the whole team uses them.
const ADMIN_SEQ_LIST = `SELECT s.id, s.provider, s.label, s.hint, s.last_ok_at, s.created_at, COALESCE(NULLIF(u.name, ''), u.email) AS added_by,
    (SELECT count(*) FROM prewarmed_connections c WHERE c.sequencer_id = s.id AND c.status = 'connected')::int AS connected,
    (SELECT count(*) FROM prewarmed_connections c WHERE c.sequencer_id = s.id AND c.status IN ('queued', 'running'))::int AS pending,
    (SELECT count(*) FROM prewarmed_connections c WHERE c.sequencer_id = s.id AND c.status = 'failed')::int AS failed,
    (SELECT count(*) FROM prewarmed_connections c WHERE c.sequencer_id = s.id AND c.status = 'authorize')::int AS awaiting
  FROM sequencer_accounts s JOIN users u ON u.id = s.user_id WHERE u.role IN ('admin', 'staff') ORDER BY s.created_at`;
const adminSeq = async (id) => (await query(
  "SELECT s.* FROM sequencer_accounts s JOIN users u ON u.id = s.user_id WHERE s.id = $1 AND u.role IN ('admin', 'staff')", [Number(id) || 0])).rows[0];
admin.get('/sequencers', asyncRoute(async (req, res) => {
  const { rows } = await query(ADMIN_SEQ_LIST);
  if (rows.some((r) => r.awaiting)) connector.kick();
  res.json({ sequencers: rows, providers: sequencers.publicList(null).map((p) => ({ ...p, comingSoon: false })) });
}));
admin.post('/sequencers', audited('added', 'sequencer', (req, body) => (body ? body.id : null), async (req, res) => {
  const provider = str(req.body.provider, 30);
  if (!sequencers.PROVIDERS[provider]) throw new HttpError(400, 'Choose a sequencer');
  let creds;
  let tested;
  try {
    creds = sequencers.cleanCreds(provider, req.body.creds);
    tested = await sequencers.PROVIDERS[provider].test(creds);
  } catch (err) {
    throw new HttpError(400, err instanceof sequencers.SeqError ? `${err.message}. Check and try again.` : err.message);
  }
  const p = sequencers.PROVIDERS[provider];
  const secret = p.fields.find((f) => f.secret);
  const label = str(req.body.label, 100) || (tested && tested.label) || (provider === 'other' ? creds.name : p.name.replace(/ \(beta\)$/, ''));
  const { rows: [row] } = await query(
    'INSERT INTO sequencer_accounts (user_id, provider, label, creds, hint) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [req.user.id, provider, label, onboarding.encrypt(JSON.stringify(creds)), secret ? registrars.mask(creds[secret.key]) : '']);
  res.status(201).json({ id: row.id });
}));
admin.post('/sequencers/plusvibe/workspaces', asyncRoute(async (req, res) => {
  const apiKey = str(req.body.api_key, 500);
  if (!apiKey) throw new HttpError(400, 'Paste the PlusVibe API key first');
  try { res.json({ workspaces: await plusvibe.listWorkspaces(apiKey) }); } catch (err) { throw new HttpError(400, err.message); }
}));
admin.delete('/sequencers/:id', audited('deleted', 'sequencer', byParam, async (req, res) => {
  const s = await adminSeq(req.params.id);
  if (!s) throw new HttpError(404, 'Sequencer not found');
  await query('DELETE FROM sequencer_accounts WHERE id = $1', [s.id]);
  res.json({ ok: true });
}));
// Connect ticked pre-warmed inboxes (Google or Microsoft) to one of our sequencers.
admin.post('/prewarmed/connect', asyncRoute(async (req, res) => {
  const s = await adminSeq(req.body.sequencer_id);
  if (!s) throw new HttpError(404, 'Sequencer not found');
  if (!sequencers.PROVIDERS[s.provider] || sequencers.PROVIDERS[s.provider].csvOnly) throw new HttpError(400, 'This sequencer is CSV-only');
  const ids = (Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []).slice(0, 2000);
  if (!ids.length) throw new HttpError(400, 'Select the inboxes');
  const { rows } = await query('SELECT id FROM prewarmed WHERE id = ANY($1)', [ids]);
  const added = await connector.enqueuePrewarmed(req.user.id, s.id, rows.map((x) => x.id), { retry: req.body.retry === true });
  await audit.record(req.user, 'sent', `${added} pre-warmed inbox(es) to connect to ${s.label}`, []);
  res.json({ queued: added, skipped: rows.length - added });
}));
// Retry every failed pre-warmed connection (optionally for one sequencer).
admin.post('/prewarmed/connect/retry-failed', asyncRoute(async (req, res) => {
  const seq = req.body.sequencer_id ? await adminSeq(req.body.sequencer_id) : null;
  if (req.body.sequencer_id && !seq) throw new HttpError(404, 'Sequencer not found');
  const r = await connector.retryFailedPrewarmed(req.user.id, seq ? seq.id : null);
  if (r.queued) await audit.record(req.user, 'sent', `${r.queued} failed pre-warmed connection(s) to retry`, []);
  res.json(r);
}));
// Stop queued (not yet started) connections for these pre-warmed inboxes.
admin.post('/prewarmed/connect/cancel', asyncRoute(async (req, res) => {
  const ids = (Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []).slice(0, 5000);
  if (!ids.length) throw new HttpError(400, 'Select the inboxes');
  const { rowCount } = await query("DELETE FROM connect_jobs WHERE prewarmed_id = ANY($1) AND status = 'queued'", [ids]);
  await query("DELETE FROM prewarmed_connections WHERE prewarmed_id = ANY($1) AND status = 'queued'", [ids]);
  if (rowCount) await audit.record(req.user, 'deleted', `${rowCount} queued pre-warmed connection(s)`, []);
  res.json({ cancelled: rowCount });
}));
// ---- Google pre-warmed connects: our laptops (connect workers) and the connect desk (handoff.js).
const deskId = (req) => Number(req.params.id) || 0;
admin.get('/connect-workers', asyncRoute(async (req, res) => {
  res.json({ workers: await handoff.listWorkers(), summary: await handoff.summary() });
}));
admin.post('/connect-workers', ownerOnly, asyncRoute(async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  if (!name) throw new HttpError(400, 'Give the laptop a name');
  const limit = Math.min(2000, Math.max(1, Number(req.body.daily_limit) || 300));
  const out = await handoff.createWorker(name, limit, req.user.id);
  await audit.record(req.user, 'created', `connect laptop "${name}"`, []);
  res.json(out);
}));
admin.patch('/connect-workers/:id', ownerOnly, asyncRoute(async (req, res) => {
  const sets = []; const vals = [deskId(req)];
  if (req.body.daily_limit != null) { vals.push(Math.min(2000, Math.max(1, Number(req.body.daily_limit) || 1))); sets.push(`daily_limit = $${vals.length}`); }
  if (req.body.enabled != null) { vals.push(Boolean(req.body.enabled)); sets.push(`enabled = $${vals.length}`); }
  if (req.body.name) { vals.push(String(req.body.name).trim().slice(0, 60)); sets.push(`name = $${vals.length}`); }
  if (req.body.resume) sets.push("paused_until = NULL, pause_reason = ''");
  if (!sets.length) throw new HttpError(400, 'Nothing to change');
  const { rowCount } = await query(`UPDATE connect_workers SET ${sets.join(', ')} WHERE id = $1`, vals);
  if (!rowCount) throw new HttpError(404, 'Laptop not found');
  res.json({ ok: true });
}));
admin.delete('/connect-workers/:id', ownerOnly, asyncRoute(async (req, res) => {
  // Its job in progress (if any) goes back in the queue.
  const { rows: back } = await query("UPDATE connect_jobs SET status = 'queued', handoff = NULL, worker_id = NULL WHERE status = 'running' AND worker_id = $1 RETURNING *", [deskId(req)]);
  for (const j of back) await connector.setJobConn(j, 'queued');
  const { rows: [w] } = await query('DELETE FROM connect_workers WHERE id = $1 RETURNING name', [deskId(req)]);
  if (!w) throw new HttpError(404, 'Laptop not found');
  await audit.record(req.user, 'deleted', `connect laptop "${w.name}"`, []);
  res.json({ ok: true });
}));
admin.post('/connect-desk/next', asyncRoute(async (req, res) => {
  const job = await handoff.claimForDesk(req.user.id, Number(req.body.job_id) || null);
  res.json({ job });
}));
const myDeskJob = async (req) => {
  const { rows: [j] } = await query("SELECT id FROM connect_jobs WHERE id = $1 AND desk_by = $2 AND status IN ('running', 'done')", [deskId(req), req.user.id]);
  if (!j) throw new HttpError(404, 'This connection is no longer yours at the desk. Take the next one');
  return j;
};
admin.get('/connect-desk/:id/code', asyncRoute(async (req, res) => {
  await myDeskJob(req);
  res.json(await handoff.currentCode(deskId(req)) || { code: null });
}));
admin.post('/connect-desk/:id/check', asyncRoute(async (req, res) => {
  await myDeskJob(req);
  res.json(await handoff.check(deskId(req)));
}));
admin.post('/connect-desk/:id/skip', asyncRoute(async (req, res) => {
  await myDeskJob(req);
  res.json({ ok: await handoff.deskSkip(deskId(req), req.user.id, req.body.failed ? 'failed' : 'skip') });
}));

// Consent-based sequencers: the sign-in link of one pre-warmed inbox, to approve by hand.
admin.get('/prewarmed/:id/authorize/:seq', asyncRoute(async (req, res) => {
  const { rows: [c] } = await query("SELECT consent_url FROM prewarmed_connections WHERE prewarmed_id = $1 AND sequencer_id = $2 AND status = 'authorize'",
    [Number(req.params.id) || 0, Number(req.params.seq) || 0]);
  if (!c || !c.consent_url) return res.redirect('/#/admin/prewarmed');
  res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').redirect(onboarding.decrypt(c.consent_url));
}));

// Owner: recent connection attempts for a client, with failure details.
admin.get('/clients/:id/connect-jobs', ownerOnly, asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT j.id, j.status, j.step, j.error, j.diag, j.attempts, j.created_at, j.finished_at, m.email, s.label AS sequencer, s.provider
       FROM connect_jobs j JOIN mailboxes m ON m.id = j.mailbox_id JOIN sequencer_accounts s ON s.id = j.sequencer_id
      WHERE j.user_id = $1 ORDER BY j.id DESC LIMIT 100`, [Number(req.params.id) || 0]);
  res.json({ jobs: rows });
}));

// The client's own mailbox logins.
const clientRole = (req, res, next) => (req.user.role === 'client' ? next() : next(new HttpError(403, 'Clients only')));
app.get('/api/mailboxes', auth, clientRole, asyncRoute(async (req, res) => {
  const { rows } = await query(MAILBOX_LIST, [req.user.id]);
  const { rows: tags } = await query('SELECT id, name, color FROM mailbox_tags WHERE user_id = $1 ORDER BY lower(name)', [req.user.id]);
  const { rows: links } = await query(
    'SELECT l.mailbox_id, l.tag_id FROM mailbox_tag_links l JOIN mailbox_tags t ON t.id = l.tag_id WHERE t.user_id = $1', [req.user.id]);
  const byMb = new Map();
  for (const l of links) byMb.set(l.mailbox_id, [...(byMb.get(l.mailbox_id) || []), l.tag_id]);
  res.json({ mailboxes: rows.map((m) => ({ ...m, tag_ids: byMb.get(m.id) || [] })), tags, app_pw: apppw.isAppPwClient(req.user) });
}));

// Clients' own mailbox tags.
const MB_TAG_COLORS = ['indigo', 'emerald', 'amber', 'rose', 'sky', 'violet', 'orange', 'teal', 'slate', 'pink'];
async function mailboxTagId(userId, name, color) {
  const n = String(name || '').trim().slice(0, 40);
  if (!n) return null;
  const { rows: [t] } = await query('SELECT id FROM mailbox_tags WHERE user_id = $1 AND lower(name) = lower($2)', [userId, n]);
  if (t) return t.id;
  const { rows: [{ count }] } = await query('SELECT count(*)::int AS count FROM mailbox_tags WHERE user_id = $1', [userId]);
  const { rows: [c] } = await query(
    `INSERT INTO mailbox_tags (user_id, name, color) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, lower(name)) DO UPDATE SET name = mailbox_tags.name RETURNING id`,
    [userId, n, MB_TAG_COLORS.includes(color) ? color : MB_TAG_COLORS[count % MB_TAG_COLORS.length]]);
  return c.id;
}
app.post('/api/mailbox-tags', auth, clientRole, asyncRoute(async (req, res) => {
  const id = await mailboxTagId(req.user.id, str(req.body.name, 40), req.body.color);
  if (!id) throw new HttpError(400, 'Name the tag');
  res.status(201).json({ id });
}));
app.patch('/api/mailbox-tags/:id', auth, clientRole, asyncRoute(async (req, res) => {
  const name = req.body.name === undefined ? null : str(req.body.name, 40);
  if (name === '') throw new HttpError(400, 'Name the tag');
  const color = MB_TAG_COLORS.includes(req.body.color) ? req.body.color : null;
  try {
    const r = await query('UPDATE mailbox_tags SET name = COALESCE($3, name), color = COALESCE($4, color) WHERE id = $1 AND user_id = $2',
      [Number(req.params.id), req.user.id, name, color]);
    if (!r.rowCount) throw new HttpError(404, 'Tag not found');
  } catch (err) {
    if (err.code === '23505') throw new HttpError(400, 'You already have a tag with that name');
    throw err;
  }
  res.json({ ok: true });
}));
app.delete('/api/mailbox-tags/:id', auth, clientRole, asyncRoute(async (req, res) => {
  const r = await query('DELETE FROM mailbox_tags WHERE id = $1 AND user_id = $2', [Number(req.params.id), req.user.id]);
  if (!r.rowCount) throw new HttpError(404, 'Tag not found');
  res.json({ ok: true });
}));
// Add (or remove) a tag on the client's own mailboxes.
app.post('/api/mailbox-tags/apply', auth, clientRole, asyncRoute(async (req, res) => {
  const ids = (Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []).slice(0, 10000);
  if (!ids.length) throw new HttpError(400, 'Select the mailboxes');
  const tagId = req.body.tag_id ? Number(req.body.tag_id) : await mailboxTagId(req.user.id, str(req.body.name, 40));
  const { rows: [t] } = await query('SELECT id FROM mailbox_tags WHERE id = $1 AND user_id = $2', [tagId || 0, req.user.id]);
  if (!t) throw new HttpError(400, 'Choose a tag');
  const { rows: mine } = await query('SELECT id FROM mailboxes WHERE user_id = $1 AND id = ANY($2)', [req.user.id, ids]);
  const own = mine.map((r) => r.id);
  const r = req.body.remove === true
    ? await query('DELETE FROM mailbox_tag_links WHERE tag_id = $1 AND mailbox_id = ANY($2)', [t.id, own])
    : await query('INSERT INTO mailbox_tag_links (mailbox_id, tag_id) SELECT unnest($2::int[]), $1 ON CONFLICT DO NOTHING', [t.id, own]);
  res.json({ changed: r.rowCount, tag_id: t.id });
}));
app.get('/api/mailboxes.csv', auth, clientRole, asyncRoute(async (req, res) => {
  const { rows } = await query(MAILBOX_ROWS, [req.user.id]);
  if (apppw.isAppPwClient(req.user)) {
    return res.attachment('my-mailboxes.csv').type('text/csv').send(mailboxes.toCsv([['email', 'password', 'admin', 'type', 'created', 'app_password'],
      ...rows.map((m) => [m.email, onboarding.decrypt(m.password), m.is_admin ? 'yes' : '', m.inbox_label || '', isoDate(m.created_on), m.app_password ? onboarding.decrypt(m.app_password) : ''])]));
  }
  res.attachment('my-mailboxes.csv').type('text/csv').send(mailboxCsv(rows));
}));
// A client's own mailbox's current 2FA code. Scoped to user_id: a mailbox of
// any other account is "not found", whatever id is asked for.
app.get('/api/mailboxes/:id/code', auth, clientRole, asyncRoute(async (req, res) => {
  codeLimit(req);
  const { rows: [m] } = await query(
    'SELECT m.email, m.totp_secret, o.status AS batch_status FROM mailboxes m LEFT JOIN orders o ON o.id = m.order_id WHERE m.id = $1 AND m.user_id = $2',
    [Number(req.params.id) || 0, req.user.id]);
  if (!m) throw new HttpError(404, 'Mailbox not found');
  res.set('Cache-Control', 'no-store').json(codeOf(m));
}));
// App passwords (beta clients): queue the ticked Google mailboxes that have
// their 2FA key; the worker creates one for each in Google Account.
app.post('/api/mailboxes/app-passwords', auth, clientRole, asyncRoute(async (req, res) => {
  if (!apppw.isAppPwClient(req.user)) throw new HttpError(403, 'App passwords aren\'t available for your account');
  const ids = (Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []).slice(0, 2000);
  if (!ids.length) throw new HttpError(400, 'Select the mailboxes');
  const { rows } = await query(`SELECT m.id, m.inbox_type, p.label, (m.totp_secret IS NOT NULL) AS has_2fa, m.app_pw_status
    FROM mailboxes m LEFT JOIN pricing p ON p.inbox_type = m.inbox_type WHERE m.user_id = $1 AND m.id = ANY($2)`, [req.user.id, ids]);
  const ok = rows.filter((m) => m.has_2fa && dnscheck.providerOf({ inbox_type: m.inbox_type || '', label: m.label || '' }) !== 'microsoft'
    && !['queued', 'running'].includes(m.app_pw_status)).map((m) => m.id);
  if (ok.length) await query("UPDATE mailboxes SET app_pw_status = 'queued', app_pw_error = '', updated_at = now() WHERE id = ANY($1)", [ok]);
  apppw.kick();
  res.json({ queued: ok.length, skipped: ids.length - ok.length });
}));
// Change a mailbox's password (beta clients): the client confirms with their
// own portal login password first; the worker changes it in Google, then
// stores the new one.
app.post('/api/mailboxes/:id/change-password', auth, clientRole, notWatching, asyncRoute(async (req, res) => {
  if (!apppw.isAppPwClient(req.user)) throw new HttpError(403, 'Password changes aren\'t available for your account');
  const portal = typeof req.body.portal_password === 'string' ? req.body.portal_password : '';
  const next = typeof req.body.new_password === 'string' ? req.body.new_password : '';
  checkLoginRate(`mbpw|${req.user.id}`);
  const { rows: [user] } = await query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!user || !portal || !(await bcrypt.compare(portal, user.password_hash))) throw new HttpError(400, 'Your Mithmill portal password is wrong');
  if (next.length < 8 || next.length > 100) throw new HttpError(400, 'The new password must be 8 to 100 characters');
  if (/\s/.test(next)) throw new HttpError(400, 'The new password can\'t contain spaces');
  const { rows: [m] } = await query(`SELECT m.id, m.password, m.inbox_type, p.label, (m.totp_secret IS NOT NULL) AS has_2fa, m.pw_status
    FROM mailboxes m LEFT JOIN pricing p ON p.inbox_type = m.inbox_type WHERE m.id = $1 AND m.user_id = $2`, [Number(req.params.id) || 0, req.user.id]);
  if (!m) throw new HttpError(404, 'Mailbox not found');
  if (dnscheck.providerOf({ inbox_type: m.inbox_type || '', label: m.label || '' }) === 'microsoft') throw new HttpError(400, 'Password changes are for Google mailboxes only for now');
  if (!m.has_2fa) throw new HttpError(400, 'This mailbox needs its 2FA key first');
  if (['queued', 'running'].includes(m.pw_status)) throw new HttpError(409, 'A password change for this mailbox is already in progress');
  if (onboarding.decrypt(m.password) === next) throw new HttpError(400, 'That\'s already the mailbox\'s password');
  await query("UPDATE mailboxes SET pw_new = $2, pw_status = 'queued', pw_error = '', updated_at = now() WHERE id = $1", [m.id, onboarding.encrypt(next)]);
  apppw.kick();
  res.json({ queued: true });
}));
app.get('/api/mailboxes/:id/app-password', auth, clientRole, asyncRoute(async (req, res) => {
  const { rows: [m] } = await query('SELECT app_password FROM mailboxes WHERE id = $1 AND user_id = $2', [Number(req.params.id) || 0, req.user.id]);
  if (!m || !m.app_password) throw new HttpError(404, 'No app password for this mailbox');
  res.set('Cache-Control', 'no-store').json({ password: onboarding.decrypt(m.app_password) });
}));
app.get('/api/mailboxes/:id/password', auth, clientRole, asyncRoute(async (req, res) => {
  const { rows: [m] } = await query('SELECT password FROM mailboxes WHERE id = $1 AND user_id = $2', [Number(req.params.id) || 0, req.user.id]);
  if (!m) throw new HttpError(404, 'Mailbox not found');
  res.json({ password: onboarding.decrypt(m.password) });
}));

// Adds a batch on a client's behalf: an existing purchase (with its billing
// dates) or a new order taken outside the portal.
shared.post('/orders', audited('added', 'order', (req, body) => (body ? body.id : null), async (req, res) => {
  const b = req.body;
  if (!b.user_id) throw new HttpError(400, 'Choose a client');
  const client = await assertClient(req, b.user_id);
  const { rows: [type] } = await query('SELECT inbox_type, label FROM pricing WHERE inbox_type = $1', [str(b.inbox_type, 50)]);
  if (!type) throw new HttpError(400, 'Choose a mailbox type');
  const quantity = Number(b.quantity);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10000) throw new HttpError(400, 'Mailboxes must be between 1 and 10000');
  const price = Number(b.price_per_mailbox);
  if (!(price >= 0)) throw new HttpError(400, 'Price must be 0 or more');
  const status = ['pending', 'in_progress', 'active', 'cancelled'].includes(b.status) ? b.status : 'active';

  const today = billing.today();
  const start = str(b.start_date, 10) || today;
  if (!DATE_RE.test(start)) throw new HttpError(400, 'Start date must be a date');
  const months = parseCycle(b);
  // Renews on the start date's day every cycle: roll forward to the next renewal after today.
  const day = Number(start.slice(8));
  let next = null;
  if (status === 'active') {
    next = billing.nextBillingDate(start, day, months);
    while (next <= today) next = billing.nextBillingDate(next, day, months);
  }

  const { rows: [order] } = await query(
    `INSERT INTO orders (user_id, inbox_type, quantity, price_per_mailbox, domains, usernames,
       domain_access_method, sequencer, sequencer_workspace, admin_notes, batch_name, status,
       activated_at, billing_day, next_billing_date, created_at, billing_months, sold_by)
     VALUES ($1, $2, $3, $4, $5, $6, '', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING *`,
    [client.id, type.inbox_type, quantity, price, str(b.domains, 20000), str(b.usernames, 20000),
     str(b.sequencer, 50), str(b.sequencer_workspace, 200), str(b.admin_notes), str(b.batch_name, 200), status,
     status === 'pending' ? null : `${start}T00:00:00Z`, status === 'active' ? day : null,
     next, `${start}T00:00:00Z`, months, str(b.sold_by, 100)],
  );

  // Invoices for the batch's billing periods so far: just the current one (the
  // one ending at the next renewal), or every period since the start date, so
  // a client added months later sees their whole history.
  let invoiceId = null;
  let created = [];
  if (status === 'active' && ['paid', 'unpaid', 'all_paid', 'all_paid_current_unpaid'].includes(b.current_period)) {
    const all = billing.periodsSince(order, start);
    const periods = b.current_period.startsWith('all') ? all : all.slice(-1);
    const currentPaid = ['paid', 'all_paid'].includes(b.current_period);
    created = await recordPeriods({ ...order, label: type.label }, periods, currentPaid);
    invoiceId = created.length ? created[created.length - 1] : null;
  }
  if (b.notify === true && client.password_set) {
    await billing.notify(client, `New batch added: ${units.count(type.inbox_type, quantity, type.label)}`,
      `Batch #${order.id} has been added to your account.`);
  }
  syncBatchDomains(order.id);
  res.status(201).json({ id: order.id, invoiceId, invoices: created.length });
}));

// Issues one invoice per billing period (skipping periods already invoiced),
// dated to the period. Past periods are recorded as paid; the latest one is
// paid or unpaid as asked. Returns the new invoice ids.
async function recordPeriods(order, periods, latestPaid) {
  const ids = [];
  for (const [i, start] of periods.entries()) {
    const inv = await billing.createOrderInvoice(order, start,
      `Batch #${order.id}: ${units.times(order.inbox_type, order.quantity, order.label)} (from ${billing.prettyDate(start)})`,
      `Mailboxes from ${billing.prettyDate(start)}`);
    if (!inv) continue;
    ids.push(inv.id);
    await query('UPDATE invoices SET issue_date = $1 WHERE id = $2', [start, inv.id]);
    if (i < periods.length - 1 || latestPaid) {
      await query("UPDATE invoices SET status = 'paid', paid_at = $1 WHERE id = $2", [`${start}T12:00:00Z`, inv.id]);
      await syncCommission(inv.id);
    }
  }
  return ids;
}

// Fills in a batch's missing invoices for past billing periods (as paid), from
// its start date up to the current period. For clients added after months of
// service, so their invoice history is complete in their portal.
shared.post('/orders/:id/history', asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  await assertOrder(req, id);
  const { rows: [order] } = await query(
    'SELECT o.*, p.label FROM orders o JOIN pricing p ON p.inbox_type = o.inbox_type WHERE o.id = $1', [id]);
  if (order.status !== 'active' || !order.next_billing_date || !order.activated_at) {
    throw new HttpError(400, 'Only active batches have a billing history to fill in');
  }
  const from = str(req.body.from, 10) || new Date(order.activated_at).toISOString().slice(0, 10);
  if (!DATE_RE.test(from)) throw new HttpError(400, 'Start date must be a date');
  const periods = billing.periodsSince(order, from, 2);
  const { rows: have } = await query('SELECT period_start FROM invoices WHERE order_id = $1 AND period_start IS NOT NULL', [id]);
  const existing = new Set(have.map((r) => r.period_start));
  const missing = periods.filter((p) => !existing.has(p));
  // Only past periods: the current one keeps whatever invoice it has (or gets one at renewal time).
  const past = missing.filter((p) => p !== periods[periods.length - 1]);
  const created = await recordPeriods(order, past, true);
  if (from < new Date(order.activated_at).toISOString().slice(0, 10)) {
    await query('UPDATE orders SET activated_at = $1, created_at = LEAST(created_at, $1) WHERE id = $2', [`${from}T00:00:00Z`, id]);
  }
  await audit.record(req.user, 'edited', `batch #${id} (invoice history)`,
    [{ field: 'Past invoices added', from: '', to: created.length ? `${created.length} (marked paid)` : 'none needed' }],
    { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  res.json({ created: created.length, periods: periods.length });
}));

admin.delete('/invites/:id', audited('revoked', 'invite', byParam, async (req, res) => {
  await query(`DELETE FROM invites WHERE id = $1 AND accepted_at IS NULL${separated(req) ? ' AND added_by = $2' : ''}`,
    separated(req) ? [Number(req.params.id), req.user.id] : [Number(req.params.id)]);
  res.json({ ok: true });
}));

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Validates the invoice editor's payload. Returns the cleaned header and items.
async function parseInvoice(req) {
  const body = req.body;
  const userId = Number(body.user_id);
  if (!userId) throw new HttpError(400, 'Choose a client');
  const user = await assertClient(req, userId);

  const orderId = body.order_id ? Number(body.order_id) : null;
  if (orderId) {
    const { rows: [o] } = await query('SELECT 1 FROM orders WHERE id = $1 AND user_id = $2', [orderId, userId]);
    if (!o) throw new HttpError(400, 'That batch does not belong to this client');
  }
  const issueDate = str(body.issue_date, 10) || billing.today();
  const dueDate = str(body.due_date, 10);
  if (!DATE_RE.test(issueDate)) throw new HttpError(400, 'Issue date must be a date');
  if (!DATE_RE.test(dueDate)) throw new HttpError(400, 'Due date must be a date');

  const { rows: types } = await query('SELECT inbox_type FROM pricing');
  const validTypes = new Set(['', 'other', ...types.map((t) => t.inbox_type)]);
  const rawItems = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
  const items = rawItems.map((it, i) => {
    const item = {
      inbox_type: str(it.inbox_type, 50),
      batch_name: str(it.batch_name, 200),
      description: str(it.description, 1000),
      quantity: Number(it.quantity),
      unit_price: Number(it.unit_price),
      recurring: it.inbox_type === 'other' && it.recurring === true,
    };
    const n = i + 1;
    if (!validTypes.has(item.inbox_type)) throw new HttpError(400, `Line ${n}: unknown mailbox type`);
    if (!item.inbox_type && !item.description && !item.batch_name) throw new HttpError(400, `Line ${n}: add a type, batch name or description`);
    if (!(item.quantity > 0)) throw new HttpError(400, `Line ${n}: quantity must be more than 0`);
    if (!(item.unit_price >= 0)) throw new HttpError(400, `Line ${n}: price must be 0 or more`);
    return item;
  });
  if (!items.length) throw new HttpError(400, 'Add at least one line');

  const subtotal = items.reduce((t, it) => t + Math.round(it.quantity * it.unit_price * 100), 0) / 100;
  const discount = body.discount ? Number(body.discount) : 0;
  if (!(discount >= 0) || discount > subtotal) throw new HttpError(400, 'Discount must be between 0 and the subtotal');
  const amount = Math.round((subtotal - discount) * 100) / 100;
  if (!(amount > 0)) throw new HttpError(400, 'Invoice total must be more than 0');

  const description = str(body.description, 500) || (items.length === 1
    ? [items[0].batch_name, items[0].description].filter(Boolean).join(': ') || 'Invoice'
    : `${items.length} items`);
  const status = ['unpaid', 'paid'].includes(body.status) ? body.status : null;
  const paidDate = str(body.paid_date, 10);
  if (status === 'paid' && paidDate && !DATE_RE.test(paidDate)) throw new HttpError(400, 'Paid date must be a date');
  return {
    user, orderId, issueDate, dueDate, items, discount, amount, description, notes: str(body.notes, 5000), soldBy: str(body.sold_by, 100),
    status, paidAt: status === 'paid' ? `${paidDate || billing.today()}T12:00:00Z` : null,
  };
}

async function writeItems(client, invoiceId, items) {
  await client.query('DELETE FROM invoice_items WHERE invoice_id = $1', [invoiceId]);
  for (const [i, it] of items.entries()) {
    await client.query(
      `INSERT INTO invoice_items (invoice_id, inbox_type, batch_name, description, quantity, unit_price, sort_order, recurring)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [invoiceId, it.inbox_type, it.batch_name, it.description, it.quantity, it.unit_price, i, it.recurring],
    );
  }
}

async function inTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function invoiceWithItems(id, userId) {
  const { rows: [inv] } = await query(
    `SELECT i.*, u.email, u.name, u.company, u.sold_by AS seller${userId ? '' : ', u.invoice_cc, u.invoice_bcc'} FROM invoices i JOIN users u ON u.id = i.user_id
      WHERE i.id = $1 ${userId ? "AND i.user_id = $2 AND i.status <> 'void'" : ''}`,
    userId ? [id, userId] : [id],
  );
  if (!inv) throw new HttpError(404, 'Invoice not found');
  const { rows: items } = await query(
    'SELECT inbox_type, batch_name, description, quantity, unit_price, recurring FROM invoice_items WHERE invoice_id = $1 ORDER BY sort_order, id',
    [id],
  );
  const { rows: pricing } = await query('SELECT inbox_type, label FROM pricing ORDER BY sort_order');
  // Invoices from before line items existed show as a single line.
  if (!items.length) items.push({ inbox_type: '', batch_name: '', description: inv.description, quantity: 1, unit_price: inv.amount + inv.discount });
  if (userId) { delete inv.sold_by; delete inv.seller; } // admin-only
  // A white-label reseller's client sees the reseller's name, logo and payment details.
  const wl = await brands.forClient(inv.user_id);
  const reseller = userId ? null : await brands.resellerOf(inv.user_id);
  return {
    ...inv, items, pricing, paymentNote: wl ? wl.paymentNote : billing.PAYMENT_NOTE,
    brand: wl ? { name: wl.name, logo: wl.logoPath, mixxbee: wl.mixxbee } : null,
    resellerName: reseller ? reseller.name : null,
    payLinks: inv.status === 'unpaid' ? billing.payButtons(inv, wl ? wl.paymentNote : '') : [],
  };
}

app.get('/api/invoices/:id', auth, asyncRoute(async (req, res) => {
  res.json(await invoiceWithItems(Number(req.params.id), req.user.id));
}));

shared.get('/invoices/:id', asyncRoute(async (req, res) => {
  await assertInvoice(req, req.params.id);
  res.json(await invoiceWithItems(Number(req.params.id)));
}));

// Turns an invoice's lines into one active batch, so they count on the
// client's dashboard and renew from the invoice's issue date: the first line
// is the batch, the others are its parts (parent_order_id), renewing on its
// invoice. The invoice is linked to the batch as its first billing period.
async function createBatchesFromInvoice(invoiceId, months) {
  const { rows: [inv] } = await query('SELECT * FROM invoices WHERE id = $1', [invoiceId]);
  if (!inv) throw new HttpError(404, 'Invoice not found');
  if (inv.order_id) throw new HttpError(400, 'This invoice is already linked to a batch');
  const { rows: types } = await query('SELECT inbox_type FROM pricing');
  const valid = new Set(types.map((t) => t.inbox_type).filter((t) => t !== 'other'));
  const { rows: items } = await query('SELECT * FROM invoice_items WHERE invoice_id = $1 ORDER BY sort_order, id', [invoiceId]);
  // Mailbox lines, plus "Other" lines marked recurring (e.g. an SMTP service).
  const lines = items.filter((it) => valid.has(it.inbox_type) || (it.inbox_type === 'other' && it.recurring));
  if (!lines.length) throw new HttpError(400, 'This invoice has no mailbox lines or recurring Other lines');
  const bad = lines.find((it) => !Number.isInteger(it.quantity) || it.quantity < 1);
  if (bad) throw new HttpError(400, 'Mailbox lines need a whole-number quantity to become a batch');

  const start = inv.issue_date || billing.today();
  const day = Number(start.slice(8));
  let next = billing.nextBillingDate(start, day, months);
  while (next <= billing.today()) next = billing.nextBillingDate(next, day, months);
  const ids = [];
  for (const it of lines) {
    const { rows: [o] } = await query(
      `INSERT INTO orders (user_id, inbox_type, quantity, price_per_mailbox, domains, usernames, domain_access_method,
         sequencer, batch_name, status, activated_at, billing_day, next_billing_date, created_at, billing_months, from_invoice_id, sold_by, parent_order_id)
       VALUES ($1, $2, $3, $4, '', '', '', '', $5, 'active', $6, $7, $8, $6, $9, $10, $11, $12) RETURNING id`,
      [inv.user_id, it.inbox_type, it.quantity, Math.round((it.unit_price / months) * 100) / 100,
       otherName(it), `${start}T00:00:00Z`, day, next, months, invoiceId, inv.sold_by, ids[0] || null],
    );
    ids.push(o.id);
  }
  await query('UPDATE invoices SET order_id = $1, period_start = $2 WHERE id = $3', [ids[0], start, invoiceId]);
  return ids;
}

const otherName = (it) => it.batch_name || (it.inbox_type === 'other' ? it.description || 'Other service' : '');

// An invoice that already belongs to a batch can carry more lines than that
// batch: another mailbox type (e.g. 3 Google + 3 Microsoft on one invoice) or
// "Other" lines ticked Recurring (e.g. a warmup service). Each becomes its own
// batch that renews alongside the linked one, so it counts on the client's
// dashboard; saving the invoice again updates that batch rather than adding
// another. These are parts of the linked batch (parent_order_id): they renew
// on its invoice. A mailbox line the client already has a batch for (same
// type and quantity) is left alone.
async function syncRecurringOtherLines(invoiceId) {
  const { rows: [inv] } = await query('SELECT * FROM invoices WHERE id = $1', [invoiceId]);
  if (!inv || !inv.order_id || inv.status === 'void') return [];
  const { rows: [base] } = await query('SELECT * FROM orders WHERE id = $1', [inv.order_id]);
  if (!base) return [];
  const { rows: types } = await query("SELECT inbox_type FROM pricing WHERE inbox_type <> 'other'");
  const mailboxType = new Set(types.map((t) => t.inbox_type));
  const { rows: all } = await query('SELECT * FROM invoice_items WHERE invoice_id = $1 ORDER BY sort_order, id', [invoiceId]);
  // The linked batch covers the first mailbox line of its own type, or else the
  // invoice's first mailbox line (its type may have been changed on the invoice).
  const baseLine = all.find((it) => it.inbox_type === base.inbox_type && mailboxType.has(it.inbox_type))
    || (mailboxType.has(base.inbox_type) ? all.find((it) => mailboxType.has(it.inbox_type)) : undefined);
  const items = all.filter((it) => it !== baseLine && ((it.inbox_type === 'other' && it.recurring) || mailboxType.has(it.inbox_type)));
  const months = billing.cycleMonths(base);
  const start = inv.period_start || inv.issue_date || billing.today();
  const day = base.billing_day || Number(start.slice(8));
  // This invoice already charges the line for the period starting at `start`,
  // so the new batch's first renewal is the one after it.
  let next = base.next_billing_date || billing.nextBillingDate(start, day, months);
  while (next <= start || next <= billing.today()) next = billing.nextBillingDate(next, day, months);
  const ids = [];
  for (const it of items) {
    if (!Number.isInteger(it.quantity) || it.quantity < 1) continue;
    const name = otherName(it);
    const price = Math.round((it.unit_price / months) * 100) / 100;
    const { rows: [found] } = await query(
      `SELECT id FROM orders WHERE from_invoice_id = $1 AND id <> $2 AND inbox_type = $3 AND batch_name = $4`,
      [invoiceId, base.id, it.inbox_type, name]);
    if (found) {
      await query('UPDATE orders SET quantity = $1, price_per_mailbox = $2 WHERE id = $3', [it.quantity, price, found.id]);
      ids.push(found.id);
      continue;
    }
    if (it.inbox_type !== 'other') {
      // Already a batch of this type and size (e.g. an invoice covering two existing batches).
      const { rows: [covered] } = await query(
        "SELECT id FROM orders WHERE user_id = $1 AND id <> $2 AND inbox_type = $3 AND quantity = $4 AND status <> 'cancelled'",
        [inv.user_id, base.id, it.inbox_type, it.quantity]);
      if (covered) continue;
    }
    const { rows: [o] } = await query(
      `INSERT INTO orders (user_id, inbox_type, quantity, price_per_mailbox, domains, usernames, domain_access_method,
         sequencer, batch_name, status, activated_at, billing_day, next_billing_date, created_at, billing_months, from_invoice_id, sold_by, parent_order_id)
       VALUES ($1, $12, $2, $3, '', '', '', '', $4, $5, $6, $7, $8, $6, $9, $10, $11, $13) RETURNING id`,
      [inv.user_id, it.quantity, price, name, base.status === 'active' ? 'active' : base.status,
       `${start}T00:00:00Z`, day, base.status === 'active' ? next : null, months, invoiceId, inv.sold_by || base.sold_by, it.inbox_type, base.parent_order_id || base.id]);
    ids.push(o.id);
    await billing.addPartToUpcomingInvoices(o.id);
  }
  return ids;
}

shared.post('/invoices/:id/batches', audited('edited', 'invoice', byParam, async (req, res) => {
  await assertInvoice(req, req.params.id);
  const ids = await createBatchesFromInvoice(Number(req.params.id), parseCycle(req.body));
  res.status(201).json({ batchIds: ids });
}));

shared.post('/invoices', audited('added', 'invoice', (req, body) => (body ? body.id : null), async (req, res) => {
  const v = await parseInvoice(req);
  const cycle = req.body.create_batches === true && !v.orderId ? parseCycle(req.body) : null;
  const id = await inTransaction(async (client) => {
    const { rows: [inv] } = await client.query(
      `INSERT INTO invoices (user_id, order_id, description, amount, discount, due_date, issue_date, notes, sold_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [v.user.id, v.orderId, v.description, v.amount, v.discount, v.dueDate, v.issueDate, v.notes, v.soldBy],
    );
    await writeItems(client, inv.id, v.items);
    if (v.status === 'paid') await client.query("UPDATE invoices SET status = 'paid', paid_at = $1 WHERE id = $2", [v.paidAt, inv.id]);
    return inv.id;
  });
  let batchIds = [];
  if (cycle) {
    try {
      batchIds = await createBatchesFromInvoice(id, cycle);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err; // no mailbox lines: nothing to add
    }
  }
  if (v.orderId) batchIds = await syncRecurringOtherLines(id);
  await billing.resellerCost(id);
  await syncCommission(id);
  if (req.body.notify !== false) {
    await billing.notify(v.user, `New invoice: ${billing.money(v.amount)}`,
      `Invoice #${id} for ${billing.money(v.amount)} (${v.description}) is due on ${billing.prettyDate(v.dueDate)}.`,
      { buttons: v.status === 'paid' ? [] : billing.payButtons({ notes: v.notes, amount: v.amount }), invoiceCopies: true });
  }
  res.status(201).json({ id, batchIds });
}));

// An invoice edit is the latest word on its batch: when the newest invoice of a
// batch has one line per mailbox type, the batch (and each part of a
// multi-type batch) takes that line's count, so the Clients and Mailboxes
// pages show what was billed. Older invoices never change a batch, and a type
// with two lines (or two parts) is left alone since it's ambiguous.
async function syncBatchFromInvoice(invoiceId) {
  const { rows: [inv] } = await query('SELECT id, order_id, status FROM invoices WHERE id = $1', [invoiceId]);
  if (!inv || !inv.order_id || inv.status === 'void') return [];
  const { rows: [main] } = await query('SELECT id, COALESCE(parent_order_id, id) AS root FROM orders WHERE id = $1', [inv.order_id]);
  if (!main) return [];
  const { rows: [latest] } = await query(
    `SELECT id FROM invoices WHERE order_id = $1 AND status <> 'void'
      ORDER BY COALESCE(issue_date, created_at::date) DESC, id DESC LIMIT 1`, [inv.order_id]);
  if (!latest || latest.id !== inv.id) return [];
  const { rows: orders } = await query(
    "SELECT id, inbox_type, quantity FROM orders WHERE (id = $1 OR parent_order_id = $1) AND status <> 'cancelled'", [main.root]);
  const { rows: items } = await query("SELECT inbox_type, quantity FROM invoice_items WHERE invoice_id = $1 AND inbox_type NOT IN ('', 'other')", [inv.id]);
  const changed = [];
  for (const o of orders) {
    const sameType = orders.filter((x) => x.inbox_type === o.inbox_type);
    const lines = items.filter((it) => it.inbox_type === o.inbox_type);
    if (sameType.length !== 1 || lines.length !== 1) continue;
    const qty = Number(lines[0].quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 10000 || qty === o.quantity) continue;
    await query('UPDATE orders SET quantity = $1 WHERE id = $2', [qty, o.id]);
    changed.push({ id: o.id, from: o.quantity, to: qty });
  }
  return changed;
}

shared.put('/invoices/:id', audited('edited', 'invoice', byParam, async (req, res) => {
  const id = Number(req.params.id);
  await assertInvoice(req, id);
  const { rows: [existing] } = await query('SELECT id, status FROM invoices WHERE id = $1', [id]);
  if (!existing) throw new HttpError(404, 'Invoice not found');
  const v = await parseInvoice(req);
  await inTransaction(async (client) => {
    await client.query(
      `UPDATE invoices SET user_id = $1, order_id = $2, description = $3, amount = $4, discount = $5,
         due_date = $6, issue_date = $7, notes = $8, sold_by = $10 WHERE id = $9`,
      [v.user.id, v.orderId, v.description, v.amount, v.discount, v.dueDate, v.issueDate, v.notes, id, v.soldBy],
    );
    await writeItems(client, id, v.items);
    if (v.status === 'paid') await client.query("UPDATE invoices SET status = 'paid', paid_at = $1 WHERE id = $2", [v.paidAt, id]);
    if (v.status === 'unpaid') await client.query("UPDATE invoices SET status = 'unpaid', paid_at = NULL WHERE id = $1", [id]);
  });
  const batchIds = await syncRecurringOtherLines(id);
  const resized = await syncBatchFromInvoice(id);
  if (existing.status !== 'paid') await billing.resellerCost(id);
  await syncCommission(id);
  let thanked = null;
  if (v.status === 'paid' && existing.status !== 'paid' && req.body.thank !== false) {
    const { rows: [inv] } = await query('SELECT * FROM invoices WHERE id = $1', [id]);
    thanked = await sendPaymentThanks(inv);
  } else if (req.body.notify === true) {
    await billing.notify(v.user, `Invoice #${id} updated: ${billing.money(v.amount)}`,
      `Invoice #${id} has been updated. Total ${billing.money(v.amount)}, due on ${billing.prettyDate(v.dueDate)}.`,
      { buttons: v.status === 'paid' ? [] : billing.payButtons({ notes: v.notes, amount: v.amount }), invoiceCopies: true });
  }
  res.json({ ok: true, batchIds, thanked, resized });
}));

// "Payment received, thank you" email when an invoice is marked paid. Sent to
// clients who haven't joined the portal yet too; branded for resellers' clients.
async function sendPaymentThanks(inv) {
  const { rows: [user] } = await query('SELECT id, email, name FROM users WHERE id = $1', [inv.user_id]);
  const brand = await brands.forClient(inv.user_id);
  const money = billing.money(inv.amount);
  await billing.notify(user, `Payment received: ${money}`,
    `We've received your payment of ${money} for invoice #${inv.id} (${inv.description}). Thank you for your purchase!\n\n` +
    `${inv.order_id ? 'Your mailboxes stay active, and we\'ll remind you before your next renewal.\n\n' : ''}` +
    `We appreciate your business and look forward to working with you. Thanks for choosing ${brand ? brand.name : 'MithMill'}!`,
    { always: true, paymentNote: false, invoiceCopies: true, subject: `Payment received for invoice #${inv.id}. Thank you!`, heading: 'Payment received. Thank you!' });
  return user.email;
}

// Emails the invoice to the client: every line, the total and due date, the
// notes (payment details) and a link to it in the portal once they've joined.
// With { urgent: true, hours } it's a critical alert instead: the mailboxes
// will be deactivated in that many hours unless the invoice is paid now.
shared.post('/invoices/:id/send', asyncRoute(async (req, res) => {
  await assertInvoice(req, req.params.id);
  const body = req.body || {};
  const cc = ccList(body.cc, 'CC');
  const bcc = ccList(body.bcc, 'BCC');
  if (body.remember === true || body.forget === true) {
    const keep = body.remember === true;
    await query('UPDATE users SET invoice_cc = $1, invoice_bcc = $2 WHERE id = (SELECT user_id FROM invoices WHERE id = $3)',
      [keep ? cc.join(', ') : '', keep ? bcc.join(', ') : '', Number(req.params.id)]);
  }
  res.json(await emailInvoice(req, Number(req.params.id), {
    urgent: body.urgent === true, hours: body.hours, cc, bcc,
  }));
}));

// "a@x.com, b@y.com" (or an array) -> clean list; at most 10, each must look like an email.
function ccList(v, label) {
  const list = (Array.isArray(v) ? v : String(v || '').split(/[,;\s]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  const bad = list.find((x) => !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(x));
  if (bad) throw new HttpError(400, `${label}: "${bad}" is not a valid email address`);
  if (list.length > 10) throw new HttpError(400, `${label}: at most 10 addresses`);
  return [...new Set(list)];
}

async function emailInvoice(req, invoiceId, opts = {}) {
  if (!mailEnabled()) throw new HttpError(503, 'Email is not set up, so the invoice can\'t be sent');
  const inv = await invoiceWithItems(invoiceId);
  if (inv.status === 'void') throw new HttpError(400, 'This invoice is void');
  const urgent = opts.urgent === true;
  if (urgent && inv.status === 'paid') throw new HttpError(400, 'This invoice is already paid');
  const hours = Math.min(72, Math.max(1, Math.round(Number(opts.hours) || 3)));
  const hrs = `${hours} hour${hours === 1 ? '' : 's'}`;
  const { rows: [client] } = await query('SELECT password_set, reseller_id FROM users WHERE id = $1', [inv.user_id]);
  const brand = await brands.forClient(inv.user_id);
  const brandName = brand ? brand.name : 'MithMill';
  const { esc, C } = emailTemplate;
  const label = (t) => (inv.pricing.find((p) => p.inbox_type === t) || {}).label || '';
  const qty = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));
  const money = billing.money;
  const subtotal = inv.items.reduce((t, it) => t + it.quantity * it.unit_price, 0);
  const due = billing.prettyDate(inv.due_date);
  const issued = billing.prettyDate(inv.issue_date || billing.today());
  const lineName = (it) => [it.inbox_type === 'other' ? '' : label(it.inbox_type), it.batch_name, it.description].filter(Boolean).join(' · ') || 'Item';
  const paid = inv.status === 'paid';
  // The domains this invoice's batches cover, as a note.
  const { rows: invOrders } = await query('SELECT id FROM orders WHERE id = $1 OR from_invoice_id = $2', [inv.order_id || 0, inv.id]);
  const doms = await billing.subscriptionDomains(inv.user_id, invOrders.map((o) => o.id));
  const domainNote = billing.domainsLine(doms);

  const td = `padding:10px 8px;border-bottom:1px solid ${C.line};font-size:14px;color:${C.text};vertical-align:top`;
  const num = `${td};text-align:right;white-space:nowrap`;
  const th = `padding:8px;border-bottom:1px solid ${C.line};font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:${C.muted};text-align:left`;
  const row = (l, v, strong) => `<tr><td style="padding:6px 8px;text-align:right;font-size:${strong ? 16 : 14}px;color:${strong ? C.ink : C.muted};${strong ? 'font-weight:700' : ''}">${l}</td><td style="padding:6px 8px;text-align:right;white-space:nowrap;font-size:${strong ? 16 : 14}px;color:${C.ink};${strong ? 'font-weight:700' : ''}">${v}</td></tr>`;
  const html = `${urgent ? emailTemplate.alertBox({ title: `Your mailboxes will be deactivated in about ${hrs}`,
    body: `Invoice #${inv.id} (${billing.money(inv.amount)}) is still unpaid. Pay now to keep them active.` }) : ''}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 6px;font-size:13px;color:${C.muted}">
      <tr><td>Invoice <strong style="color:${C.ink}">#${inv.id}</strong></td><td align="right">Issued ${esc(issued)} · ${paid ? `<strong style="color:#047857">Paid</strong>` : `Due <strong style="color:${C.ink}">${esc(due)}</strong>`}</td></tr>
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:0 0 8px">
      <tr><th style="${th}">Item</th><th style="${th};text-align:right">Qty</th><th style="${th};text-align:right">Price</th><th style="${th};text-align:right">Amount</th></tr>
      ${inv.items.map((it) => `<tr><td style="${td}">${esc(lineName(it))}</td><td style="${num}">${qty(it.quantity)}</td><td style="${num}">${money(it.unit_price)}</td><td style="${num}">${money(it.quantity * it.unit_price)}</td></tr>`).join('')}
    </table>
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" align="right" style="margin:0 0 20px">
      ${inv.discount ? row('Subtotal', money(subtotal)) + row('Discount', `−${money(inv.discount)}`) : ''}
      ${row(paid ? 'Total paid' : 'Total due', money(inv.amount), true)}
    </table>
    <div style="clear:both"></div>
    ${doms.domains.length ? `<div style="margin:0 0 16px;padding:14px 16px;background:${C.bg};border:1px solid ${C.line};border-radius:10px;font-size:14px;line-height:1.6;color:${C.text}"><div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:${C.muted};margin-bottom:6px">Domains${doms.mailboxes ? ` · ${doms.mailboxes} mailbox${doms.mailboxes === 1 ? '' : 'es'}` : ''}</div>${esc(doms.domains.slice(0, 15).join(', '))}${doms.domains.length > 15 ? ` and ${doms.domains.length - 15} more` : ''}</div>` : ''}
    ${inv.notes ? `<div style="margin:0 0 16px;padding:14px 16px;background:${C.bg};border:1px solid ${C.line};border-radius:10px;font-size:14px;line-height:1.6;color:${C.text}"><div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:${C.muted};margin-bottom:6px">Notes</div>${emailTemplate.linkify(esc(inv.notes)).replace(/\n/g, '<br>')}</div>` : ''}
    ${brand && !brand.mixxbee ? '' : `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px"><tr>
      <td style="font-size:12px;color:${C.faint};padding-right:8px;vertical-align:middle">Payments powered by</td>
      <td style="vertical-align:middle">${APP_URL ? `<img src="${esc(APP_URL)}/mixxbee-logo.png" alt="Mixxbee" width="60" style="display:block;width:60px;height:auto;border:0">` : '<strong>Mixxbee</strong>'}</td>
    </tr></table>`}`;

  const name = inv.name || 'there';
  const intro = urgent
    ? `Hi ${name},\n\nInvoice #${inv.id} for ${money(inv.amount)} is still unpaid, and the mailboxes below will be deactivated in about ${hrs}.\n\nTo keep them active, please complete the payment now.`
    : paid
      ? `Hi ${name},\n\nHere is your paid invoice #${inv.id} for ${money(inv.amount)}. Thank you!`
      : `Hi ${name},\n\nHere is your invoice #${inv.id} for ${money(inv.amount)}, due on ${due}.`;
  const confirm = urgent
    ? 'Already paid? Reply to this email with a screenshot of the payment, or share it in your dedicated WhatsApp or ' +
      'Slack group with us (recommended), so we can confirm it and keep your mailboxes active.'
    : paid ? '' : 'To confirm your payment, please reply to this email with a screenshot of the payment, ' +
      'or share it in your dedicated WhatsApp or Slack group with us (recommended).';
  const link = client && client.password_set ? `${baseUrl(req)}/#/invoice/${inv.id}` : null;
  const text = [
    urgent ? `CRITICAL ALERT: your mailboxes will be deactivated in about ${hrs}.` : '',
    intro,
    inv.items.map((it) => `• ${lineName(it)}: ${qty(it.quantity)} × ${money(it.unit_price)} = ${money(it.quantity * it.unit_price)}`).join('\n'),
    `${inv.discount ? `Discount: −${money(inv.discount)}\n` : ''}${paid ? 'Total paid' : 'Total due'}: ${money(inv.amount)}${paid ? '' : ` (due ${due})`}`,
    inv.payLinks.map((b) => `${b.hint ? `${b.hint}\n` : ''}${b.label}: ${b.url}`).join('\n'),
    domainNote,
    inv.notes ? `Notes:\n${inv.notes}` : '',
    confirm,
    link ? `View your invoice: ${link}` : '',
    inv.paymentNote,
    brand ? brandName : 'Mithmill',
  ].filter(Boolean).join('\n\n');

  const cc = (opts.cc || []).filter((x) => x !== String(inv.email).toLowerCase());
  const bcc = (opts.bcc || []).filter((x) => x !== String(inv.email).toLowerCase() && !cc.includes(x));
  const sent = await sendMail({
    to: inv.email,
    cc: cc.length ? cc : undefined,
    bcc: bcc.length ? bcc : undefined,
    subject: urgent ? `URGENT: your mailboxes will be deactivated in ${hrs} (invoice #${inv.id} unpaid)`
      : paid ? `Invoice #${inv.id} from ${brandName} (paid)` : `Invoice #${inv.id} from ${brandName}: ${money(inv.amount)} due ${due}`,
    text,
    heading: urgent ? `Critical alert: your mailboxes expire in ${hrs}`
      : paid ? `Invoice #${inv.id} (paid)` : `Invoice #${inv.id}: ${money(inv.amount)} due ${due}`,
    htmlText: intro,
    html,
    after: confirm,
    buttons: inv.payLinks,
    cta: link ? { label: 'View invoice', url: link } : null,
    note: inv.paymentNote || undefined,
    brand,
    reason: `You receive this because ${brandName} sent you an invoice for your account.`,
  });
  if (!sent) throw new HttpError(502, 'The email could not be sent. Please try again in a moment.');
  const { rows: [upd] } = await query(
    `UPDATE invoices SET ${urgent ? 'urgent_sent_at' : 'sent_at'} = now() WHERE id = $1 RETURNING ${urgent ? 'urgent_sent_at' : 'sent_at'} AS at`, [inv.id]);
  upd.sent_at = upd.at;
  try {
    await audit.record(req.user, 'sent', `${urgent ? 'urgent reminder for ' : ''}invoice #${inv.id} (${inv.email})`,
      [{ field: urgent ? `Urgent reminder (${hrs}) sent to` : 'Sent to', from: '', to: inv.email },
        ...(cc.length ? [{ field: 'CC', from: '', to: cc.join(', ') }] : []), ...(bcc.length ? [{ field: 'BCC', from: '', to: bcc.join(', ') }] : [])],
      { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  } catch (err) {
    console.error('Activity log failed:', err);
  }
  return { ok: true, to: inv.email, cc, bcc, sentAt: upd.sent_at };
}

shared.patch('/invoices/:id', audited('edited', 'invoice', byParam, async (req, res) => {
  await assertInvoice(req, req.params.id);
  const status = req.body.status;
  if (!['unpaid', 'paid', 'void'].includes(status)) throw new HttpError(400, 'Bad status');
  const { rows: [before] } = await query('SELECT status FROM invoices WHERE id = $1', [Number(req.params.id)]);
  const { rows: [inv] } = await query(
    `UPDATE invoices SET status = $1, paid_at = CASE WHEN $1 = 'paid' THEN now() ELSE NULL END
     WHERE id = $2 RETURNING *`, [status, Number(req.params.id)],
  );
  if (!inv) throw new HttpError(404, 'Invoice not found');
  await syncCommission(inv.id);
  let thanked = null;
  if (status === 'paid' && before.status !== 'paid' && req.body.notify !== false) thanked = await sendPaymentThanks(inv);
  res.json({ ok: true, thanked });
}));

admin.get('/orders/:id/onboarding.csv', asyncRoute(async (req, res) => {
  await assertOrder(req, req.params.id);
  const { rows: [f] } = await query('SELECT * FROM order_files WHERE order_id = $1', [Number(req.params.id)]);
  if (!f) throw new HttpError(404, 'No onboarding CSV for this order');
  res.attachment(`order-${f.order_id}-onboarding.csv`).type('text/csv').send(onboarding.decrypt(f.data));
}));

admin.put('/settings', ownerOr('settings'), audited('edited', 'settings', () => 'all', async (req, res) => {
  const b = req.body;
  const updates = {};
  if (b.order_notify_emails !== undefined) {
    const list = emailList(b.order_notify_emails);
    if (!list.length) throw new HttpError(400, 'Add at least one valid email for order notifications');
    updates.order_notify_emails = list.join(', ');
  }
  for (const [key, label] of [['website_url', 'Website'], ['privacy_url', 'Privacy policy'], ['terms_url', 'Terms']]) {
    if (b[key] !== undefined) {
      const url = str(b[key], 300);
      if (!/^https?:\/\/\S+$/i.test(url)) throw new HttpError(400, `${label} must be a full link starting with https://`);
      updates[key] = url;
    }
  }
  if (b.overdue_alert_emails !== undefined) {
    const list = emailList(b.overdue_alert_emails);
    if (!list.length) throw new HttpError(400, 'Add at least one valid email for unpaid-invoice alerts');
    updates.overdue_alert_emails = list.join(', ');
  }
  if (b.activity_emails !== undefined) {
    const list = emailList(b.activity_emails);
    if (!list.length) throw new HttpError(400, 'Add at least one valid email for team activity');
    updates.activity_emails = list.join(', ');
  }
  if (b.csv_required_min !== undefined) {
    const n = Number(b.csv_required_min);
    if (!Number.isInteger(n) || n < 0 || n > 10000) throw new HttpError(400, 'CSV threshold must be a whole number (0 = never required)');
    updates.csv_required_min = String(n);
  }
  if (b.support_email !== undefined) {
    const e = str(b.support_email, 200).toLowerCase();
    if (!isEmail(e)) throw new HttpError(400, 'Enter a valid email for cancellation requests');
    updates.support_email = e;
  }
  if (b.cancel_note !== undefined) {
    const note = str(b.cancel_note, 2000);
    if (!note) throw new HttpError(400, 'The cancellation note can\'t be empty');
    updates.cancel_note = note;
  }
  if (b.whatsapp !== undefined) updates.whatsapp = str(b.whatsapp, 60);
  for (const [k, v] of Object.entries(updates)) {
    await query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [k, v]);
  }
  await syncEmailBrand();
  res.json({ ok: true });
}));

// Mailbox types and their standard prices: edit name, description, price and
// whether clients can order it.
admin.put('/pricing', ownerOr('settings'), audited('edited', 'standardPricing', () => 'all', async (req, res) => {
  const prices = Array.isArray(req.body.prices) ? req.body.prices : [];
  for (const p of prices) {
    const type = str(p.inbox_type, 50);
    if (type === 'other') continue;
    const price = Number(p.price_per_mailbox);
    if (!(price >= 0)) throw new HttpError(400, 'Prices must be 0 or more');
    const label = p.label === undefined ? null : str(p.label, 80);
    if (label === '') throw new HttpError(400, 'Every mailbox type needs a name');
    await query(
      `UPDATE pricing SET price_per_mailbox = $1, label = COALESCE($2, label),
         description = COALESCE($3, description), active = COALESCE($4, active),
         needs_domains = COALESCE($6, needs_domains), per_domain = COALESCE($7, per_domain) WHERE inbox_type = $5`,
      [price, label, p.description === undefined ? null : str(p.description, 300),
       p.active === undefined ? null : Boolean(p.active), type, p.needs_domains === undefined ? null : Boolean(p.needs_domains),
       p.per_domain === undefined ? null : Math.max(0, Math.min(10000, Number.parseInt(p.per_domain, 10) || 0))],
    );
  }
  await units.load();
  res.json({ ok: true });
}));

admin.post('/pricing/types', ownerOr('settings'), audited('edited', 'standardPricing', () => 'all', async (req, res) => {
  const label = str(req.body.label, 80);
  if (!label) throw new HttpError(400, 'Give the mailbox type a name');
  const price = Number(req.body.price_per_mailbox);
  if (!(price >= 0)) throw new HttpError(400, 'Price must be 0 or more');
  const { rows: [dup] } = await query('SELECT 1 FROM pricing WHERE lower(label) = lower($1)', [label]);
  if (dup) throw new HttpError(400, 'A mailbox type with that name already exists');
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'type';
  let slug = base;
  for (let n = 2; (await query('SELECT 1 FROM pricing WHERE inbox_type = $1', [slug])).rows.length; n++) slug = `${base}_${n}`;
  const { rows: [{ max }] } = await query("SELECT COALESCE(MAX(sort_order), 0) AS max FROM pricing WHERE inbox_type <> 'other'");
  await query(
    'INSERT INTO pricing (inbox_type, label, price_per_mailbox, sort_order, description, active) VALUES ($1, $2, $3, $4, $5, true)',
    [slug, label, price, Number(max) + 1, str(req.body.description, 300)],
  );
  res.status(201).json({ inbox_type: slug });
}));

admin.delete('/pricing/types/:type', ownerOr('settings'), audited('edited', 'standardPricing', () => 'all', async (req, res) => {
  const type = str(req.params.type, 50);
  if (type === 'other') throw new HttpError(400, 'This type can\'t be removed');
  const { rows: [used] } = await query(
    `SELECT (SELECT count(*) FROM orders WHERE inbox_type = $1) + (SELECT count(*) FROM invoice_items WHERE inbox_type = $1) AS n`, [type],
  );
  if (Number(used.n)) throw new HttpError(400, 'This type is used by batches or invoices, so it can\'t be deleted. Untick "Offer to clients" to hide it instead.');
  await query('DELETE FROM client_pricing WHERE inbox_type = $1', [type]);
  await query('DELETE FROM pricing WHERE inbox_type = $1', [type]);
  res.json({ ok: true });
}));

admin.put('/clients/:id/pricing', audited('edited', 'clientPricing', byParam, async (req, res) => {
  const userId = Number(req.params.id);
  await assertClient(req, userId);
  const prices = Array.isArray(req.body.prices) ? req.body.prices : [];
  for (const p of prices) {
    const type = str(p.inbox_type, 50);
    // Blank means "use the standard price".
    if (p.price_per_mailbox === null || p.price_per_mailbox === '' || p.price_per_mailbox === undefined) {
      await query('DELETE FROM client_pricing WHERE user_id = $1 AND inbox_type = $2', [userId, type]);
      continue;
    }
    const price = Number(p.price_per_mailbox);
    if (!(price >= 0)) throw new HttpError(400, 'Prices must be 0 or more');
    await query(
      `INSERT INTO client_pricing (user_id, inbox_type, price_per_mailbox)
       SELECT $1, inbox_type, $3 FROM pricing WHERE inbox_type = $2
       ON CONFLICT (user_id, inbox_type) DO UPDATE SET price_per_mailbox = EXCLUDED.price_per_mailbox`,
      [userId, type, price],
    );
  }
  res.json({ ok: true });
}));

// ---- team (owner only)

// Analytics (owner) covers Mithmill's own clients; resellers' clients are on
// the Resellers page. Month-by-month figures for the last 12 months in
// BILLING_TZ, plus this month to date against the same days of last month.
// "Active" means activated before the end of that month and not cancelled by then.
// Analytics for any period (from..to, inclusive; default this month to date),
// compared with the period before it, with a day-by-day (up to 62 days) or
// month-by-month breakdown. Mailboxes sold = mailboxes on batches added in the
// period (not "Other" services; batches cancelled before they started don't count).
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
// The period to compare with: the same days of the previous month(s) when the
// period starts on the 1st, else the same number of days just before it.
function previousPeriod(from, to) {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  // From 1 January: the same dates a year earlier ("this year" vs "last year").
  if (fm === 1 && fd === 1) {
    const back = (d) => { const [y, m, dd] = d.split('-').map(Number); return `${y - 1}-${String(m).padStart(2, '0')}-${String(Math.min(dd, daysIn(y - 1, m))).padStart(2, '0')}`; };
    return [back(from), back(to)];
  }
  if (fd === 1) {
    const months = (ty - fy) * 12 + (tm - fm) + 1;
    const pStart = new Date(Date.UTC(fy, fm - 1 - months, 1));
    const py = pStart.getUTCFullYear();
    const pm = pStart.getUTCMonth() + 1;
    const lastMonth = new Date(Date.UTC(py, pm - 1 + months - 1, 1));
    const ly = lastMonth.getUTCFullYear();
    const lm = lastMonth.getUTCMonth() + 1;
    const fullEnd = td === daysIn(ty, tm);
    const endDay = fullEnd ? daysIn(ly, lm) : Math.min(td, daysIn(ly, lm));
    return [pStart.toISOString().slice(0, 10), `${ly}-${String(lm).padStart(2, '0')}-${String(endDay).padStart(2, '0')}`];
  }
  const len = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
  return [addDays(from, -len), addDays(from, -1)];
}

admin.get('/analytics', ownerOr('analytics'), asyncRoute(async (req, res) => {
  const tz = process.env.BILLING_TZ || 'Asia/Dhaka';
  const today = billing.today();
  let from = String(req.query.from || '');
  let to = String(req.query.to || '');
  if (!ISO_DAY.test(from) || Number.isNaN(Date.parse(from))) from = `${today.slice(0, 8)}01`;
  if (!ISO_DAY.test(to) || Number.isNaN(Date.parse(to))) to = today;
  if (to < from) [from, to] = [to, from];
  if (Date.parse(to) - Date.parse(from) > 5 * 366 * 86400000) throw new HttpError(400, 'Choose a period of 5 years or less');
  const [pFrom, pTo] = previousPeriod(from, to);
  const bucket = (Date.parse(to) - Date.parse(from)) / 86400000 < 62 ? 'day' : 'month';
  // Sold by filter: everything counts only that team member's clients ('__none': clients with no Sold by).
  const sellers = (await query(
    "SELECT DISTINCT COALESCE(sold_by, '') AS s FROM users WHERE role = 'client' AND reseller_id IS NULL ORDER BY 1")).rows.map((r) => r.s);
  let seller = req.query.seller === undefined || req.query.seller === '' ? null : String(req.query.seller);
  if (seller === '__none') seller = '';
  if (seller !== null && !sellers.includes(seller)) throw new HttpError(400, 'Unknown team member');
  // The seller is one of the stored names (checked above), quoted as an SQL literal.
  const scopeCtes = seller === null ? '' : `users AS (SELECT * FROM users WHERE role = 'client' AND COALESCE(sold_by, '') = '${seller.replace(/'/g, "''")}'),
    direct_orders AS (SELECT * FROM direct_orders WHERE user_id IN (SELECT id FROM users)),
    direct_invoices AS (SELECT * FROM direct_invoices WHERE user_id IN (SELECT id FROM users))`;
  // Wraps a query so users / direct_orders / direct_invoices mean the filtered ones.
  const scoped = (sql) => {
    if (!scopeCtes) return sql;
    const t = sql.trimStart();
    return /^WITH\s/i.test(t) ? `WITH ${scopeCtes}, ${t.slice(5)}` : `WITH ${scopeCtes} ${t}`;
  };
  const sq = (sql, params) => query(scoped(sql), params);

  const local = (col) => `(${col} AT TIME ZONE '${tz.replace(/'/g, '')}')::date`;
  const sold = `o.inbox_type <> 'other' AND NOT (o.status = 'cancelled' AND o.activated_at IS NULL)`;
  // Flow figures between s (inclusive) and e (exclusive), as SQL date expressions.
  const flow = (sd, ed) => `
    (SELECT COALESCE(SUM(amount), 0) FROM direct_invoices WHERE status = 'paid' AND ${local('paid_at')} >= ${sd} AND ${local('paid_at')} < ${ed}) AS payments,
    (SELECT count(*) FROM direct_invoices WHERE status = 'paid' AND ${local('paid_at')} >= ${sd} AND ${local('paid_at')} < ${ed})::int AS payment_count,
    (SELECT COALESCE(SUM(amount), 0) FROM direct_invoices WHERE status <> 'void' AND COALESCE(issue_date, ${local('created_at')}) >= ${sd} AND COALESCE(issue_date, ${local('created_at')}) < ${ed}) AS invoiced,
    (SELECT count(*) FROM users WHERE role = 'client' AND reseller_id IS NULL AND ${local('created_at')} >= ${sd} AND ${local('created_at')} < ${ed})::int AS new_clients,
    (SELECT count(*) FROM direct_orders o WHERE ${local('o.created_at')} >= ${sd} AND ${local('o.created_at')} < ${ed})::int AS new_batches,
    (SELECT COALESCE(SUM(o.quantity), 0) FROM direct_orders o WHERE ${sold} AND ${local('o.created_at')} >= ${sd} AND ${local('o.created_at')} < ${ed})::int AS mailboxes_sold,
    (SELECT COALESCE(SUM(o.quantity * o.price_per_mailbox), 0) FROM direct_orders o WHERE ${sold} AND ${local('o.created_at')} >= ${sd} AND ${local('o.created_at')} < ${ed}) AS sold_value,
    (SELECT count(*) FROM direct_orders o WHERE o.status = 'cancelled' AND ${local('o.cancelled_at')} >= ${sd} AND ${local('o.cancelled_at')} < ${ed})::int AS cancellations,
    (SELECT COALESCE(SUM(o.quantity), 0) FROM direct_orders o WHERE o.inbox_type <> 'other' AND o.status = 'cancelled' AND ${local('o.cancelled_at')} >= ${sd} AND ${local('o.cancelled_at')} < ${ed})::int AS mailboxes_cancelled`;
  // Standing figures at the end of day before `cut` (exclusive).
  const activeAt = (cut) => `o.activated_at IS NOT NULL AND ${local('o.activated_at')} < ${cut}
    AND (o.status = 'active' OR (o.status = 'cancelled' AND ${local('o.cancelled_at')} >= ${cut}))`;
  const standing = (cut) => `
    (SELECT count(DISTINCT o.user_id) FROM direct_orders o WHERE ${activeAt(cut)})::int AS active_clients,
    (SELECT COALESCE(SUM(o.quantity * o.price_per_mailbox), 0) FROM direct_orders o WHERE ${activeAt(cut)}) AS mrr,
    (SELECT COALESCE(SUM(o.quantity), 0) FROM direct_orders o WHERE o.inbox_type <> 'other' AND ${activeAt(cut)})::int AS mailboxes`;
  const cutOf = (d, t = '$3') => `LEAST(${d}::date + 1, ${t}::date + 1)`;
  const step = bucket === 'day' ? "interval '1 day'" : "interval '1 month'";

  const [series, period, prev, outstanding, byType, topClients, recent, bySeller, sellerSeries] = await Promise.all([
    sq(`WITH b AS (
             SELECT g::date AS bs, LEAST((g + ${step})::date, $2::date + 1) AS be
               FROM generate_series(${bucket === 'day' ? '$1::date' : "date_trunc('month', $1::date)"}, $2::date, ${step}) g)
           SELECT to_char(b.bs, '${bucket === 'day' ? 'YYYY-MM-DD' : 'YYYY-MM'}') AS key, GREATEST(b.bs, $1::date) AS bs, b.be,
             ${flow('GREATEST(b.bs, $1::date)', 'b.be')}, ${standing('LEAST(b.be, $3::date + 1)')}
           FROM b ORDER BY b.bs`, [from, to, today]),
    sq(`SELECT ${flow('$1::date', '$2::date + 1')}, ${standing(cutOf('$2'))}`, [from, to, today]),
    sq(`SELECT ${flow('$1::date', '$2::date + 1')}, ${standing(cutOf('$2'))}`, [pFrom, pTo, today]),
    sq(`SELECT COALESCE(SUM(amount), 0) AS unpaid, count(*)::int AS unpaid_count,
             COALESCE(SUM(amount) FILTER (WHERE due_date < $1), 0) AS overdue,
             (count(*) FILTER (WHERE due_date < $1))::int AS overdue_count
           FROM direct_invoices WHERE status = 'unpaid'`, [today]),
    // Per mailbox type: sold in the period and the one before, and active at the end of the period.
    sq(`SELECT p.label, p.sort_order,
             COALESCE(SUM(o.quantity) FILTER (WHERE ${local('o.created_at')} BETWEEN $1 AND $2), 0)::int AS sold,
             COALESCE(SUM(o.quantity * o.price_per_mailbox) FILTER (WHERE ${local('o.created_at')} BETWEEN $1 AND $2), 0) AS sold_value,
             COALESCE(SUM(o.quantity) FILTER (WHERE ${local('o.created_at')} BETWEEN $3 AND $4), 0)::int AS prev_sold,
             COALESCE(SUM(o.quantity) FILTER (WHERE ${activeAt(cutOf('$2', '$5'))}), 0)::int AS active,
             COALESCE(SUM(o.quantity * o.price_per_mailbox) FILTER (WHERE ${activeAt(cutOf('$2', '$5'))}), 0) AS mrr
           FROM direct_orders o JOIN pricing p ON p.inbox_type = o.inbox_type
           WHERE ${sold} GROUP BY p.label, p.sort_order
           HAVING SUM(o.quantity) FILTER (WHERE ${local('o.created_at')} BETWEEN $1 AND $2 OR ${local('o.created_at')} BETWEEN $3 AND $4 OR (${activeAt(cutOf('$2', '$5'))})) > 0
           ORDER BY sold DESC, active DESC, p.sort_order`, [from, to, pFrom, pTo, today]),
    sq(`SELECT u.id, u.email, u.name, u.company,
             COALESCE(SUM(i.amount) FILTER (WHERE ${local('i.paid_at')} BETWEEN $1 AND $2), 0) AS this_period,
             COALESCE(SUM(i.amount) FILTER (WHERE ${local('i.paid_at')} BETWEEN $3 AND $4), 0) AS prev_period
           FROM direct_invoices i JOIN users u ON u.id = i.user_id
           WHERE i.status = 'paid' AND (${local('i.paid_at')} BETWEEN $1 AND $2 OR ${local('i.paid_at')} BETWEEN $3 AND $4)
           GROUP BY u.id, u.email, u.name, u.company ORDER BY this_period DESC, prev_period DESC LIMIT 10`, [from, to, pFrom, pTo]),
    sq(`SELECT i.id, i.amount, i.paid_at, i.description, u.email, u.company
           FROM direct_invoices i JOIN users u ON u.id = i.user_id
           WHERE i.status = 'paid' AND i.paid_at IS NOT NULL AND ${local('i.paid_at')} BETWEEN $1 AND $2
           ORDER BY i.paid_at DESC, i.id DESC LIMIT 15`, [from, to]),
    // Commission view: payments received and mailboxes sold per seller.
    sq(`WITH pay AS (
             SELECT COALESCE(u.sold_by, '') AS seller,
               COALESCE(SUM(i.amount) FILTER (WHERE ${local('i.paid_at')} BETWEEN $1 AND $2), 0) AS this_period,
               (count(*) FILTER (WHERE ${local('i.paid_at')} BETWEEN $1 AND $2))::int AS this_count,
               COALESCE(SUM(i.amount) FILTER (WHERE ${local('i.paid_at')} BETWEEN $3 AND $4), 0) AS prev_period,
               (count(*) FILTER (WHERE ${local('i.paid_at')} BETWEEN $3 AND $4))::int AS prev_count
             FROM direct_invoices i JOIN users u ON u.id = i.user_id
             WHERE i.status = 'paid' AND (${local('i.paid_at')} BETWEEN $1 AND $2 OR ${local('i.paid_at')} BETWEEN $3 AND $4) GROUP BY 1),
           mb AS (
             SELECT COALESCE(u.sold_by, '') AS seller,
               COALESCE(SUM(o.quantity) FILTER (WHERE ${local('o.created_at')} BETWEEN $1 AND $2), 0)::int AS sold,
               COALESCE(SUM(o.quantity) FILTER (WHERE ${local('o.created_at')} BETWEEN $3 AND $4), 0)::int AS prev_sold
             FROM direct_orders o JOIN users u ON u.id = o.user_id
             WHERE ${sold} AND (${local('o.created_at')} BETWEEN $1 AND $2 OR ${local('o.created_at')} BETWEEN $3 AND $4) GROUP BY 1)
           SELECT COALESCE(pay.seller, mb.seller) AS seller,
             COALESCE(pay.this_period, 0) AS this_period, COALESCE(pay.this_count, 0) AS this_count,
             COALESCE(pay.prev_period, 0) AS prev_period, COALESCE(pay.prev_count, 0) AS prev_count,
             COALESCE(mb.sold, 0) AS sold, COALESCE(mb.prev_sold, 0) AS prev_sold
           FROM pay FULL JOIN mb ON pay.seller = mb.seller
           ORDER BY this_period DESC, sold DESC`, [from, to, pFrom, pTo]),
    // Each team member, each day/month of the period: mailboxes sold and payments (only without a Sold by filter).
    seller !== null ? { rows: [] } : query(`WITH b AS (
             SELECT g::date AS bs, LEAST((g + ${step})::date, $2::date + 1) AS be
               FROM generate_series(${bucket === 'day' ? '$1::date' : "date_trunc('month', $1::date)"}, $2::date, ${step}) g),
           s AS (SELECT DISTINCT COALESCE(sold_by, '') AS seller FROM users WHERE role = 'client' AND reseller_id IS NULL)
           SELECT to_char(b.bs, '${bucket === 'day' ? 'YYYY-MM-DD' : 'YYYY-MM'}') AS key, s.seller,
             (SELECT COALESCE(SUM(o.quantity), 0) FROM direct_orders o JOIN users u ON u.id = o.user_id
               WHERE ${sold} AND COALESCE(u.sold_by, '') = s.seller AND ${local('o.created_at')} >= GREATEST(b.bs, $1::date) AND ${local('o.created_at')} < b.be)::int AS sold,
             (SELECT COALESCE(SUM(i.amount), 0) FROM direct_invoices i JOIN users u ON u.id = i.user_id
               WHERE i.status = 'paid' AND COALESCE(u.sold_by, '') = s.seller AND ${local('i.paid_at')} >= GREATEST(b.bs, $1::date) AND ${local('i.paid_at')} < b.be) AS payments
           FROM b CROSS JOIN s ORDER BY b.bs, s.seller`, [from, to]),
  ]);
  res.json({
    today, from, to, prevFrom: pFrom, prevTo: pTo, bucket, sellers, seller, sellerSeries: sellerSeries.rows,
    series: series.rows, period: period.rows[0], prev: prev.rows[0], outstanding: outstanding.rows[0],
    byType: byType.rows, topClients: topClients.rows, recentPayments: recent.rows, bySeller: bySeller.rows,
  });
}));

// Client / reseller locations (owner): last known city and country per profile,
// from where they accepted their invite and logged in.
admin.get('/locations', ownerOr('locations'), asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT u.id, u.email, u.name, u.company, u.role, u.reseller_id, u.password_set, u.city, u.region, u.country, u.country_code,
       u.block_vpn, r.brand_name AS reseller_name,
       CASE WHEN u.role = 'reseller' THEN NOT COALESCE((SELECT rr.active FROM resellers rr WHERE rr.user_id = u.id), true) ELSE u.access_blocked END AS access_blocked,
       (SELECT count(*) FROM login_events e WHERE e.user_id = u.id AND e.kind = 'vpn_blocked')::int AS vpn_blocked,
       (SELECT min(e.created_at) FROM login_events e WHERE e.user_id = u.id AND e.kind = 'invite') AS joined_at,
       (SELECT max(e.created_at) FROM login_events e WHERE e.user_id = u.id) AS last_seen,
       (SELECT e.ip FROM login_events e WHERE e.user_id = u.id AND e.kind <> 'vpn_blocked' AND e.ip <> '' ORDER BY e.created_at DESC LIMIT 1) AS last_ip,
       (SELECT count(*) FROM login_events e WHERE e.user_id = u.id AND e.kind = 'login')::int AS logins,
       (SELECT count(DISTINCT e.country) FROM login_events e WHERE e.user_id = u.id AND e.country <> '')::int AS countries
     FROM users u LEFT JOIN resellers r ON r.user_id = u.reseller_id
     WHERE u.role IN ('reseller', 'staff') OR (u.role = 'client' AND u.reseller_id IS NULL)
     ORDER BY last_seen DESC NULLS LAST, u.created_at DESC`);
  res.json({ people: rows });
}));

// Portal access on or off for one client, reseller or team member.
admin.patch('/access/:id', ownerOr('locations'), audited('edited', 'user', byParam, async (req, res) => {
  const id = Number(req.params.id) || 0;
  const blocked = req.body.blocked === true;
  const { rows: [u] } = await query("SELECT role FROM users WHERE id = $1 AND role IN ('client', 'reseller', 'staff')", [id]);
  if (!u) throw new HttpError(404, 'Person not found');
  if (u.role === 'reseller') await query('UPDATE resellers SET active = $2 WHERE user_id = $1', [id, !blocked]);
  else await query('UPDATE users SET access_blocked = $2 WHERE id = $1', [id, blocked]);
  res.json({ ok: true });
}));

// "Block VPN" on or off for one client, reseller or team member.
admin.patch('/locations/:id', ownerOr('locations'), audited('edited', 'user', byParam, async (req, res) => {
  const { rows: [u] } = await query(
    "UPDATE users SET block_vpn = $2 WHERE id = $1 AND role IN ('client', 'reseller', 'staff') RETURNING id",
    [Number(req.params.id) || 0, req.body.block_vpn === true]);
  if (!u) throw new HttpError(404, 'Person not found');
  res.json({ ok: true });
}));

admin.get('/locations/:id', ownerOr('locations'), asyncRoute(async (req, res) => {
  const { rows: events } = await query(
    `SELECT kind, ip, city, region, country, country_code, user_agent, vpn, created_at FROM login_events
      WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`, [Number(req.params.id) || 0]);
  res.json({ events });
}));

// A team member's own list of portals they may open (view only).
admin.get('/my-watch', ownerOr('watch'), asyncRoute(async (req, res) => {
  const ids = req.user.role === 'admin' ? [] : (req.user.watch_ids || []);
  const { rows } = ids.length ? await query(`SELECT id, email, name, company, role FROM users WHERE id = ANY($1)
    AND role IN ('client', 'reseller', 'staff', 'affiliate') ORDER BY role, lower(COALESCE(NULLIF(company, ''), NULLIF(name, ''), email))`, [ids]) : { rows: [] };
  res.json({ people: rows });
}));
admin.get('/team', ownerOnly, asyncRoute(async (req, res) => {
  const [members, invites, log] = await Promise.all([
    query("SELECT id, email, name, role, password_set, separated, domains_access, perms, watch_ids, created_at FROM users WHERE role IN ('admin', 'staff') ORDER BY role, created_at"),
    query(`SELECT id, email, name, separated, expires_at, created_at FROM invites
           WHERE role = 'staff' AND accepted_at IS NULL AND expires_at > now() ORDER BY created_at DESC`),
    query('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT 300'),
  ]);
  // People a team member can be allowed to watch (resellers' clients have no dashboard of their own).
  const { rows: watchable } = await query(`SELECT id, email, name, company, role FROM users
    WHERE role IN ('client', 'reseller', 'staff', 'affiliate') AND NOT (role = 'client' AND reseller_id IS NOT NULL) ORDER BY role, lower(COALESCE(NULLIF(company, ''), NULLIF(name, ''), email))`);
  res.json({ members: members.rows, invites: invites.rows, log: log.rows, perms: PERMS, watchable });
}));

admin.post('/team', ownerOnly, audited('invited', 'invite', (req, body) => (body ? body.id : null), async (req, res) => {
  const email = str(req.body.email, 200).toLowerCase();
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email');
  const { rows: [found] } = await query('SELECT role FROM users WHERE email = $1', [email]);
  if (found && found.role === 'client') throw new HttpError(400, 'That email belongs to a client. Use a different email for the team member.');
  if (found) throw new HttpError(400, 'That person is already on the team');
  const name = str(req.body.name, 200);
  const token = crypto.randomBytes(24).toString('base64url');
  const { rows: [created] } = await query(
    `INSERT INTO invites (email, name, company, token, expires_at, role, separated, block_vpn)
     VALUES ($1, $2, 'Mithmill', $3, now() + interval '${INVITE_DAYS} days', 'staff', $4, $5) RETURNING id`,
    [email, name, token, req.body.separated === true, req.body.block_vpn === true],
  );
  const link = `${baseUrl(req)}/#/invite/${token}`;
  const emailed = await sendMail({
    to: email,
    subject: 'You have been added to the Mithmill admin team',
    text: `Hi ${name || 'there'},\n\n${req.user.name || req.user.email} added you to the Mithmill client portal admin team. ` +
      `${req.body.separated === true ? 'You can add your own clients and manage their orders and invoices' : 'You can add clients, send invites and manage orders and invoices'}.\n\nSet your password here (valid for ${INVITE_DAYS} days):\n\n${link}\n\nMithmill`,
    heading: 'Join the MithMill admin team',
    cta: { label: 'Join the team', url: link },
    reason: 'You receive this because the MithMill account owner added you to the admin team.',
  });
  res.status(201).json({ id: created.id, link, emailed });
}));

// Separated: the team member only sees the clients they added themselves.
admin.patch('/team/:id', ownerOnly, audited('edited', 'user', byParam, async (req, res) => {
  if (req.body.perms !== undefined) {
    const perms = (Array.isArray(req.body.perms) ? req.body.perms : []).map(String).filter((k, i, a) => PERMS[k] && a.indexOf(k) === i);
    const { rows: [d] } = await query("UPDATE users SET perms = $2 WHERE id = $1 AND role = 'staff' RETURNING id", [Number(req.params.id), perms]);
    if (!d) throw new HttpError(400, 'Only team members can be given permissions');
    return res.json({ ok: true, perms });
  }
  if (req.body.watch_ids !== undefined) {
    const ids = [...new Set((Array.isArray(req.body.watch_ids) ? req.body.watch_ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))]
      .filter((n) => n !== Number(req.params.id)).slice(0, 5000);
    const { rows: ok } = ids.length ? await query(`SELECT id FROM users WHERE id = ANY($1) AND role IN ('client', 'reseller', 'staff', 'affiliate')
      AND NOT (role = 'client' AND reseller_id IS NOT NULL)`, [ids]) : { rows: [] };
    const keep = ok.map((x) => x.id);
    const { rows: [d] } = await query("UPDATE users SET watch_ids = $2 WHERE id = $1 AND role = 'staff' RETURNING id", [Number(req.params.id), keep]);
    if (!d) throw new HttpError(400, 'Only team members can be given this');
    return res.json({ ok: true, watch_ids: keep });
  }
  if (req.body.domains_access !== undefined) {
    const { rows: [d] } = await query("UPDATE users SET domains_access = $2 WHERE id = $1 AND role = 'staff' RETURNING id",
      [Number(req.params.id), req.body.domains_access === true]);
    if (!d) throw new HttpError(400, 'Only team members can be given access');
    return res.json({ ok: true });
  }
  const { rows: [u] } = await query("UPDATE users SET separated = $2 WHERE id = $1 AND role = 'staff' RETURNING id",
    [Number(req.params.id), req.body.separated === true]);
  if (!u) throw new HttpError(400, 'Only team members can be separated');
  res.json({ ok: true });
}));

admin.delete('/team/:id', ownerOnly, audited('deleted', 'user', byParam, async (req, res) => {
  const { rows: [u] } = await query('SELECT role FROM users WHERE id = $1', [Number(req.params.id)]);
  if (!u || u.role !== 'staff') throw new HttpError(400, 'Only team members can be removed');
  await query('DELETE FROM users WHERE id = $1', [Number(req.params.id)]);
  res.json({ ok: true });
}));

// Sends a sample of the branded email to the owner, to preview the design.
admin.post('/test-email', ownerOr('settings'), asyncRoute(async (req, res) => {
  const portal = baseUrl(req);
  const emailed = await sendMail({
    to: req.user.email,
    subject: 'Test email from your MithMill client portal',
    text: `Hi ${req.user.name || 'there'},\n\nThis is a test of the emails your clients and team receive from the MithMill client portal: ` +
      `invites, renewal reminders, invoices and order updates all use this design.\n\nOpen your portal: ${portal}\n\n${billing.PAYMENT_NOTE}\n\nMithmill`,
    heading: 'Your portal emails look like this',
    cta: { label: 'Open the portal', url: portal },
    note: billing.PAYMENT_NOTE,
  });
  if (!emailed) throw new HttpError(500, 'The email could not be sent. Check the SMTP settings on Render.');
  res.json({ ok: true, to: req.user.email });
}));

admin.post('/billing/run', asyncRoute(async (req, res) => {
  res.json(await billing.runBilling());
}));

// ---- resellers (owner only)
// A reseller logs in to their own portal and manages their clients' billing.
// The owner sets their branding and white-label switch here, and sees all
// their clients, batches and invoices; nothing in the reseller portal shows that.

const RESELLER_STATS = `
  (SELECT count(*) FROM users c WHERE c.reseller_id = u.id)::int AS clients,
  (SELECT count(*) FROM orders o JOIN users c ON c.id = o.user_id WHERE c.reseller_id = u.id AND o.status = 'active')::int AS active_batches,
  (SELECT COALESCE(SUM(o.quantity), 0) FROM orders o JOIN users c ON c.id = o.user_id
    WHERE c.reseller_id = u.id AND o.status = 'active' AND o.inbox_type <> 'other')::int AS mailboxes,
  (SELECT COALESCE(SUM(o.quantity * o.price_per_mailbox), 0) FROM orders o JOIN users c ON c.id = o.user_id
    WHERE c.reseller_id = u.id AND o.status = 'active') AS monthly,
  (SELECT COALESCE(SUM(i.amount), 0) FROM invoices i JOIN users c ON c.id = i.user_id
    WHERE c.reseller_id = u.id AND i.status = 'unpaid') AS unpaid`;

// A reseller's settings without the logo bytes or the SMTP password.
function resellerOut(r) {
  const { logo, smtp_pass: pass, ...rest } = r;
  return { ...rest, has_logo: Boolean(r.logo_type), has_smtp_pass: Boolean(pass) };
}

async function findReseller(id) {
  const { rows: [r] } = await query(
    `SELECT r.*, u.id, u.email, u.name, u.company, u.password_set, u.created_at,
       EXISTS (SELECT 1 FROM invites i WHERE i.email = u.email AND i.accepted_at IS NULL AND i.expires_at > now()) AS invited,
       ${RESELLER_STATS}
     FROM users u JOIN resellers r ON r.user_id = u.id WHERE u.id = $1 AND u.role = 'reseller'`, [Number(id) || 0]);
  if (!r) throw new HttpError(404, 'Reseller not found');
  return r;
}

async function inviteReseller(req, user) {
  const token = crypto.randomBytes(24).toString('base64url');
  await query('DELETE FROM invites WHERE email = $1 AND accepted_at IS NULL', [user.email]);
  await query(
    `INSERT INTO invites (email, name, company, token, expires_at, role)
     VALUES ($1, $2, $3, $4, now() + interval '${INVITE_DAYS} days', 'reseller')`,
    [user.email, user.name || '', user.company || '', token],
  );
  const link = `${baseUrl(req)}/#/invite/${token}`;
  const reset = Boolean(user.password_set);
  const emailed = await sendMail({
    to: user.email,
    subject: reset ? 'Reset your MithMill reseller portal password' : "You're invited to the MithMill reseller portal",
    text: reset
      ? `Hi ${user.name || 'there'},\n\nUse this link to set a new password for the MithMill reseller portal (valid for ${INVITE_DAYS} days):\n\n${link}\n\nMithmill`
      : `Hi ${user.name || 'there'},\n\nYou've been invited to the MithMill reseller portal, where you can add your clients and manage ` +
        `their mailboxes, invoices and renewals.\n\nSet your password here (valid for ${INVITE_DAYS} days):\n\n${link}\n\nMithmill`,
    heading: reset ? 'Reset your password' : "You're invited to the MithMill reseller portal",
    cta: { label: reset ? 'Set a new password' : 'Accept invitation', url: link },
    reason: 'You receive this because MithMill added you as a reseller.',
  });
  return { link, emailed, reset };
}

admin.get('/resellers', ownerOr('resellers'), asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT u.id, u.email, u.name, u.company, u.password_set, u.created_at,
       r.brand_name, r.white_label, r.active, r.logo_type <> '' AS has_logo, r.logo_version,
       EXISTS (SELECT 1 FROM invites i WHERE i.email = u.email AND i.accepted_at IS NULL AND i.expires_at > now()) AS invited,
       ${RESELLER_STATS}
     FROM users u JOIN resellers r ON r.user_id = u.id WHERE u.role = 'reseller' ORDER BY u.created_at DESC`);
  res.json({ resellers: rows, mailEnabled: mailEnabled() });
}));

// The address a reseller's domain must point to (CNAME), on Render.
const PORTAL_HOST = process.env.RENDER_EXTERNAL_HOSTNAME || 'mithmill-client-portal.onrender.com';

// Is the reseller's own domain set up? 1. DNS points here; 2. it answers over
// HTTPS (the domain is added in Render, which issues the certificate) with their brand.
admin.post('/resellers/:id/domain-check', ownerOr('resellers'), asyncRoute(async (req, res) => {
  const r = await findReseller(req.params.id);
  const d = r.custom_domain;
  if (!d) throw new HttpError(400, 'Save a custom domain first');
  const out = { domain: d, target: PORTAL_HOST, dns: { ok: false, found: '' }, https: { ok: false, error: '' } };
  try {
    const cname = await dnscheck.api.cname(d).catch(() => []);
    if (cname.length) {
      out.dns.found = `CNAME ${cname.join(', ')}`;
      out.dns.ok = cname.some((c) => c.toLowerCase().replace(/\.$/, '') === PORTAL_HOST);
    } else {
      const [mine, theirs] = await Promise.all([
        require('dns').promises.resolve4(PORTAL_HOST).catch(() => []),
        require('dns').promises.resolve4(d).catch(() => []),
      ]);
      out.dns.found = theirs.length ? `A ${theirs.join(', ')}` : 'no record';
      out.dns.ok = theirs.length > 0 && theirs.some((ip) => mine.includes(ip));
    }
  } catch (err) { out.dns.found = err.message; }
  try {
    const rr = await fetch(`https://${d}/api/brand-host`, { signal: AbortSignal.timeout(10000) });
    const data = await rr.json().catch(() => ({}));
    out.https.ok = rr.ok && data.brand && data.brand.id === r.id;
    if (!out.https.ok) out.https.error = rr.ok ? 'The domain reaches a server, but not this portal for this reseller' : `HTTP ${rr.status}`;
  } catch (err) {
    const code = (err.cause && err.cause.code) || '';
    out.https.error = /certificate|SSL|TLS|CERT/i.test(`${code} ${err.cause || err.message}`) ? 'No HTTPS certificate yet (add the domain in Render, then wait a few minutes)'
      : code === 'ENOTFOUND' ? 'The domain doesn\'t exist in DNS yet: add the CNAME record first'
        : code || err.message;
  }
  res.json(out);
}));

admin.get('/resellers/:id', ownerOr('resellers'), asyncRoute(async (req, res) => {
  const r = await findReseller(req.params.id);
  const [clients, orders, invoices] = await Promise.all([
    query(`SELECT u.id, u.email, u.name, u.company, u.created_at, u.password_set,
             EXISTS (SELECT 1 FROM invites i WHERE i.email = u.email AND i.accepted_at IS NULL AND i.expires_at > now()) AS invited,
             COALESCE(SUM(o.quantity) FILTER (WHERE o.status = 'active' AND o.inbox_type <> 'other'), 0)::int AS active_mailboxes,
             COALESCE(SUM(o.quantity * o.price_per_mailbox) FILTER (WHERE o.status = 'active'), 0) AS monthly,
             count(o.id)::int AS batch_count
           FROM users u LEFT JOIN orders o ON o.user_id = u.id
           WHERE u.reseller_id = $1 GROUP BY u.id ORDER BY u.created_at DESC`, [r.id]),
    query(`SELECT ${ORDER_COLUMNS}, o.user_id, u.email, u.company, u.name
           FROM orders o JOIN pricing p ON p.inbox_type = o.inbox_type JOIN users u ON u.id = o.user_id
           WHERE u.reseller_id = $1 ORDER BY (o.status = 'active') DESC, o.next_billing_date, o.id DESC`, [r.id]),
    query(`SELECT i.id, i.user_id, i.order_id, i.description, i.amount, i.issue_date, i.due_date, i.status, i.paid_at, i.created_at, u.email, u.company
           FROM invoices i JOIN users u ON u.id = i.user_id
           WHERE u.reseller_id = $1 ORDER BY (i.status = 'unpaid') DESC, i.due_date DESC, i.id DESC LIMIT 500`, [r.id]),
  ]);
  const { rows: [agreement] } = await query(
    'SELECT version, signer_name, signer_title, signed_at, ip FROM reseller_agreements WHERE reseller_id = $1 ORDER BY signed_at DESC LIMIT 1', [r.id]);
  res.json({ reseller: { ...resellerOut(r), custom_domain: r.custom_domain, portal_host: PORTAL_HOST }, clients: clients.rows, orders: orders.rows, invoices: invoices.rows, today: billing.today(),
    mailAccount: process.env.SMTP_USER || '', agreement: agreement || null, agreementVersion: policy.VERSION });
}));

admin.post('/resellers', ownerOr('resellers'), asyncRoute(async (req, res) => {
  const email = str(req.body.email, 200).toLowerCase();
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email');
  const { rows: [found] } = await query('SELECT role FROM users WHERE email = $1', [email]);
  if (found) throw new HttpError(400, `That email is already used by ${found.role === 'reseller' ? 'a reseller' : found.role === 'client' ? 'a client' : 'a team member'}`);
  const name = str(req.body.name, 200);
  const company = str(req.body.company, 200);
  const unusable = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
  const user = await inTransaction(async (client) => {
    const { rows: [u] } = await client.query(
      `INSERT INTO users (email, name, company, password_hash, password_set, role) VALUES ($1, $2, $3, $4, false, 'reseller') RETURNING *`,
      [email, name, company, unusable]);
    await client.query('INSERT INTO resellers (user_id, brand_name) VALUES ($1, $2)', [u.id, company || name]);
    return u;
  });
  const sent = await inviteReseller(req, user);
  await audit.record(req.user, 'added', `reseller ${company || name || email} <${email}>`, []);
  res.status(201).json({ id: user.id, ...sent });
}));

admin.post('/resellers/:id/invite', ownerOr('resellers'), asyncRoute(async (req, res) => {
  const r = await findReseller(req.params.id);
  res.json(await inviteReseller(req, r));
}));

const optEmail = (v, label) => {
  const e = str(v, 200).toLowerCase();
  if (e && !isEmail(e)) throw new HttpError(400, `${label} must be a valid email`);
  return e;
};
const optUrl = (v, label) => {
  const u = str(v, 300);
  if (u && !/^https?:\/\/\S+$/i.test(u)) throw new HttpError(400, `${label} must be a full link starting with https://`);
  return u;
};

admin.put('/resellers/:id', ownerOr('resellers'), asyncRoute(async (req, res) => {
  const r = await findReseller(req.params.id);
  const b = req.body;
  const v = {
    brand_name: b.brand_name === undefined ? r.brand_name : str(b.brand_name, 120),
    website: b.website === undefined ? r.website : optUrl(b.website, 'Website'),
    support_email: b.support_email === undefined ? r.support_email : optEmail(b.support_email, 'Support email'),
    payment_note: b.payment_note === undefined ? r.payment_note : str(b.payment_note, 3000),
    sender_name: b.sender_name === undefined ? r.sender_name : str(b.sender_name, 120),
    sender_email: b.sender_email === undefined ? r.sender_email : optEmail(b.sender_email, 'Sending email'),
    reply_to: b.reply_to === undefined ? r.reply_to : optEmail(b.reply_to, 'Reply-to email'),
    smtp_host: b.smtp_host === undefined ? r.smtp_host : str(b.smtp_host, 200),
    smtp_port: b.smtp_port === undefined ? r.smtp_port : Number(b.smtp_port) || 465,
    smtp_user: b.smtp_user === undefined ? r.smtp_user : str(b.smtp_user, 200),
    white_label: b.white_label === undefined ? r.white_label : Boolean(b.white_label),
    use_mixxbee: b.use_mixxbee === undefined ? r.use_mixxbee : Boolean(b.use_mixxbee),
    custom_domain: b.custom_domain === undefined ? r.custom_domain : (b.custom_domain ? dnscheck.clean(String(b.custom_domain)) || 'INVALID' : ''),
    active: b.active === undefined ? r.active : Boolean(b.active),
    monthly_commitment: b.monthly_commitment === undefined ? r.monthly_commitment
      : (b.monthly_commitment === '' || b.monthly_commitment === null ? null : Math.max(0, Math.round(Number(b.monthly_commitment)) || 0)),
  };
  if (!v.brand_name) throw new HttpError(400, 'Give the reseller a brand name');
  if (v.custom_domain === 'INVALID') throw new HttpError(400, 'Enter the domain only, e.g. portal.theirbrand.com');
  if (v.custom_domain && /(^|\.)(mithmill\.com|onrender\.com)$/i.test(v.custom_domain)) throw new HttpError(400, 'Use a domain the reseller owns, e.g. portal.theirbrand.com');
  if (v.custom_domain) {
    const { rows: [taken] } = await query('SELECT user_id FROM resellers WHERE lower(custom_domain) = $1 AND user_id <> $2', [v.custom_domain, r.id]);
    if (taken) throw new HttpError(400, 'Another reseller already uses that domain');
  }
  // Paying through Mixxbee is white-label with our processor: it needs their branding on.
  if (v.use_mixxbee) v.white_label = true;
  if (v.smtp_port < 1 || v.smtp_port > 65535) throw new HttpError(400, 'SMTP port must be a number like 465 or 587');
  // A new password replaces the stored one; clearing the server removes it.
  let pass = r.smtp_pass;
  if (typeof b.smtp_pass === 'string' && b.smtp_pass) pass = onboarding.encrypt(b.smtp_pass.slice(0, 500));
  if (!v.smtp_host) { v.smtp_user = ''; pass = null; }
  await query(
    `UPDATE resellers SET brand_name = $1, website = $2, support_email = $3, payment_note = $4, sender_name = $5,
       sender_email = $6, reply_to = $7, smtp_host = $8, smtp_port = $9, smtp_user = $10, smtp_pass = $11,
       white_label = $12, active = $13, monthly_commitment = $15, use_mixxbee = $16, custom_domain = $17 WHERE user_id = $14`,
    [v.brand_name, v.website, v.support_email, v.payment_note, v.sender_name, v.sender_email, v.reply_to,
     v.smtp_host, v.smtp_port, v.smtp_user, pass, v.white_label, v.active, r.id, v.monthly_commitment, v.use_mixxbee, v.custom_domain]);
  const changes = Object.entries(v).filter(([k, val]) => String(val) !== String(r[k]))
    .map(([k, val]) => ({ field: k.replace(/_/g, ' '), from: String(r[k] ?? ''), to: String(val) }));
  if (pass !== r.smtp_pass) changes.push({ field: 'smtp password', from: '', to: pass ? '(changed)' : '(removed)' });
  if (changes.length) await audit.record(req.user, 'edited', `reseller ${r.brand_name || r.email} <${r.email}>`, changes);
  res.json({ ok: true });
}));

// Logo for white-label emails and invoices: a PNG/JPEG/GIF/WebP up to 300 KB,
// sent as a data URL. null removes it.
admin.put('/resellers/:id/logo', ownerOr('resellers'), asyncRoute(async (req, res) => {
  const r = await findReseller(req.params.id);
  if (req.body.data_url === null) {
    await query("UPDATE resellers SET logo = NULL, logo_type = '', logo_version = logo_version + 1 WHERE user_id = $1", [r.id]);
    return res.json({ ok: true });
  }
  const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.data_url || ''));
  if (!m) throw new HttpError(400, 'Upload a PNG, JPG, GIF or WebP image');
  const data = Buffer.from(m[2], 'base64');
  if (data.length > 300 * 1024) throw new HttpError(400, 'The logo must be 300 KB or smaller');
  await query('UPDATE resellers SET logo = $1, logo_type = $2, logo_version = logo_version + 1 WHERE user_id = $3', [data, m[1], r.id]);
  await audit.record(req.user, 'edited', `reseller ${r.brand_name || r.email} <${r.email}>`, [{ field: 'logo', from: '', to: '(new logo)' }]);
  res.json({ ok: true });
}));

// Sends a sample of this reseller's white-label email to the owner (even with
// white-label off), through their mail server if one is set.
admin.post('/resellers/:id/test-email', ownerOr('resellers'), asyncRoute(async (req, res) => {
  const r = await findReseller(req.params.id);
  const brand = await brands.forReseller(r.id);
  const sent = await sendMail({
    to: req.user.email,
    subject: `Test email: how ${brand.name}'s clients see their emails`,
    text: `Hi there,\n\nThis is how renewal reminders and invoices look for ${brand.name}'s clients when white-label is on.` +
      `${brand.paymentNote ? `\n\n${brand.paymentNote}` : ''}\n\n${brand.name}`,
    heading: 'Your batch will renew in 7 days',
    note: brand.paymentNote || undefined,
    brand,
    reason: `Test email for the reseller ${brand.name}, sent from the MithMill admin panel.`,
  });
  if (!sent) throw new HttpError(502, 'The email could not be sent. Check the mail server settings.');
  res.json({ ok: true, to: req.user.email, via: brand.smtp ? 'their mail server' : 'the MithMill mail account' });
}));

// Reseller earnings: payout = invoice total - their cost. Earned counts paid
// invoices, pending unpaid ones; balance is earned minus payouts made.
async function resellerEarnings(resellerId) {
  const { rows: [e] } = await query(
    `SELECT COALESCE(SUM(i.amount - COALESCE(i.reseller_cost, 0)) FILTER (WHERE i.status = 'paid'), 0) AS earned,
            COALESCE(SUM(i.amount - COALESCE(i.reseller_cost, 0)) FILTER (WHERE i.status = 'unpaid'), 0) AS pending,
            COALESCE(SUM(i.amount) FILTER (WHERE i.status = 'paid'), 0) AS sales,
            COALESCE(SUM(i.reseller_cost) FILTER (WHERE i.status = 'paid'), 0) AS cost,
            (SELECT COALESCE(SUM(amount), 0) FROM reseller_payouts WHERE reseller_id = $1) AS paid_out
       FROM invoices i JOIN users u ON u.id = i.user_id WHERE u.reseller_id = $1`, [resellerId]);
  return { ...e, balance: Math.round((e.earned - e.paid_out) * 100) / 100 };
}

async function resellerPrices(resellerId) {
  const { rows } = await query(
    `SELECT p.inbox_type, p.label, p.price_per_mailbox AS standard, rp.price_per_mailbox AS price
       FROM pricing p LEFT JOIN reseller_pricing rp ON rp.inbox_type = p.inbox_type AND rp.reseller_id = $1
      WHERE p.active OR rp.price_per_mailbox IS NOT NULL ORDER BY p.sort_order`, [resellerId]);
  return rows;
}

admin.get('/resellers/:id/agreement.pdf', ownerOr('resellers'), asyncRoute(async (req, res) => {
  const r = await findReseller(req.params.id);
  const { rows: [a] } = await query('SELECT pdf, version FROM reseller_agreements WHERE reseller_id = $1 ORDER BY signed_at DESC LIMIT 1', [r.id]);
  if (!a) throw new HttpError(404, 'This reseller hasn\'t signed the agreement yet');
  res.attachment(`Mithmill-Reseller-Agreement-v${a.version}-${(r.brand_name || r.email).replace(/[^A-Za-z0-9]+/g, '-')}.pdf`).type('application/pdf').send(a.pdf);
}));

admin.get('/resellers/:id/payouts', ownerOr('resellers'), asyncRoute(async (req, res) => {
  const r = await findReseller(req.params.id);
  const { rows: payouts } = await query('SELECT * FROM reseller_payouts WHERE reseller_id = $1 ORDER BY paid_on DESC, id DESC', [r.id]);
  res.json({ earnings: await resellerEarnings(r.id), prices: await resellerPrices(r.id), payouts });
}));

// Their price per mailbox per month for each type; blank = the standard price.
// Unpaid invoices are re-costed; paid ones keep the cost they were paid at.
admin.put('/resellers/:id/pricing', ownerOr('resellers'), asyncRoute(async (req, res) => {
  const r = await findReseller(req.params.id);
  const prices = Array.isArray(req.body.prices) ? req.body.prices : [];
  const changes = [];
  for (const p of prices) {
    const type = str(p.inbox_type, 50);
    const { rows: [old] } = await query('SELECT price_per_mailbox FROM reseller_pricing WHERE reseller_id = $1 AND inbox_type = $2', [r.id, type]);
    if (p.price === null || p.price === '' || p.price === undefined) {
      if (old) { await query('DELETE FROM reseller_pricing WHERE reseller_id = $1 AND inbox_type = $2', [r.id, type]); changes.push({ field: type, from: billing.money(old.price_per_mailbox), to: 'standard price' }); }
      continue;
    }
    const price = Number(p.price);
    if (!(price >= 0)) throw new HttpError(400, 'Prices must be 0 or more');
    await query(
      `INSERT INTO reseller_pricing (reseller_id, inbox_type, price_per_mailbox)
       SELECT $1, inbox_type, $3 FROM pricing WHERE inbox_type = $2
       ON CONFLICT (reseller_id, inbox_type) DO UPDATE SET price_per_mailbox = EXCLUDED.price_per_mailbox`, [r.id, type, price]);
    if (!old || old.price_per_mailbox !== price) changes.push({ field: type, from: old ? billing.money(old.price_per_mailbox) : 'standard price', to: billing.money(price) });
  }
  const { rows: unpaid } = await query(
    "SELECT i.id FROM invoices i JOIN users u ON u.id = i.user_id WHERE u.reseller_id = $1 AND i.status = 'unpaid'", [r.id]);
  for (const { id } of unpaid) await billing.resellerCost(id);
  if (changes.length) await audit.record(req.user, 'edited', `reseller prices for ${r.brand_name || r.email}`, changes);
  res.json({ ok: true, recalculated: unpaid.length });
}));

admin.post('/resellers/:id/payouts', ownerOr('resellers'), asyncRoute(async (req, res) => {
  const r = await findReseller(req.params.id);
  const amount = Math.round(Number(req.body.amount) * 100) / 100;
  if (!(amount > 0)) throw new HttpError(400, 'Enter the amount paid');
  const paidOn = str(req.body.paid_on, 10) || billing.today();
  if (!DATE_RE.test(paidOn)) throw new HttpError(400, 'Paid on must be a date');
  const { rows: [p] } = await query(
    'INSERT INTO reseller_payouts (reseller_id, amount, paid_on, note) VALUES ($1, $2, $3, $4) RETURNING id',
    [r.id, amount, paidOn, str(req.body.note, 500)]);
  await audit.record(req.user, 'added', `payout of ${billing.money(amount)} to reseller ${r.brand_name || r.email}`, []);
  res.status(201).json({ id: p.id });
}));

admin.delete('/resellers/:id/payouts/:pid', ownerOr('resellers'), asyncRoute(async (req, res) => {
  const r = await findReseller(req.params.id);
  const { rowCount } = await query('DELETE FROM reseller_payouts WHERE id = $1 AND reseller_id = $2', [Number(req.params.pid) || 0, r.id]);
  if (!rowCount) throw new HttpError(404, 'Payout not found');
  await audit.record(req.user, 'deleted', `a payout to reseller ${r.brand_name || r.email}`, []);
  res.json({ ok: true });
}));

// ---- reseller portal: their own settings

const resellerRouter = express.Router();
resellerRouter.use(auth, (req, res, next) => (req.user.role === 'reseller' ? next() : next(new HttpError(403, 'Resellers only'))));

// The agreement: its text, the reseller's details and rates, and whether they've signed this version.
resellerRouter.get('/agreement', asyncRoute(async (req, res) => {
  const r = await findReseller(req.user.id);
  const prices = (await resellerPrices(r.id)).map((p) => ({ label: p.label, price: p.price === null ? p.standard : p.price }));
  res.json({
    title: policy.TITLE, version: policy.VERSION, blocks: policy.blocks(), signed: await signedAgreement(r.id),
    reseller: { brand: r.brand_name, name: r.name, email: r.email, commitment: r.monthly_commitment }, prices,
  });
}));

// Signing: the reseller's name and a signature image (uploaded or drawn).
// The signed PDF is stored and emailed to the reseller and to MithMill.
resellerRouter.post('/agreement', notWatching, asyncRoute(async (req, res) => {
  const r = await findReseller(req.user.id);
  if (await signedAgreement(r.id)) return res.json({ ok: true, already: true });
  const signerName = str(req.body.signer_name, 120);
  if (!signerName) throw new HttpError(400, 'Type your full name');
  if (req.body.agree !== true) throw new HttpError(400, 'Tick the box to confirm you agree');
  const m = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body.signature || ''));
  if (!m) throw new HttpError(400, 'Add your signature: upload a PNG or JPG image, or draw it');
  const signature = Buffer.from(m[2], 'base64');
  if (signature.length > 1024 * 1024) throw new HttpError(400, 'The signature image must be 1 MB or smaller');
  if (signature.length < 200) throw new HttpError(400, 'The signature looks empty. Please sign again.');
  const prices = (await resellerPrices(r.id)).map((p) => ({ label: p.label, price: p.price === null ? p.standard : p.price }));
  const signedAt = new Date();
  const signer = { name: signerName, title: str(req.body.signer_title, 120) };
  let pdf;
  try {
    pdf = await agreementPdf.build({
      reseller: { brand: r.brand_name, name: r.name, company: r.company, email: r.email, commitment: r.monthly_commitment },
      prices, signer, signedAt, ip: req.ip, signature,
    });
  } catch (err) {
    console.error('Agreement PDF failed:', err);
    throw new HttpError(400, 'That signature image couldn\'t be used. Please upload a PNG or JPG, or draw it instead.');
  }
  await query(
    `INSERT INTO reseller_agreements (reseller_id, version, signer_name, signer_title, signature, signature_type, ip, user_agent, pdf, signed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [r.id, policy.VERSION, signer.name, signer.title, signature, m[1], req.ip || '', str(req.get('user-agent'), 300), pdf, signedAt]);
  await audit.record(req.user, 'added', `signed Reseller Agreement v${policy.VERSION} (${r.brand_name || r.email})`,
    [{ field: 'Signed by', from: '', to: signer.name }]);

  const filename = `Mithmill-Reseller-Agreement-v${policy.VERSION}-${(r.brand_name || r.email).replace(/[^A-Za-z0-9]+/g, '-')}.pdf`;
  const attachments = [{ filename, content: pdf, contentType: 'application/pdf' }];
  const when = billing.prettyDate(signedAt.toISOString().slice(0, 10));
  await sendMail({
    to: r.email,
    subject: `Your signed ${policy.TITLE}`,
    text: `Hi ${r.name || signer.name},\n\nThank you for signing the ${policy.TITLE} (version ${policy.VERSION}) on ${when}. ` +
      `A copy of the signed agreement is attached as a PDF for your records.\n\nYour reseller dashboard is ready to use: ${baseUrl(req)}\n\nMithmill`,
    heading: 'Your signed reseller agreement',
    cta: { label: 'Open your dashboard', url: baseUrl(req) },
    attachments,
    reason: 'You receive this because you signed the Mithmill reseller agreement.',
  });
  const owners = [...new Set([ADMIN_EMAIL, ...(await activityRecipients())].filter(Boolean))];
  if (owners.length) {
    await sendMail({
      to: owners.join(', '),
      subject: `Reseller agreement signed: ${r.brand_name || r.email}`,
      text: `${signer.name}${signer.title ? ` (${signer.title})` : ''} signed the ${policy.TITLE} (version ${policy.VERSION}) for ` +
        `${r.brand_name || r.company || 'their business'} <${r.email}> on ${signedAt.toUTCString()} from IP ${req.ip || 'unknown'}.\n\n` +
        `The signed PDF is attached.\n\nReseller page: ${baseUrl(req)}/#/admin/resellers/${r.id}`,
      heading: 'Reseller agreement signed',
      cta: { label: 'Open the reseller', url: `${baseUrl(req)}/#/admin/resellers/${r.id}` },
      attachments,
      reason: 'You receive this because a reseller signed the Mithmill reseller agreement.',
    });
  }
  res.json({ ok: true });
}));

resellerRouter.get('/agreement.pdf', asyncRoute(async (req, res) => {
  const { rows: [a] } = await query('SELECT pdf, version FROM reseller_agreements WHERE reseller_id = $1 ORDER BY signed_at DESC LIMIT 1', [req.user.id]);
  if (!a) throw new HttpError(404, 'You haven\'t signed the agreement yet');
  res.attachment(`Mithmill-Reseller-Agreement-v${a.version}.pdf`).type('application/pdf').send(a.pdf);
}));

// Everything else in the reseller portal needs the signed agreement.
resellerRouter.use(requireAgreement);

resellerRouter.get('/settings', asyncRoute(async (req, res) => {
  const r = await findReseller(req.user.id);
  res.json({
    brand_name: r.brand_name, white_label: r.white_label || r.use_mixxbee, use_mixxbee: r.use_mixxbee, logo: r.logo_type ? `/brand/${r.id}/logo?v=${r.logo_version}` : null,
    website: r.website, support_email: r.support_email, payment_note: r.payment_note, sender_name: r.sender_name,
    reply_to: r.reply_to, sender_email: r.sender_email || (r.smtp_host ? r.smtp_user : ''), mailEnabled: mailEnabled(),
  });
}));

// With white-label on, a reseller sets what their clients' emails say: sender
// name, reply-to and support emails, and their payment details. Brand name,
// logo and mail server are set by MithMill.
resellerRouter.put('/settings', asyncRoute(async (req, res) => {
  const r = await findReseller(req.user.id);
  if (!r.white_label && !r.use_mixxbee) throw new HttpError(403, 'White-label is not turned on for your account. Please contact MithMill.');
  const b = req.body;
  const v = {
    sender_name: str(b.sender_name, 120),
    reply_to: optEmail(b.reply_to, 'Reply-to email'),
    support_email: optEmail(b.support_email, 'Support email'),
    payment_note: str(b.payment_note, 3000),
  };
  await query('UPDATE resellers SET sender_name = $1, reply_to = $2, support_email = $3, payment_note = $4 WHERE user_id = $5',
    [v.sender_name, v.reply_to, v.support_email, v.payment_note, r.id]);
  const changes = Object.entries(v).filter(([k, val]) => val !== r[k]).map(([k, val]) => ({ field: k.replace(/_/g, ' '), from: r[k] || '', to: val }));
  if (changes.length) await audit.record(req.user, 'edited', `reseller settings (${r.email})`, changes);
  res.json({ ok: true });
}));

// The reseller's Payouts page: earnings, their prices, a line per invoice and payouts received.
resellerRouter.get('/payouts', asyncRoute(async (req, res) => {
  const [invoices, payouts] = await Promise.all([
    query(`SELECT i.id, i.description, i.amount, i.reseller_cost, i.status, i.issue_date, i.paid_at, i.created_at, u.email, u.name, u.company
             FROM invoices i JOIN users u ON u.id = i.user_id
            WHERE u.reseller_id = $1 AND i.status <> 'void' ORDER BY COALESCE(i.issue_date, i.created_at::date) DESC, i.id DESC LIMIT 500`, [req.user.id]),
    query('SELECT id, amount, paid_on, note FROM reseller_payouts WHERE reseller_id = $1 ORDER BY paid_on DESC, id DESC', [req.user.id]),
  ]);
  res.json({ earnings: await resellerEarnings(req.user.id), prices: await resellerPrices(req.user.id), invoices: invoices.rows, payouts: payouts.rows });
}));

app.use('/api/reseller', shared);
app.use('/api/reseller', resellerRouter);

// Reseller logos, public so email clients can load them.
app.get('/brand/:id/logo', asyncRoute(async (req, res) => {
  const { rows: [r] } = await query("SELECT logo, logo_type FROM resellers WHERE user_id = $1 AND logo_type <> ''", [Number(req.params.id) || 0]);
  if (!r) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=86400').type(r.logo_type).send(r.logo);
}));



// ---------------------------------------------------------------- active domains
// Mithmill's own domains. Owner: all of them. Team members with access: the
// ones they added. Cancel marks them cancelled and emails the alert addresses.

const domainsAllowed = (req, res, next) => (req.user.role === 'admin' || (req.user.role === 'staff' && req.user.domains_access)
  ? next() : next(new HttpError(403, 'Not allowed')));
const domScope = (req, alias = 'd') => (req.user.role === 'admin' ? 'true' : `(${alias}.added_by = ${Number(req.user.id)} OR ${alias}.sold_by = ${Number(req.user.id)})`);
// The team member chosen as "sold by" (owner only); null when none / not a team member.
async function teamMemberId(v) {
  const id = Number(v) || 0;
  if (!id) return null;
  const { rows: [u] } = await query("SELECT id FROM users WHERE id = $1 AND role IN ('admin', 'staff')", [id]);
  if (!u) throw new HttpError(400, 'Choose a team member');
  return u.id;
}

admin.get('/active-domains', domainsAllowed, asyncRoute(async (req, res) => {
  const { rows } = await query(`SELECT d.*, a.name AS added_name, a.email AS added_email, c.name AS cancelled_name, c.email AS cancelled_email,
      s.name AS sold_name, s.email AS sold_email, ${PM_COLS},
      COALESCE((SELECT array_agg(t.tag_id ORDER BY t.tag_id) FROM active_domain_tags t JOIN domain_tags g ON g.id = t.tag_id
        WHERE t.domain_id = d.id AND g.owner_id = ${Number(req.user.id)}), '{}') AS tag_ids
    FROM active_domains d LEFT JOIN users a ON a.id = d.added_by LEFT JOIN users c ON c.id = d.cancelled_by LEFT JOIN users s ON s.id = d.sold_by
    LEFT JOIN postmaster_domains pd ON pd.domain = lower(d.domain)
    WHERE ${domScope(req)} ORDER BY d.status, d.created_on DESC NULLS LAST, d.domain`);
  const team = req.user.role === 'admin'
    ? (await query("SELECT id, name, email FROM users WHERE role IN ('admin', 'staff') ORDER BY role, name")).rows : [];
  const { rows: tags } = await query('SELECT id, name, color FROM domain_tags WHERE owner_id = $1 ORDER BY lower(name)', [req.user.id]);
  res.json({ rows, team, tags, today: billing.today() });
}));

app.get('/api/active-domains-template.csv', (req, res) => {
  res.type('text/csv').attachment('active-domains-sample.csv')
    .send('domain,users,created,provider,notes\nacmeoutreach.com,3,2026-10-01,Google Workspace,\ntryacmeoutreach.com,5,2026-10-12,Microsoft 365,Client X campaign\n');
});

// Add domains: CSV text (domain, users, created, provider, notes) or one per line.
admin.post('/active-domains', domainsAllowed, asyncRoute(async (req, res) => {
  const text = String(req.body.text || '').replace(/^﻿/, '');
  if (!text.trim()) throw new HttpError(400, 'Add at least one domain');
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const split = (l) => onboarding.parseCsv(l)[0] || [];
  const first = split(lines[0]).map((h) => String(h).toLowerCase().trim());
  const hasHeader = first.includes('domain');
  const col = (name, alts) => { const i = first.findIndex((h) => [name, ...alts].includes(h.replace(/[^a-z]/g, ''))); return i; };
  const idx = hasHeader
    ? { tags: col('tags', ['tag', 'labels', 'label']), domain: col('domain', ['domains']), users: col('users', ['user', 'usercount', 'mailboxes', 'inboxes', 'numberofusers']), created: col('created', ['createdon', 'creationdate', 'date', 'createdat']), provider: col('provider', ['type']), notes: col('notes', ['note']) }
    : { tags: -1, domain: 0, users: 1, created: 2, provider: 3, notes: 4 };
  const formDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.created || '')) ? req.body.created : null;
  const formUsers = Number.parseInt(req.body.users, 10);
  const items = [];
  const bad = [];
  for (const l of hasHeader ? lines.slice(1) : lines) {
    const c = split(l);
    const domain = dnscheck.clean(c[idx.domain]);
    if (!domain) { if (c[idx.domain]) bad.push(c[idx.domain]); continue; }
    const users = Number.parseInt(idx.users >= 0 ? c[idx.users] : '', 10);
    const created = idx.created >= 0 && c[idx.created] ? mailboxes.parseDate(c[idx.created]) : null;
    if (created === undefined) throw new HttpError(400, `Couldn't read the date "${c[idx.created]}" for ${domain}. Use a date like 8-Sep-25, 9 Oct 2026 or 2025-09-08.`);
    items.push({ domain, users: Number.isFinite(users) ? Math.max(0, users) : (Number.isFinite(formUsers) ? formUsers : 0),
      tags: idx.tags >= 0 ? String(c[idx.tags] || '').split(/[;,|]/).map((t) => t.trim()).filter(Boolean).slice(0, 10) : [],
      created: created || formDate || billing.today(), provider: (idx.provider >= 0 && String(c[idx.provider] || '').trim()) ? str(c[idx.provider], 80) : str(req.body.provider, 80), notes: idx.notes >= 0 ? str(c[idx.notes] || '', 300) : '' });
  }
  if (!items.length) throw new HttpError(400, bad.length ? `These aren't domains: ${bad.slice(0, 3).join(', ')}` : 'Add at least one domain');
  // Sold by: the owner may pick a team member; a team member's own domains are sold by them.
  const soldBy = req.user.role === 'admin' ? await teamMemberId(req.body.sold_by) : req.user.id;
  // Each line is a purchase: the same domain on another line (other users or
  // date) is another purchase and is kept. Only exact repeats (same domain,
  // users and date) that are already on the list are skipped, as many times as
  // they're there, so uploading a file twice doesn't double it.
  // A brief database lock (e.g. during a deploy) is retried rather than failing the upload.
  const q = async (sql, params) => {
    for (let i = 0; ; i++) {
      try { return await query(sql, params); } catch (err) {
        if (!['40P01', '40001', '55P03'].includes(err.code) || i >= 4) throw err;
        await new Promise((r) => setTimeout(r, 300 * (i + 1)));
      }
    }
  };
  const formTags = Array.isArray(req.body.tags) ? req.body.tags.map((t) => str(String(t), 40)).filter(Boolean).slice(0, 10) : [];
  let added = 0;
  const updated = 0;
  const taken = [];
  let skipped = 0;
  const key = (d, u, c) => `${d}|${u}|${c}`;
  const { rows: existing } = await q('SELECT lower(domain) AS domain, users_count, created_on FROM active_domains WHERE lower(domain) = ANY($1)',
    [[...new Set(items.map((i) => i.domain))]]);
  const have = new Map();
  for (const e of existing) { const k = key(e.domain, e.users_count, String(e.created_on).slice(0, 10)); have.set(k, (have.get(k) || 0) + 1); }
  for (const it of items) {
    const k = key(it.domain, it.users, it.created);
    if (have.get(k)) { have.set(k, have.get(k) - 1); skipped += 1; it.skip = true; continue; }
    const { rows: [ins] } = await q('INSERT INTO active_domains (domain, users_count, created_on, provider, notes, added_by, sold_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [it.domain, it.users, it.created, it.provider, it.notes, req.user.id, soldBy]);
    for (const name of [...it.tags, ...formTags]) {
      const tagId = await tagIdFor(name, req.user.id);
      if (tagId) await q('INSERT INTO active_domain_tags (domain_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [ins.id, tagId]);
    }
    added += 1;
  }
  if (added + updated) await audit.record(req.user, 'added', `${added + updated} active domain${added + updated === 1 ? '' : 's'}`,
    [{ field: 'Domains', from: '', to: items.filter((i) => !i.skip).slice(0, 10).map((i) => i.domain).join(', ') + (added + updated > 10 ? ` +${added + updated - 10} more` : '') }],
    { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  res.json({ added, updated, taken, skipped });
}));

admin.patch('/active-domains/:id', domainsAllowed, asyncRoute(async (req, res) => {
  const b = req.body;
  const users = Number.parseInt(b.users_count, 10);
  const created = b.created_on === undefined ? undefined : mailboxes.parseDate(b.created_on);
  if (created === undefined && b.created_on !== undefined) throw new HttpError(400, 'Use a date like 2026-11-01');
  const { rows: [d] } = await query(`UPDATE active_domains d SET users_count = COALESCE($2, users_count), created_on = COALESCE($3, created_on),
      provider = COALESCE($4, provider), notes = COALESCE($5, notes) WHERE id = $1 AND ${domScope(req)} RETURNING id`,
  [Number(req.params.id), Number.isFinite(users) ? Math.max(0, users) : null, created || null,
    b.provider === undefined ? null : str(b.provider, 80), b.notes === undefined ? null : str(b.notes, 300)]);
  if (!d) throw new HttpError(404, 'Domain not found');
  res.json({ ok: true });
}));

// A tag's id by name, created when it doesn't exist yet.
const TAG_COLORS = ['indigo', 'emerald', 'amber', 'rose', 'sky', 'violet', 'orange', 'teal', 'slate', 'pink'];
async function tagIdFor(name, userId, color) {
  const n = String(name || '').trim().slice(0, 40);
  if (!n) return null;
  const { rows: [t] } = await query('SELECT id FROM domain_tags WHERE owner_id = $2 AND lower(name) = lower($1)', [n, userId]);
  if (t) return t.id;
  const { rows: [{ count }] } = await query('SELECT count(*)::int AS count FROM domain_tags WHERE owner_id = $1', [userId]);
  const { rows: [c] } = await query(
    `INSERT INTO domain_tags (name, color, created_by, owner_id) VALUES ($1, $2, $3, $3)
     ON CONFLICT (owner_id, lower(name)) DO UPDATE SET name = domain_tags.name RETURNING id`,
    [n, TAG_COLORS.includes(color) ? color : TAG_COLORS[count % TAG_COLORS.length], userId]);
  return c.id;
}

admin.post('/active-domains/tags', domainsAllowed, asyncRoute(async (req, res) => {
  const name = str(req.body.name, 40);
  if (!name) throw new HttpError(400, 'Name the tag');
  const id = await tagIdFor(name, req.user.id, req.body.color);
  res.status(201).json({ id });
}));

admin.patch('/active-domains/tags/:id', domainsAllowed, asyncRoute(async (req, res) => {
  const name = req.body.name === undefined ? null : str(req.body.name, 40);
  if (name === '') throw new HttpError(400, 'Name the tag');
  const color = TAG_COLORS.includes(req.body.color) ? req.body.color : null;
  try {
    const r = await query('UPDATE domain_tags SET name = COALESCE($2, name), color = COALESCE($3, color) WHERE id = $1 AND owner_id = $4', [Number(req.params.id), name, color, req.user.id]);
    if (!r.rowCount) throw new HttpError(404, 'Tag not found');
  } catch (err) {
    if (err.code === '23505') throw new HttpError(400, 'There is already a tag with that name');
    throw err;
  }
  res.json({ ok: true });
}));

admin.delete('/active-domains/tags/:id', domainsAllowed, asyncRoute(async (req, res) => {
  const r = await query('DELETE FROM domain_tags WHERE id = $1 AND owner_id = $2', [Number(req.params.id), req.user.id]);
  if (!r.rowCount) throw new HttpError(404, 'Tag not found');
  res.json({ ok: true });
}));

// Add or remove a tag on domains (only domains the caller can see).
admin.post('/active-domains/tag', domainsAllowed, asyncRoute(async (req, res) => {
  let ids = (Array.isArray(req.body.ids) ? req.body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []).slice(0, 5000);
  // Or a pasted list of domain names: every purchase of each domain.
  let notFound = [];
  if (!ids.length && req.body.domains !== undefined) {
    const names = [...new Set(String(req.body.domains).split(/[\s,;]+/).map((d) => dnscheck.clean(d)).filter(Boolean))].slice(0, 5000);
    if (!names.length) throw new HttpError(400, 'Paste the domains to tag');
    const { rows: found } = await query(`SELECT id, lower(domain) AS domain FROM active_domains d WHERE lower(domain) = ANY($1) AND ${domScope(req)}`, [names]);
    ids = found.map((r) => r.id);
    const have = new Set(found.map((r) => r.domain));
    notFound = names.filter((n) => !have.has(n));
    if (!ids.length) throw new HttpError(400, `None of those domains are on your list${notFound.length ? ` (e.g. ${notFound.slice(0, 3).join(', ')})` : ''}`);
  }
  if (!ids.length) throw new HttpError(400, 'Select the domains');
  const tagId = req.body.tag_id ? Number(req.body.tag_id) : await tagIdFor(req.body.name, req.user.id);
  if (!tagId) throw new HttpError(400, 'Choose a tag');
  const { rows: [mine] } = await query('SELECT 1 FROM domain_tags WHERE id = $1 AND owner_id = $2', [tagId, req.user.id]);
  if (!mine) throw new HttpError(404, 'Tag not found');
  const { rows: visible } = await query(`SELECT id FROM active_domains d WHERE id = ANY($1) AND ${domScope(req)}`, [ids]);
  const vis = visible.map((r) => r.id);
  const r = req.body.remove === true
    ? await query('DELETE FROM active_domain_tags WHERE tag_id = $1 AND domain_id = ANY($2)', [tagId, vis])
    : await query('INSERT INTO active_domain_tags (domain_id, tag_id) SELECT unnest($2::int[]), $1 ON CONFLICT DO NOTHING', [tagId, vis]);
  res.json({ changed: r.rowCount, tag_id: tagId, matched: vis.length, notFound });
}));

const domIds = (v) => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []).slice(0, 5000);

// Cancel: marks them cancelled and emails the alert addresses (Settings) the
// list with each domain's creation date and users, to cancel them.
admin.post('/active-domains/cancel', domainsAllowed, asyncRoute(async (req, res) => {
  const ids = domIds(req.body.ids);
  if (!ids.length) throw new HttpError(400, 'Select the domains to cancel');
  const note = str(req.body.note, 1000);
  const { rows } = await query(`UPDATE active_domains d SET status = 'cancelled', cancelled_at = now(), cancelled_by = $2
    WHERE id = ANY($1) AND status = 'active' AND ${domScope(req)}
    RETURNING domain, users_count, created_on, provider, notes, (SELECT COALESCE(NULLIF(name, ''), email) FROM users WHERE id = d.sold_by) AS sold_by_name`, [ids, req.user.id]);
  if (!rows.length) throw new HttpError(400, 'Those domains are already cancelled');
  rows.sort((a, b) => String(a.created_on).localeCompare(String(b.created_on)) || a.domain.localeCompare(b.domain));
  const { rows: [setting] } = await query("SELECT value FROM settings WHERE key = 'overdue_alert_emails'");
  const to = String(setting ? setting.value : (process.env.OVERDUE_ALERT_EMAILS || 'mithun@mithmill.com'))
    .split(/[\s,;]+/).filter((e) => isEmail(e));
  const who = req.user.watchedBy ? `${req.user.watchedBy.name || 'Owner'} (as ${req.user.name || req.user.email})` : (req.user.name || req.user.email);
  const totalUsers = rows.reduce((n, r) => n + (r.users_count || 0), 0);
  const fmt = (d) => (d ? billing.prettyDate(String(d).slice(0, 10)) : 'unknown');
  const list = rows.map((r) => `- ${r.domain}: created ${fmt(r.created_on)}, ${r.users_count} user${r.users_count === 1 ? '' : 's'}${r.provider ? `, ${r.provider}` : ''}${r.sold_by_name ? `, sold by ${r.sold_by_name}` : ''}${r.notes ? ` (${r.notes})` : ''}`).join('\n');
  let emailed = false;
  if (to.length) {
    emailed = await sendMail({
      to: to.join(', '),
      subject: `Cancel ${rows.length} domain${rows.length === 1 ? '' : 's'}: marked cancelled by ${who}`,
      text: `${who} marked ${rows.length} domain${rows.length === 1 ? '' : 's'} (${totalUsers} user${totalUsers === 1 ? '' : 's'}) as cancelled in the client portal. Please cancel ${rows.length === 1 ? 'it' : 'them'}.\n\n${list}${note ? `\n\nNote: ${note}` : ''}\n\nActive domains: ${baseUrl(req)}/#/admin/active-domains`,
      heading: `Please cancel ${rows.length} domain${rows.length === 1 ? '' : 's'}`,
      cta: { label: 'Open Active domains', url: `${baseUrl(req)}/#/admin/active-domains` },
      reason: 'You receive this because your email is set for alerts in the client portal settings.',
    }).catch((err) => { console.warn('[active-domains] email failed:', err.message); return false; });
  }
  await audit.record(req.user, 'edited', `${rows.length} active domain${rows.length === 1 ? '' : 's'} marked cancelled`,
    [{ field: 'Domains', from: '', to: rows.slice(0, 10).map((r) => r.domain).join(', ') + (rows.length > 10 ? ` +${rows.length - 10} more` : '') }],
    { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  res.json({ cancelled: rows.length, emailed: Boolean(emailed), to });
}));

// Push domains to a team member's portal (sold by them), or unassign (owner only).
admin.post('/active-domains/assign', ownerOnly, asyncRoute(async (req, res) => {
  const ids = domIds(req.body.ids);
  if (!ids.length) throw new HttpError(400, 'Select the domains');
  const to = await teamMemberId(req.body.user_id);
  const r = await query('UPDATE active_domains SET sold_by = $2 WHERE id = ANY($1) RETURNING domain', [ids, to]);
  const { rows: [m] } = to ? await query('SELECT name, email FROM users WHERE id = $1', [to]) : { rows: [] };
  await audit.record(req.user, 'edited', `${r.rowCount} active domain${r.rowCount === 1 ? '' : 's'} ${m ? `pushed to ${m.name || m.email}` : 'unassigned'}`,
    [{ field: 'Domains', from: '', to: r.rows.slice(0, 10).map((x) => x.domain).join(', ') + (r.rowCount > 10 ? ` +${r.rowCount - 10} more` : '') }],
    { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  res.json({ assigned: r.rowCount, to: m ? (m.name || m.email) : null });
}));

admin.post('/active-domains/restore', domainsAllowed, asyncRoute(async (req, res) => {
  const ids = domIds(req.body.ids);
  const r = await query(`UPDATE active_domains d SET status = 'active', cancelled_at = NULL, cancelled_by = NULL WHERE id = ANY($1) AND ${domScope(req)}`, [ids]);
  res.json({ restored: r.rowCount });
}));

admin.post('/active-domains/delete', domainsAllowed, asyncRoute(async (req, res) => {
  const ids = domIds(req.body.ids);
  const r = await query(`DELETE FROM active_domains d WHERE id = ANY($1) AND ${domScope(req)} RETURNING domain`, [ids]);
  if (r.rowCount) {
    await audit.record(req.user, 'deleted', `${r.rowCount} active domain${r.rowCount === 1 ? '' : 's'}`,
      [{ field: 'Domains', from: r.rows.slice(0, 10).map((x) => x.domain).join(', '), to: '' }], { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  }
  res.json({ deleted: r.rowCount });
}));

// ---------------------------------------------------------------- pre-warmed inboxes
// Mithmill's own stock of warmed inboxes (admin panel: Pre-warmed). Owner and
// team; selling one to a client checks the team member may see that client.

const PW_STATUSES = ['warming', 'available', 'premium', 'sold'];
const pwIds = (v) => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []).slice(0, 5000);

admin.get('/prewarmed', asyncRoute(async (req, res) => {
  await prewarmed.advance({ maxAgeMs: 60 * 1000 }); // the minute tick keeps it current too
  const { rows } = await query(`SELECT p.id, p.email, p.domain, p.inbox_type, pr.label AS inbox_label, p.status, (p.totp_secret IS NOT NULL) AS has_2fa, p.sold_to_name, p.status_since, p.warmup_started,
      p.sold_to, p.sold_at, p.sold_from, p.created_at, u.email AS sold_email, u.name AS sold_name, u.company AS sold_company,
      x.expires_on, x.registrar, x.checked_at AS expiry_checked_at, x.error AS expiry_error, ${PM_COLS},
      (SELECT COALESCE(json_agg(json_build_object('sequencer_id', c.sequencer_id, 'label', s.label, 'provider', s.provider, 'status', c.status, 'error', c.error, 'updated_at', c.updated_at) ORDER BY s.id), '[]')
         FROM prewarmed_connections c JOIN sequencer_accounts s ON s.id = c.sequencer_id WHERE c.prewarmed_id = p.id) AS connections
    FROM prewarmed p LEFT JOIN pricing pr ON pr.inbox_type = p.inbox_type LEFT JOIN users u ON u.id = p.sold_to
    LEFT JOIN domain_expiry x ON x.domain = p.domain LEFT JOIN postmaster_domains pd ON pd.domain = lower(p.domain)
    ORDER BY p.status_since DESC, p.email`);
  const { rows: types } = await query("SELECT inbox_type, label FROM pricing WHERE inbox_type <> 'other' ORDER BY sort_order");
  res.json({ rows, types, warmupDays: prewarmed.WARMUP_DAYS, premiumAfterDays: prewarmed.PREMIUM_AFTER_DAYS, today: billing.today(), handoff: await handoff.summary().then(({ deskList, ...x }) => x).catch(() => null) });
}));

app.get('/api/prewarmed-template.csv', (req, res) => {
  res.type('text/csv').attachment('prewarmed-inboxes-sample.csv')
    .send('email,password,type,warmup started,2fa,client\nanna@getacmeflow.com,Aw#7kQ2m!vX,Google Pre Warmed,2026-11-01,g4h6 kydc otad x5kw lrol c4jq it2f qrhl,\nben@getacmeflow.com,Bn$4pL9w@zR,Google Pre Warmed,2026-11-01,eico tmyq cjaj j6ts vgch biuv 6wls e247,Acme Inc\nchris@tryacmeflow.com,Cr!8tN3q#bK,Microsoft Pre Warmed,2026-10-20,,\n');
});

// Rows with a client go straight to Sold. When the name (company, name or
// email) matches one portal client, the inbox is theirs and by default goes
// into their Mailboxes; otherwise only the name is kept on the sale. Rows
// without a client start in the chosen stage (Available by default).
async function matchClients(req, names) {
  const want = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  if (!want.length) return { matched: new Map(), unknown: [], ambiguous: [] };
  const { rows: clients } = await query("SELECT id, email, name, company FROM users WHERE role = 'client'");
  const out = new Map();
  const unknown = [];
  const ambiguous = [];
  for (const n of want) {
    const k = n.toLowerCase();
    const hits = clients.filter((c) => [c.email, c.company, c.name].some((v) => v && String(v).trim().toLowerCase() === k));
    const byEmail = hits.filter((c) => c.email.toLowerCase() === k);
    const pick = byEmail.length === 1 ? byEmail : hits;
    if (!pick.length) unknown.push(n); else if (pick.length > 1) ambiguous.push(n); else out.set(k, pick[0]);
  }
  for (const c of out.values()) await assertClient(req, c.id);
  return { matched: out, unknown, ambiguous };
}

// Stock is only pre-warmed: Google types are Google Pre Warmed, Microsoft ones Microsoft Pre Warmed.
function prewarmType(type, types) {
  if (!type || /pre_?warm/.test(type)) return type;
  const want = /^(azure|m365|microsoft|outlook|office)/.test(type) ? 'microsoft_pre_warmed' : /^(google|gmail|gsuite)/.test(type) ? 'google_pre_warmed' : null;
  return want && types.some((t) => t.inbox_type === want) ? want : type;
}
admin.post('/prewarmed', asyncRoute(async (req, res) => {
  let list;
  try { list = mailboxes.parse(req.body.csv); } catch (err) { throw new HttpError(400, err.message); }
  const types = await domainTypes();
  const formType = req.body.inbox_type ? matchType(req.body.inbox_type, types, { prewarm: true }) : null;
  const unknown = [...new Set(list.filter((m) => m.type && !matchType(m.type, types, { prewarm: true })).map((m) => m.type))];
  if (unknown.length) throw new HttpError(400, `Unknown mailbox type: ${unknown.slice(0, 3).map((t) => `"${t}"`).join(', ')}. Use one of: ${types.map((t) => t.label).join(', ')}`);
  const { matched: clients, unknown: unlisted, ambiguous } = await matchClients(req, list.map((m) => m.client || ''));
  const toMailboxes = req.body.add_to_mailboxes !== false;
  const stage = req.body.status === 'warming' ? 'warming' : 'available';
  const startForm = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.started || '')) ? req.body.started : null;
  let added = 0;
  let updated = 0;
  const sold = new Map(); // client id -> { client, rows }
  let namesSold = 0; // sold to names that aren't portal clients
  await inTransaction(async (db) => {
    for (const m of list) {
      const start = m.created || startForm || billing.today();
      const type = prewarmType((m.type && matchType(m.type, types, { prewarm: true })) || formType || null, types);
      const password = onboarding.encrypt(m.password);
      const secret = m.totp ? sealTotp(m.totp) : null;
      const client = m.client ? clients.get(m.client.toLowerCase()) : null;
      const nameOnly = m.client && !client ? m.client.slice(0, 120) : null;
      const { rows: [row] } = await db.query(
        `INSERT INTO prewarmed (email, password, domain, inbox_type, status, status_since, warmup_started, totp_secret)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7::date, $8)
         ON CONFLICT (email) DO UPDATE SET password = EXCLUDED.password, inbox_type = COALESCE(EXCLUDED.inbox_type, prewarmed.inbox_type),
           totp_secret = COALESCE(EXCLUDED.totp_secret, prewarmed.totp_secret),
           -- A row with its own warm-up date resets an unsold inbox's date and stage (fixes a wrong earlier upload).
           warmup_started = CASE WHEN $9 AND prewarmed.status <> 'sold' THEN EXCLUDED.warmup_started ELSE prewarmed.warmup_started END,
           status = CASE WHEN $9 AND prewarmed.status <> 'sold' THEN EXCLUDED.status ELSE prewarmed.status END,
           status_since = CASE WHEN $9 AND prewarmed.status <> 'sold' THEN EXCLUDED.status_since ELSE prewarmed.status_since END
         RETURNING id, (xmax = 0) AS inserted, status, totp_secret`,
        [m.email, password, m.email.split('@')[1].toLowerCase(), type, stage, start, start, secret, Boolean(m.created)]);
      if (row.inserted) added += 1; else updated += 1;
      if (client) {
        await db.query(`UPDATE prewarmed SET sold_from = CASE WHEN status = 'sold' THEN sold_from ELSE status END, status = 'sold',
            status_since = CASE WHEN status = 'sold' AND sold_to = $2 THEN status_since ELSE now() END,
            sold_at = CASE WHEN status = 'sold' AND sold_to = $2 THEN sold_at ELSE now() END, sold_to = $2, sold_to_name = NULL WHERE id = $1`, [row.id, client.id]);
        if (toMailboxes) {
          await db.query(
            `INSERT INTO mailboxes (user_id, email, password, is_admin, inbox_type, created_on, totp_secret, totp_set_at) VALUES ($1, $2, $3, false, $4, $5, $6, CASE WHEN $6::bytea IS NULL THEN NULL ELSE now() END)
             ON CONFLICT (user_id, email) DO UPDATE SET password = EXCLUDED.password, inbox_type = COALESCE(EXCLUDED.inbox_type, mailboxes.inbox_type),
               totp_secret = COALESCE(EXCLUDED.totp_secret, mailboxes.totp_secret), totp_set_at = COALESCE(EXCLUDED.totp_set_at, mailboxes.totp_set_at), updated_at = now()`,
            [client.id, m.email, password, type, start, row.totp_secret]);
        }
        const e = sold.get(client.id) || { client, rows: [] };
        e.rows.push({ email: m.email, inbox_type: type });
        sold.set(client.id, e);
      } else if (nameOnly) {
        await db.query(`UPDATE prewarmed SET sold_from = CASE WHEN status = 'sold' THEN sold_from ELSE status END, status = 'sold',
            status_since = CASE WHEN status = 'sold' AND sold_to_name = $2 THEN status_since ELSE now() END,
            sold_at = CASE WHEN status = 'sold' AND sold_to_name = $2 THEN sold_at ELSE now() END, sold_to = NULL, sold_to_name = $2 WHERE id = $1`, [row.id, nameOnly]);
        namesSold += 1;
      }
    }
  });
  if (toMailboxes) {
    for (const { client, rows } of sold.values()) {
      await domainsFromMailboxes(client.id, rows, null).catch((err) => console.warn('[prewarmed] domains:', err.message));
    }
  }
  const moved = await prewarmed.advance();
  const soldCount = [...sold.values()].reduce((n, e) => n + e.rows.length, 0) + namesSold;
  const names = [...new Set([...unlisted, ...ambiguous])];
  await audit.record(req.user, 'added', `${list.length} pre-warmed inbox${list.length === 1 ? '' : 'es'}`,
    [{ field: 'Uploaded', from: '', to: `${added} new, ${updated} updated${soldCount ? `, ${soldCount} sold to ${[...[...sold.values()].map((e) => e.client.company || e.client.name || e.client.email), ...names].join(', ')}` : ''}` }],
    { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  prewarmed.checkExpiry().catch((err) => console.warn('[prewarmed] expiry check failed:', err.message));
  res.json({ added, updated, moved, sold: soldCount, clients: sold.size, unlisted: names, with2fa: list.filter((m) => m.totp).length });
}));

admin.get('/prewarmed/:id/code', asyncRoute(async (req, res) => {
  codeLimit(req);
  const { rows: [r] } = await query('SELECT email, totp_secret FROM prewarmed WHERE id = $1', [Number(req.params.id) || 0]);
  if (!r) throw new HttpError(404, 'Inbox not found');
  const cfg = openTotp(r.totp_secret);
  if (!cfg) throw new HttpError(404, 'No 2FA key for this inbox');
  res.json({ email: r.email, ...totp.current(cfg) });
}));

admin.get('/prewarmed/:id/password', asyncRoute(async (req, res) => {
  const { rows: [r] } = await query('SELECT password FROM prewarmed WHERE id = $1', [Number(req.params.id) || 0]);
  if (!r) throw new HttpError(404, 'Inbox not found');
  res.json({ password: onboarding.decrypt(r.password) });
}));

// Tag inboxes as sold to a client; by default they're also added to the
// client's Mailboxes (and their domains to the client's Domains).
admin.post('/prewarmed/sell', asyncRoute(async (req, res) => {
  const ids = pwIds(req.body.ids);
  if (!ids.length) throw new HttpError(400, 'Select the inboxes to sell');
  const client = await assertClient(req, req.body.user_id);
  const { rows: list } = await query("SELECT * FROM prewarmed WHERE id = ANY($1) AND (status <> 'sold' OR sold_to IS NULL)", [ids]);
  if (!list.length) throw new HttpError(400, 'Those inboxes are already sold');
  await inTransaction(async (db) => {
    for (const p of list) {
      await db.query("UPDATE prewarmed SET status = 'sold', sold_from = CASE WHEN status = 'sold' THEN sold_from ELSE status END, status_since = now(), sold_to = $2, sold_to_name = NULL, sold_at = now() WHERE id = $1", [p.id, client.id]);
      if (req.body.add_to_mailboxes !== false) {
        await db.query(
          `INSERT INTO mailboxes (user_id, email, password, is_admin, inbox_type, created_on, totp_secret, totp_set_at) VALUES ($1, $2, $3, false, $4, $5, $6, CASE WHEN $6::bytea IS NULL THEN NULL ELSE now() END)
           ON CONFLICT (user_id, email) DO UPDATE SET password = EXCLUDED.password, inbox_type = COALESCE(EXCLUDED.inbox_type, mailboxes.inbox_type),
             totp_secret = COALESCE(EXCLUDED.totp_secret, mailboxes.totp_secret), totp_set_at = COALESCE(EXCLUDED.totp_set_at, mailboxes.totp_set_at), updated_at = now()`,
          [client.id, p.email, p.password, p.inbox_type, p.warmup_started, p.totp_secret]);
      }
    }
  });
  if (req.body.add_to_mailboxes !== false) {
    await domainsFromMailboxes(client.id, list.map((p) => ({ email: p.email, inbox_type: p.inbox_type })), null).catch((err) => console.warn('[prewarmed] domains:', err.message));
  }
  await audit.record(req.user, 'edited', `${list.length} pre-warmed inbox${list.length === 1 ? '' : 'es'} sold to ${client.company || client.name || client.email} <${client.email}>`,
    [{ field: 'Inboxes', from: '', to: list.slice(0, 10).map((p) => p.email).join(', ') + (list.length > 10 ? ` +${list.length - 10} more` : '') }],
    { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  res.json({ sold: list.length, client: client.company || client.name || client.email });
}));

// Move inboxes to a stage by hand (e.g. back to Available after a sale fell through).
admin.post('/prewarmed/move', asyncRoute(async (req, res) => {
  const ids = pwIds(req.body.ids);
  const status = String(req.body.status || '');
  if (!ids.length || !PW_STATUSES.includes(status) || status === 'sold') throw new HttpError(400, 'Choose inboxes and a stage');
  const r = await query("UPDATE prewarmed SET unsold_at = CASE WHEN status = 'sold' THEN now() ELSE unsold_at END, status = $2, status_since = now(), sold_to = NULL, sold_to_name = NULL, sold_at = NULL, sold_from = NULL WHERE id = ANY($1)", [ids, status]);
  res.json({ moved: r.rowCount });
}));

// Mark sold inboxes unsold: back to Warming up (still inside its warm-up days) or
// Available (warm-up done), and optionally out of the client's Mailboxes.
admin.post('/prewarmed/unsell', asyncRoute(async (req, res) => {
  const ids = pwIds(req.body.ids);
  if (!ids.length) throw new HttpError(400, 'Select the sold inboxes to mark unsold');
  const remove = req.body.remove_from_portal === true;
  const { rows: list } = await query(
    `SELECT p.id, p.email, p.sold_to, p.sold_to_name, u.company, u.name, u.email AS client_email
       FROM prewarmed p LEFT JOIN users u ON u.id = p.sold_to WHERE p.id = ANY($1) AND p.status = 'sold'`, [ids]);
  if (!list.length) throw new HttpError(400, 'None of those inboxes are sold');
  let removed = 0;
  const counts = { warming: 0, available: 0 };
  await inTransaction(async (db) => {
    for (const p of list) {
      const { rows: [r] } = await db.query(
        `UPDATE prewarmed SET
            status = CASE WHEN warmup_started IS NOT NULL AND warmup_started + ${prewarmed.WARMUP_DAYS} > current_date THEN 'warming' ELSE 'available' END,
            status_since = CASE WHEN warmup_started IS NOT NULL AND warmup_started + ${prewarmed.WARMUP_DAYS} > current_date THEN warmup_started::timestamptz ELSE now() END,
            sold_to = NULL, sold_to_name = NULL, sold_at = NULL, sold_from = NULL, unsold_at = now()
          WHERE id = $1 RETURNING status`, [p.id]);
      counts[r.status] += 1;
      if (remove && p.sold_to) {
        const d = await db.query('DELETE FROM mailboxes WHERE user_id = $1 AND lower(email) = lower($2)', [p.sold_to, p.email]);
        removed += d.rowCount;
      }
    }
  });
  const who = [...new Set(list.map((p) => p.company || p.name || p.client_email || p.sold_to_name || 'unknown client'))].join(', ');
  await audit.record(req.user, 'edited', `${list.length} pre-warmed inbox${list.length === 1 ? '' : 'es'} marked unsold (were sold to ${who})${remove ? `; ${removed} removed from the client's Mailboxes` : ''}`,
    [{ field: 'Inboxes', from: '', to: list.slice(0, 10).map((p) => p.email).join(', ') + (list.length > 10 ? ` +${list.length - 10} more` : '') }],
    { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  res.json({ unsold: list.length, warming: counts.warming, available: counts.available, removed });
}));

admin.post('/prewarmed/delete', asyncRoute(async (req, res) => {
  const ids = pwIds(req.body.ids);
  const r = await query('DELETE FROM prewarmed WHERE id = ANY($1)', [ids]);
  await audit.record(req.user, 'deleted', `${r.rowCount} pre-warmed inbox${r.rowCount === 1 ? '' : 'es'}`, [], { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  res.json({ deleted: r.rowCount });
}));

// CSV of chosen inboxes, with passwords (for handing over or importing elsewhere).
admin.post('/prewarmed/export', asyncRoute(async (req, res) => {
  const ids = pwIds(req.body.ids);
  if (!ids.length) throw new HttpError(400, 'Select the inboxes to download');
  const { rows } = await query(`SELECT p.email, p.password, p.totp_secret, p.domain, pr.label AS type, p.status, p.warmup_started, x.expires_on,
      u.company, u.name, u.email AS client_email, p.sold_to_name, p.sold_at
    FROM prewarmed p LEFT JOIN pricing pr ON pr.inbox_type = p.inbox_type LEFT JOIN domain_expiry x ON x.domain = p.domain
    LEFT JOIN users u ON u.id = p.sold_to WHERE p.id = ANY($1) ORDER BY x.expires_on NULLS LAST, p.domain, p.email`, [ids]);
  const stage = { warming: 'Warming up', available: 'Available', premium: 'Premium warm-up', sold: 'Sold' };
  const d = (v) => (v ? new Date(v).toISOString().slice(0, 10) : '');
  const keyOf = (b) => { const c = openTotp(b); return c ? totp.base32Encode(totp.base32Decode(c.secret)).toLowerCase().replace(/(.{4})/g, '$1 ').trim() : ''; };
  const csv = onboarding.toCsv([['email', 'password', '2fa', 'domain', 'type', 'stage', 'warmup started', 'domain expires', 'sold to', 'sold on'],
    ...rows.map((r) => [r.email, onboarding.decrypt(r.password), keyOf(r.totp_secret), r.domain, r.type || '', stage[r.status] || r.status, d(r.warmup_started), d(r.expires_on),
      r.client_email ? `${r.company || r.name || ''} <${r.client_email}>`.trim() : r.sold_to_name || '', d(r.sold_at)])]);
  await audit.record(req.user, 'edited', `Downloaded ${rows.length} pre-warmed inbox${rows.length === 1 ? '' : 'es'} (with passwords)`, [], { recipients: await activityRecipients(), appUrl: baseUrl(req) });
  res.type('text/csv').attachment(`prewarmed-inboxes-${billing.today()}.csv`).send(csv);
}));

admin.post('/prewarmed/check-expiry', asyncRoute(async (req, res) => {
  const { rows } = await query('SELECT DISTINCT domain FROM prewarmed');
  prewarmed.checkExpiry({ force: rows.map((r) => r.domain) }).catch((err) => console.warn('[prewarmed] expiry check failed:', err.message));
  res.json({ checking: rows.length });
}));

// ---- Email clients (offer emails to every direct client; owner only)
function broadcastInput(b) {
  const subject = String(b.subject || '').trim();
  const body = String(b.body || '').replace(/\r\n/g, '\n').trim();
  const ctaLabel = String(b.cta_label || '').trim().slice(0, 60);
  const ctaUrl = String(b.cta_url || '').trim();
  if (!subject) throw new HttpError(400, 'Add a subject line');
  if (subject.length > 200) throw new HttpError(400, 'The subject is too long (200 characters max)');
  if (!body) throw new HttpError(400, 'Write the email body');
  if (body.length > 20000) throw new HttpError(400, 'The email is too long');
  if (ctaUrl && !/^https?:\/\/\S+$/i.test(ctaUrl)) throw new HttpError(400, 'The button link must start with https://');
  if (Boolean(ctaLabel) !== Boolean(ctaUrl)) throw new HttpError(400, 'Give the button both a label and a link, or leave both empty');
  return { subject, body, ctaLabel, ctaUrl };
}
admin.get('/broadcasts', ownerOr('broadcasts'), asyncRoute(async (req, res) => {
  res.json({ ...(await broadcast.summary()), segments: broadcast.SEGMENTS, history: await broadcast.history(), mailEnabled: mailEnabled(), me: req.user.email });
}));
admin.get('/broadcasts/audience', ownerOr('broadcasts'), asyncRoute(async (req, res) => {
  const segs = String(req.query.segments || '').split(',');
  const rows = (await broadcast.audience()).filter((r) => segs.includes(r.segment));
  res.json({ people: rows.map((r) => ({ email: r.email, name: r.name, company: r.company, segment: r.segment, opted_out: r.marketing_opt_out })) });
}));
admin.post('/broadcasts/preview', ownerOr('broadcasts'), asyncRoute(async (req, res) => {
  const v = broadcastInput(req.body);
  const sample = { user_id: req.user.id, email: req.user.email, name: req.body.sample_name || req.user.name || '', company: req.body.sample_company || '' };
  const m = broadcast.message({ subject: v.subject, body: v.body, cta_label: v.ctaLabel, cta_url: v.ctaUrl }, sample);
  res.json({ subject: m.subject, html: mailHtml(m) });
}));
admin.post('/broadcasts/test', ownerOr('broadcasts'), asyncRoute(async (req, res) => {
  const v = broadcastInput(req.body);
  if (!mailEnabled()) throw new HttpError(400, 'Email sending is not set up on the server');
  const to = String(req.body.to || req.user.email).trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new HttpError(400, 'Enter a valid email address for the test');
  const m = broadcast.message({ subject: v.subject, body: v.body, cta_label: v.ctaLabel, cta_url: v.ctaUrl }, { user_id: req.user.id, email: to, name: req.user.name || '', company: '' });
  if (!(await sendMail({ ...m, subject: `[Test] ${m.subject}` }))) throw new HttpError(502, 'The test email could not be sent');
  res.json({ sent: to });
}));
admin.post('/broadcasts', ownerOr('broadcasts'), asyncRoute(async (req, res) => {
  const v = broadcastInput(req.body);
  if (!mailEnabled()) throw new HttpError(400, 'Email sending is not set up on the server');
  const segments = Array.isArray(req.body.segments) ? req.body.segments.map(String) : [];
  if (!segments.some((s) => broadcast.SEGMENTS[s])) throw new HttpError(400, 'Choose who gets the email');
  const b = await broadcast.create({ ...v, segments, userId: req.user.id });
  if (!b) throw new HttpError(400, 'No clients in the chosen groups (or they all unsubscribed)');
  await audit.record(req.user, 'sent', `offer email "${v.subject}" to ${b.total} client${b.total === 1 ? '' : 's'}`, []);
  res.json({ id: b.id, total: b.total });
}));
admin.get('/broadcasts/:id', ownerOr('broadcasts'), asyncRoute(async (req, res) => {
  res.json({ recipients: await broadcast.recipients(Number(req.params.id) || 0) });
}));
admin.post('/broadcasts/:id/stop', ownerOr('broadcasts'), asyncRoute(async (req, res) => {
  await broadcast.stop(Number(req.params.id) || 0);
  res.json({ ok: true });
}));
admin.post('/broadcasts/:id/retry', ownerOr('broadcasts'), asyncRoute(async (req, res) => {
  res.json({ retried: await broadcast.retry(Number(req.params.id) || 0) });
}));

// ---------------------------------------------------------------- affiliates

// Owner: affiliates earn a % of what their clients pay (see affiliates.js).
// An affiliate logs into their own small portal (/api/affiliate).
const pct = (v, label, { allowEmpty = false } = {}) => {
  if (allowEmpty && (v === '' || v === null || v === undefined)) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new HttpError(400, `${label} must be a % from 0 to 100`);
  return Math.round(n * 1000) / 1000;
};
function affiliateTerms(b, current = {}) {
  const out = {};
  if (b.default_rate !== undefined) out.default_rate = pct(b.default_rate, 'Commission');
  if (b.type_rates !== undefined) {
    const t = {};
    for (const [k, v] of Object.entries(b.type_rates && typeof b.type_rates === 'object' ? b.type_rates : {})) {
      const r = pct(v, `The ${k} commission`, { allowEmpty: true });
      if (r !== null && /^[a-z0-9_]{1,60}$/.test(k)) t[k] = r;
    }
    out.type_rates = t;
  }
  if (b.duration !== undefined) {
    if (!affiliates.DURATIONS.includes(b.duration)) throw new HttpError(400, 'Choose how long they earn');
    out.duration = b.duration;
  }
  if (b.duration_months !== undefined || out.duration === 'months') {
    const m = Number(b.duration_months === undefined ? current.duration_months : b.duration_months);
    if (!Number.isInteger(m) || m < 1 || m > 120) throw new HttpError(400, 'Months must be a whole number from 1 to 120');
    out.duration_months = m;
  }
  if (b.active !== undefined) out.active = b.active === true;
  if (b.notify_commission !== undefined) out.notify_commission = b.notify_commission === true;
  if (b.note !== undefined) out.note = str(b.note, 2000);
  return out;
}

async function getAffiliate(id) {
  const { rows: [a] } = await query(
    `SELECT a.*, u.email, u.name, u.company, u.password_set, u.access_blocked, u.created_at AS user_created_at
       FROM affiliates a JOIN users u ON u.id = a.user_id WHERE a.user_id = $1 AND u.role = 'affiliate'`, [Number(id) || 0]);
  if (!a) throw new HttpError(404, 'Affiliate not found');
  return a;
}
const affiliatePublic = (a) => {
  const { payout_details: d, ...rest } = a;
  return { ...rest, has_payout_details: Boolean(d), link: affiliates.referralLink(a.code) };
};

async function inviteAffiliate(req, a) {
  const token = crypto.randomBytes(24).toString('base64url');
  await query('DELETE FROM invites WHERE email = $1 AND accepted_at IS NULL', [a.email]);
  await query(
    `INSERT INTO invites (email, name, company, token, expires_at, role, added_by)
     VALUES ($1, $2, '', $3, now() + interval '${INVITE_DAYS} days', 'affiliate', $4)`, [a.email, a.name || '', token, req.user.id]);
  const link = `${baseUrl(req)}/#/invite/${token}`;
  const reset = Boolean(a.password_set);
  const emailed = await sendMail({
    to: a.email,
    subject: reset ? 'Reset your MithMill affiliate portal password' : "You're invited to the MithMill affiliate portal",
    text: reset
      ? `Hi ${a.name || 'there'},\n\nUse this link to set a new password for the MithMill affiliate portal (valid for ${INVITE_DAYS} days):\n\n${link}\n\nMithmill`
      : `Hi ${a.name || 'there'},\n\nYou're now a MithMill affiliate. You earn ${Number(a.default_rate)}% commission on what the clients you bring pay us.\n\n` +
        `In your affiliate portal you'll find your referral link, your clients, your earnings and your payouts.\n\nSet your password here (valid for ${INVITE_DAYS} days):\n\n${link}\n\nMithmill`,
    heading: reset ? 'Reset your password' : "You're invited to the MithMill affiliate portal",
    cta: { label: reset ? 'Set a new password' : 'Join as an affiliate', url: link },
    reason: 'You receive this because MithMill added you as an affiliate.',
  });
  return { link, emailed, reset };
}

// Links (or unlinks, id null) a client to an affiliate. A new link earns from
// `since` (default now); the client's paid invoices from then on are synced.
async function linkClient(clientId, affiliateId, { since, rate } = {}) {
  if (affiliateId) {
    await query('UPDATE users SET affiliate_id = $1, affiliate_since = $2, affiliate_rate = $3 WHERE id = $4',
      [affiliateId, since || new Date().toISOString(), rate === undefined ? null : rate, clientId]);
    try { await affiliates.syncAll(clientId); } catch (err) { console.error('Affiliate sync failed:', err.message); }
  } else {
    await query('UPDATE users SET affiliate_id = NULL, affiliate_since = NULL, affiliate_rate = NULL WHERE id = $1', [clientId]);
  }
}
// From the client forms (owner only): the chosen affiliate, or undefined to leave it.
async function affiliateFromForm(req) {
  if (req.user.role !== 'admin' || req.body.affiliate_id === undefined) return undefined;
  const id = Number(req.body.affiliate_id) || null;
  if (id) await getAffiliate(id);
  return id;
}
async function syncCommission(invoiceId) {
  try { await affiliates.syncInvoice(invoiceId); } catch (err) { console.error(`Affiliate commission sync failed for invoice #${invoiceId}:`, err.message); }
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
// A date (YYYY-MM-DD) as the start of that day in the billing time zone.
const dayStart = async (d) => (await query(`SELECT ($1::date::timestamp AT TIME ZONE '${process.env.BILLING_TZ || 'Asia/Dhaka'}') AS t`, [d])).rows[0].t;

// ---- Google Postmaster Tools: Gmail's spam rate and authentication for every client domain (owner).
const pmRedirect = (req) => `${baseUrl(req)}/api/postmaster/callback`;
admin.get('/postmaster', ownerOr('postmaster'), asyncRoute(async (req, res) => {
  const cfg = await postmaster.config();
  res.json({
    client_id: cfg.clientId, secret_set: Boolean(cfg.clientSecret), connected: Boolean(cfg.refresh), email: cfg.email, status: postmaster.status(),
    cloudflare: Boolean((await cloudflare.config()).token),
    last_sync: cfg.lastSync, last_error: cfg.lastError, redirect_uri: pmRedirect(req), rows: await postmaster.overview(),
  });
}));
admin.put('/postmaster/client', ownerOr('postmaster'), notWatching, asyncRoute(async (req, res) => {
  const clientId = str(req.body.client_id, 200);
  if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId)) throw new HttpError(400, 'The client ID ends in .apps.googleusercontent.com');
  const secret = str(req.body.client_secret || '', 200);
  if (!secret && !(await postmaster.config()).clientSecret) throw new HttpError(400, 'Paste the client secret');
  await postmaster.saveClient({ clientId, clientSecret: secret });
  res.json({ ok: true });
}));
admin.get('/postmaster/connect', ownerOr('postmaster'), notWatching, asyncRoute(async (req, res) => {
  const cfg = await postmaster.config();
  if (!cfg.clientId || !cfg.clientSecret) throw new HttpError(400, 'Save the Google OAuth client ID and secret first');
  const state = jwt.sign({ uid: req.user.id, pm: 1 }, SESSION_SECRET, { expiresIn: '15m' });
  res.json({ url: postmaster.authUrl(cfg, pmRedirect(req), state) });
}));
// Google sends the owner back here after they allow access.
app.get('/api/postmaster/callback', asyncRoute(async (req, res) => {
  const back = (q) => res.redirect(`/?${new URLSearchParams(q)}#/admin/postmaster`);
  let st;
  try { st = jwt.verify(String(req.query.state || ''), SESSION_SECRET); } catch { return back({ pm_error: 'The sign-in link expired. Try Connect again.' }); }
  const { rows: [u] } = await query("SELECT id FROM users WHERE id = $1 AND role = 'admin'", [st.uid]);
  if (!st.pm || !u) return back({ pm_error: 'Not allowed' });
  if (req.query.error) return back({ pm_error: req.query.error === 'access_denied' ? 'Access wasn\'t allowed on Google\'s screen.' : String(req.query.error).slice(0, 100) });
  try {
    const email = await postmaster.finishConnect(String(req.query.code || ''), pmRedirect(req));
    postmaster.sync({ add: false }).catch((err) => console.warn('[postmaster] first sync:', err.message));
    return back({ pm_connected: email || '1' });
  } catch (err) {
    return back({ pm_error: err.message.slice(0, 300) });
  }
}));
// Runs in the background (thousands of domains take a while); the page polls /postmaster/status.
admin.post('/postmaster/sync', ownerOr('postmaster'), asyncRoute(async (req, res) => {
  if (postmaster.status().running) return res.json({ started: false, already: true });
  const only = Array.isArray(req.body.domains) ? [...new Set(req.body.domains.map((d) => dnscheck.clean(d)).filter(Boolean))].slice(0, 10000) : null;
  if (only && !only.length) throw new HttpError(400, 'Choose the domains to add');
  postmaster.sync({ add: req.body.add === true, scope: req.body.scope === 'all' ? 'all' : 'active', cf: req.body.cf !== false, only })
    .catch((err) => console.warn('[postmaster] sync failed:', err.message));
  if (req.body.add === true) {
    await audit.record(req.user, 'updated', 'Gmail Postmaster: adding client domains', [{ field: 'Domains', from: '', to: `${only ? `${only.length} chosen` : req.body.scope === 'all' ? 'All' : 'Active'} domains${req.body.cf !== false ? ', TXT records via Cloudflare' : ''}` }],
      { recipients: [], appUrl: baseUrl(req) }).catch(() => {});
  }
  res.json({ started: true });
}));
admin.get('/postmaster/status', ownerOr('postmaster'), asyncRoute(async (req, res) => res.json(postmaster.status())));
admin.post('/postmaster/verify', ownerOr('postmaster'), asyncRoute(async (req, res) => {
  const domain = dnscheck.clean(req.body.domain);
  if (!domain) throw new HttpError(400, 'Choose a domain');
  const { rows: [d] } = await query('SELECT txt_token FROM postmaster_domains WHERE domain = $1', [domain]);
  try {
    const ok = await postmaster.tryVerify(domain, d && d.txt_token, true);
    if (ok) await query("UPDATE postmaster_domains SET state = 'verified', error = NULL, checked_at = now() WHERE domain = $1", [domain]);
    res.json({ verified: ok });
  } catch (err) {
    throw new HttpError(400, /verif/i.test(err.message) ? `Google couldn't verify ${domain} yet: ${err.message}. DNS changes can take up to an hour.` : err.message);
  }
}));
admin.delete('/postmaster', ownerOr('postmaster'), notWatching, asyncRoute(async (req, res) => {
  await postmaster.disconnect();
  res.json({ ok: true });
}));

// ---- Domain Guard: each client's domains with their Gmail health, and an
// alert (portal + email) when a domain's spam rate reaches 0.3%: stop sending
// from it and put its mailboxes on warm-up. One alert per episode, a reminder
// weekly while it stays high; cleared once it's back under 0.1%.
const pctText = (v) => `${(v * 100).toFixed(2)}%`;
async function guardAlerts() {
  const { rows: owned } = await query(`SELECT DISTINCT d.user_id, lower(d.domain) AS domain FROM domains d
    JOIN users u ON u.id = d.user_id WHERE u.role = 'client'`);
  if (!owned.length) return { alerted: 0, cleared: 0 };
  const h = await postmaster.health(owned.map((r) => r.domain));
  const { rows: open } = await query('SELECT user_id, domain, alerted_at FROM domain_alerts WHERE cleared_at IS NULL');
  const openBy = new Map(open.map((a) => [`${a.user_id}|${a.domain}`, a]));
  const toAlert = new Map(); // user_id → [{domain, rate}]
  let cleared = 0;
  for (const r of owned) {
    const d = h.get(r.domain);
    if (!d) continue;
    const a = openBy.get(`${r.user_id}|${r.domain}`);
    const rate = Math.max(d.spam ?? 0, d.spam7 ?? 0);
    if (d.level === 'bad') {
      if (!a || Date.now() - new Date(a.alerted_at).getTime() > 7 * 86400000) {
        toAlert.set(r.user_id, [...(toAlert.get(r.user_id) || []), { domain: r.domain, rate }]);
      }
    } else if (a && d.level === 'good') {
      await query('UPDATE domain_alerts SET cleared_at = now() WHERE user_id = $1 AND domain = $2', [r.user_id, r.domain]);
      cleared += 1;
    }
  }
  let alerted = 0;
  for (const [userId, list] of toAlert) {
    const { rows: [u] } = await query('SELECT id, email, name FROM users WHERE id = $1', [userId]);
    if (!u) continue;
    list.sort((a, b) => b.rate - a.rate);
    const lines = list.map((x) => `• ${x.domain}: ${pctText(x.rate)} spam rate`).join('\n');
    const one = list.length === 1;
    const title = one ? `High spam rate on ${list[0].domain}: stop sending` : `High spam rate on ${list.length} domains: stop sending`;
    const body = `Gmail reports a spam rate of 0.3% or more on ${one ? 'this domain' : 'these domains'}:\n${lines}\n\n`
      + `At this level Gmail starts sending mail from ${one ? 'it' : 'them'} to spam or rejecting it. What to do now:\n`
      + `1. Stop all cold campaigns from ${one ? 'this domain\'s' : 'these domains\''} mailboxes.\n`
      + '2. Keep the mailboxes on warm-up only (no campaigns) for 2 to 3 weeks.\n'
      + '3. Resume slowly once Domain Guard shows the spam rate back under 0.1%.\n\n'
      + 'You can follow each domain\'s health on the Domain Guard page of your portal.';
    try {
      await billing.notify(u, title, body, {
        paymentNote: false, heading: title,
        alert: { title: `Stop sending from ${one ? list[0].domain : `${list.length} domains`}`, body: 'Put the mailboxes on warm-up until the spam rate is back under 0.1%.' },
      });
    } catch (err) { console.warn('[domain guard] notify failed:', err.message); }
    for (const x of list) {
      await query(`INSERT INTO domain_alerts (user_id, domain, spam_rate, alerted_at, cleared_at) VALUES ($1, $2, $3, now(), NULL)
        ON CONFLICT (user_id, domain) DO UPDATE SET spam_rate = EXCLUDED.spam_rate, alerted_at = now(), cleared_at = NULL`, [userId, x.domain, x.rate]);
    }
    alerted += list.length;
  }
  if (alerted || cleared) console.log(`[domain guard] ${alerted} domain alert${alerted === 1 ? '' : 's'} sent, ${cleared} cleared`);
  return { alerted, cleared };
}
postmaster.afterSync.fn = guardAlerts;

// The daily sequencer health check (connector.js) tells each client what it found.
connector.afterHealth.fn = async (userId, { reconnecting, missing, warmup = [] }) => {
  const { rows: [u] } = await query('SELECT id, email, name FROM users WHERE id = $1', [userId]);
  if (!u || (!reconnecting.length && !missing.length && !warmup.length)) return;
  const fmt = (l) => l.slice(0, 30).map((x) => `• ${x.email} (${x.seq})`).join('\n') + (l.length > 30 ? `\n…and ${l.length - 30} more` : '');
  const n = reconnecting.length + missing.length + warmup.length;
  const title = reconnecting.length
    ? `${reconnecting.length} mailbox${reconnecting.length === 1 ? ' was' : 'es were'} disconnected in your sequencer: reconnecting`
    : missing.length ? `${missing.length} mailbox${missing.length === 1 ? ' is' : 'es are'} no longer in your sequencer`
      : `Warm-up turned back on for ${warmup.length} mailbox${warmup.length === 1 ? '' : 'es'}`;
  const body = 'Our daily check of your sequencer connections found:\n\n'
    + (reconnecting.length ? `Disconnected, now being reconnected automatically:\n${fmt(reconnecting)}\n\n` : '')
    + (warmup.length ? `Warm-up was off or paused, now turned back on:\n${fmt(warmup)}\n\n` : '')
    + (missing.length ? `No longer in the sequencer (removed there?). We didn't add these back; use Retry on the Mailboxes page if you want them:\n${fmt(missing)}\n\n` : '')
    + 'You can follow each mailbox on the Mailboxes page of your portal.';
  await billing.notify(u, title, body, { paymentNote: false, heading: title, alert: n ? { title, body: 'See Mailboxes for each one\'s status.' } : undefined });
};
async function getSettingsRaw(keys) {
  const { rows } = await query('SELECT key, value FROM settings WHERE key = ANY($1)', [keys]);
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

// Automatic Workspace setup: tell the client when a domain is ready, and the
// order-notification list when one fails.
gworkspace.after.fn = async (setup, event) => {
  const { rows: [u] } = await query('SELECT id, email, name FROM users WHERE id = $1', [setup.user_id]);
  if (!u) return;
  const emails = (setup.users || []).map((x) => `• ${x.username}@${setup.domain}${x.is_admin ? ' (admin)' : ''}`).join('\n');
  if (event === 'ready' && setup.source === 'import') {
    const title = `Google Workspace for ${setup.domain} is set up`;
    await billing.notify(u, title,
      `The setup of your Google Workspace on ${setup.domain} is done.\n\n${emails}\n\nThe logins, passwords and current 2FA codes are on the Mailboxes page of your portal.${setup.plusvibe_seq_id ? '\n\nThey are being connected to your PlusVibe workspace now: follow each one on the Sequencers page.' : ''}`,
      { paymentNote: false, heading: title });
    return;
  }
  if (event === 'ready') {
    const title = `Google Workspace for ${setup.domain} is ready`;
    await billing.notify(u, title,
      `Your Google Workspace on ${setup.domain} is created and the domain is verified by Google. MX, SPF and DMARC are set in DNS, and DKIM follows as soon as Google offers it (up to 48 hours on a new domain).\n\n${emails}\n\n2-Step Verification is on for each mailbox with an authenticator: the logins, passwords and current 2FA codes are on the Mailboxes page of your portal.${setup.plusvibe_seq_id ? '\n\nThey are being connected to your PlusVibe workspace now: follow each one on the Sequencers page.' : ''}`,
      { paymentNote: false, heading: title });
    return;
  }
  const settings = await getSettings();
  const to = emailList(settings.order_notify_emails);
  if (to.length) {
    sendMail({
      to: to.join(', '),
      subject: `Workspace setup failed: ${setup.domain}${setup.order_id ? ` (order #${setup.order_id})` : ''}`,
      text: `The automatic Google Workspace setup for ${setup.domain}${setup.order_id ? ` (order #${setup.order_id})` : ' (imported from CSV)'} stopped at "${setup.failed_step}":\n\n${setup.error}\n\n${setup.order_id ? 'Open the order' : 'Open Settings → Import an existing Workspace'} in the admin panel to retry it.`,
      heading: `Workspace setup failed: ${setup.domain}`,
      reason: 'You receive this because you are on the MithMill new-order notification list (Settings).',
    });
  }
};

app.post('/api/admin/sequencer-health/run', auth, adminOnly, asyncRoute(async (req, res) => {
  const r = await connector.healthCheck({ force: true });
  res.json({ checked: r ? r.checked : 0, users: r ? r.report.size : 0 });
}));

app.get('/api/domain-guard', auth, clientRole, asyncRoute(async (req, res) => {
  const { rows } = await query(`SELECT d.domain, d.inbox_type, p.label AS inbox_label,
      (SELECT count(*) FROM mailboxes m WHERE m.user_id = d.user_id AND m.email LIKE '%@' || d.domain)::int AS mailbox_count
    FROM domains d LEFT JOIN pricing p ON p.inbox_type = d.inbox_type WHERE d.user_id = $1 ORDER BY d.domain`, [req.user.id]);
  const h = await postmaster.health(rows.map((r) => r.domain));
  const { rows: alerts } = await query('SELECT domain, alerted_at FROM domain_alerts WHERE user_id = $1 AND cleared_at IS NULL', [req.user.id]);
  const alertBy = new Map(alerts.map((a) => [a.domain, a.alerted_at]));
  const cfg = await postmaster.config();
  res.json({
    monitoring: Boolean(cfg.refresh), last_sync: cfg.lastSync,
    // Only Gmail's numbers for the client's own domains: no TXT tokens, errors or other clients.
    domains: rows.map((r) => {
      const x = h.get(r.domain.toLowerCase()) || {};
      return {
        domain: r.domain, inbox_type: r.inbox_type, inbox_label: r.inbox_label, mailbox_count: r.mailbox_count,
        monitored: x.state === 'verified', level: x.level || 'none', last_day: x.last_day || null, spam: x.spam ?? null,
        spam7: x.spam7 ?? null, spf7: x.spf7 ?? null, dkim7: x.dkim7 ?? null, dmarc7: x.dmarc7 ?? null, errors7: x.errors7 ?? null,
        series: x.series || [], alerted_at: alertBy.get(r.domain.toLowerCase()) || null,
      };
    }),
  });
}));

admin.get('/affiliates', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const { rows: list } = await query(
    `SELECT a.*, u.email, u.name, u.password_set, u.access_blocked,
            (SELECT count(*) FROM users c WHERE c.affiliate_id = a.user_id AND c.role = 'client')::int AS clients
       FROM affiliates a JOIN users u ON u.id = a.user_id WHERE u.role = 'affiliate' ORDER BY a.created_at DESC`);
  const tot = await affiliates.totals(list.map((a) => a.user_id));
  const { rows: referrals } = await query(
    `SELECT r.*, COALESCE(NULLIF(u.name, ''), u.email) AS affiliate_name,
            (SELECT c.id FROM users c WHERE c.email = r.email) AS existing_id,
            (SELECT c.role FROM users c WHERE c.email = r.email) AS existing_role
       FROM affiliate_referrals r JOIN users u ON u.id = r.affiliate_id
      WHERE r.status = 'new' OR r.decided_at > now() - interval '30 days' ORDER BY r.status = 'new' DESC, r.created_at DESC LIMIT 200`);
  res.json({
    affiliates: list.map((a) => ({ ...affiliatePublic(a), ...tot[a.user_id] })),
    referrals,
    holdDays: await affiliates.holdDays(),
  });
}));

admin.put('/affiliates/settings', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const n = Number(req.body.hold_days);
  if (!Number.isInteger(n) || n < 0 || n > 120) throw new HttpError(400, 'Hold period must be 0 to 120 days');
  await affiliates.setHoldDays(n);
  await audit.record(req.user, 'edited', 'affiliate settings', [{ field: 'Hold period (days)', from: '', to: String(n) }]);
  res.json({ ok: true });
}));

admin.post('/affiliates', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const email = str(req.body.email, 200).toLowerCase();
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email');
  const { rows: [found] } = await query('SELECT role FROM users WHERE email = $1', [email]);
  if (found) {
    throw new HttpError(400, found.role === 'affiliate' ? 'That person is already an affiliate'
      : `That email is already used by ${found.role === 'client' ? 'a client' : found.role === 'reseller' ? 'a reseller' : 'a team member'}. Use a different email for the affiliate.`);
  }
  const terms = affiliateTerms({ default_rate: 10, duration: 'lifetime', duration_months: 12, ...req.body });
  const name = str(req.body.name, 200);
  const unusable = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
  const id = await inTransaction(async (client) => {
    const { rows: [u] } = await client.query(
      `INSERT INTO users (email, name, company, password_hash, password_set, role, added_by) VALUES ($1, $2, $3, $4, false, 'affiliate', $5) RETURNING id`,
      [email, name, str(req.body.company, 200), unusable, req.user.id]);
    await client.query(
      `INSERT INTO affiliates (user_id, code, default_rate, type_rates, duration, duration_months, notify_commission, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [u.id, await affiliates.uniqueCode(), terms.default_rate, JSON.stringify(terms.type_rates || {}), terms.duration,
        terms.duration_months || 12, terms.notify_commission !== false, terms.note || '']);
    return u.id;
  });
  const a = await getAffiliate(id);
  const sent = req.body.send_invite === false ? { link: null, emailed: false } : await inviteAffiliate(req, a);
  await audit.record(req.user, 'invited', `affiliate ${name || email} <${email}>`, [
    { field: 'Commission', from: '', to: `${terms.default_rate}%` },
    { field: 'Earns', from: '', to: terms.duration === 'months' ? `First ${terms.duration_months} months` : terms.duration === 'first' ? 'First invoice only' : 'Lifetime' },
  ]);
  res.status(201).json({ id, ...sent });
}));

admin.get('/affiliates/:id', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const a = await getAffiliate(req.params.id);
  const [tot, clients, ledger, payouts, refs, pricing, candidates] = await Promise.all([
    affiliates.totals([a.user_id]),
    affiliates.clients(a.user_id),
    affiliates.ledger(a.user_id),
    affiliates.payouts(a.user_id),
    query('SELECT * FROM affiliate_referrals WHERE affiliate_id = $1 ORDER BY created_at DESC LIMIT 200', [a.user_id]),
    query("SELECT inbox_type, label FROM pricing WHERE inbox_type <> 'other' ORDER BY sort_order"),
    query(`SELECT u.id, u.email, u.name, u.company, u.affiliate_id, COALESCE(NULLIF(f.name, ''), f.email) AS affiliate_name
             FROM users u LEFT JOIN users f ON f.id = u.affiliate_id
            WHERE u.role = 'client' AND u.reseller_id IS NULL ORDER BY COALESCE(NULLIF(u.company, ''), NULLIF(u.name, ''), u.email)`),
  ]);
  res.json({
    affiliate: { ...affiliatePublic(a), payout_details: affiliates.openDetails(a.payout_details) },
    totals: tot[a.user_id], clients, ledger, payouts, referrals: refs.rows, pricing: pricing.rows,
    candidates: candidates.rows, holdDays: await affiliates.holdDays(),
  });
}));

admin.put('/affiliates/:id', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const a = await getAffiliate(req.params.id);
  const t = affiliateTerms(req.body, a);
  const name = req.body.name === undefined ? a.name : str(req.body.name, 200);
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(t)) {
    vals.push(k === 'type_rates' ? JSON.stringify(v) : v);
    sets.push(`${k} = $${vals.length}`);
  }
  if (sets.length) {
    vals.push(a.user_id);
    await query(`UPDATE affiliates SET ${sets.join(', ')} WHERE user_id = $${vals.length}`, vals);
  }
  if (name !== a.name) await query('UPDATE users SET name = $1 WHERE id = $2', [name, a.user_id]);
  const changes = [];
  if (t.default_rate !== undefined && t.default_rate !== Number(a.default_rate)) changes.push({ field: 'Commission', from: `${Number(a.default_rate)}%`, to: `${t.default_rate}%` });
  if (t.type_rates !== undefined && JSON.stringify(t.type_rates) !== JSON.stringify(a.type_rates || {})) {
    const f = (o) => Object.entries(o || {}).map(([k, v]) => `${k}: ${v}%`).join(', ');
    changes.push({ field: 'Commission per mailbox type', from: f(a.type_rates), to: f(t.type_rates) });
  }
  if (t.duration !== undefined && (t.duration !== a.duration || (t.duration === 'months' && t.duration_months !== a.duration_months))) {
    const f = (d, m) => (d === 'months' ? `First ${m} months` : d === 'first' ? 'First invoice only' : 'Lifetime');
    changes.push({ field: 'Earns', from: f(a.duration, a.duration_months), to: f(t.duration, t.duration_months || a.duration_months) });
  }
  if (t.active !== undefined && t.active !== a.active) changes.push({ field: 'Status', from: a.active ? 'Active' : 'Paused', to: t.active ? 'Active' : 'Paused' });
  if (t.notify_commission !== undefined && t.notify_commission !== a.notify_commission) changes.push({ field: 'Email on each commission', from: a.notify_commission ? 'On' : 'Off', to: t.notify_commission ? 'On' : 'Off' });
  if (name !== a.name) changes.push({ field: 'Name', from: a.name || '', to: name });
  if (changes.length) await audit.record(req.user, 'edited', `affiliate ${a.name || a.email} <${a.email}>`, changes);
  res.json({ ok: true });
}));

admin.post('/affiliates/:id/invite', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const a = await getAffiliate(req.params.id);
  if (a.access_blocked) throw new HttpError(400, 'Their portal access is blocked');
  const r = await inviteAffiliate(req, a);
  await audit.record(req.user, 'invited', `affiliate ${a.name || a.email} <${a.email}>`, []);
  res.json(r);
}));

admin.delete('/affiliates/:id', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const a = await getAffiliate(req.params.id);
  const { rows: [c] } = await query('SELECT count(*)::int AS n FROM affiliate_commissions WHERE affiliate_id = $1', [a.user_id]);
  if (c.n) throw new HttpError(400, 'This affiliate has earned commission, so they can\'t be removed. Pause them instead.');
  await query('UPDATE users SET affiliate_id = NULL, affiliate_since = NULL, affiliate_rate = NULL WHERE affiliate_id = $1', [a.user_id]);
  await query('DELETE FROM invites WHERE email = $1 AND accepted_at IS NULL', [a.email]);
  await query('DELETE FROM users WHERE id = $1', [a.user_id]);
  await audit.record(req.user, 'deleted', `affiliate ${a.name || a.email} <${a.email}>`, []);
  res.json({ ok: true });
}));

const clientLabel = (c) => c.company || c.name || c.email;
admin.post('/affiliates/:id/clients', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const a = await getAffiliate(req.params.id);
  const { rows: [c] } = await query("SELECT id, email, name, company, reseller_id, affiliate_id FROM users WHERE id = $1 AND role = 'client'", [Number(req.body.client_id) || 0]);
  if (!c) throw new HttpError(404, 'Client not found');
  if (c.reseller_id) throw new HttpError(400, 'Resellers\' clients can\'t be linked to an affiliate');
  const sinceDate = str(req.body.since, 10);
  if (sinceDate && !DATE_ONLY.test(sinceDate)) throw new HttpError(400, 'Start date must be a date');
  const since = sinceDate ? await dayStart(sinceDate) : null;
  const rate = pct(req.body.rate, 'This client\'s commission', { allowEmpty: true });
  await linkClient(c.id, a.user_id, { since, rate });
  await audit.record(req.user, 'edited', `client ${clientLabel(c)} <${c.email}>`, [
    { field: 'Affiliate', from: '', to: `${a.name || a.email}${rate !== null ? ` (${rate}%)` : ''}${sinceDate ? `, earning from ${sinceDate}` : ''}` }]);
  res.json({ ok: true });
}));

admin.patch('/affiliates/:id/clients/:cid', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const a = await getAffiliate(req.params.id);
  const rate = pct(req.body.rate, 'This client\'s commission', { allowEmpty: true });
  const { rows: [c] } = await query('UPDATE users SET affiliate_rate = $1 WHERE id = $2 AND affiliate_id = $3 RETURNING id, email, name, company',
    [rate, Number(req.params.cid) || 0, a.user_id]);
  if (!c) throw new HttpError(404, 'That client isn\'t linked to this affiliate');
  await audit.record(req.user, 'edited', `client ${clientLabel(c)} <${c.email}>`, [
    { field: 'Affiliate commission', from: '', to: rate === null ? `Affiliate's rate` : `${rate}%` }]);
  res.json({ ok: true });
}));

admin.delete('/affiliates/:id/clients/:cid', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const a = await getAffiliate(req.params.id);
  const { rows: [c] } = await query('SELECT id, email, name, company FROM users WHERE id = $1 AND affiliate_id = $2', [Number(req.params.cid) || 0, a.user_id]);
  if (!c) throw new HttpError(404, 'That client isn\'t linked to this affiliate');
  await linkClient(c.id, null);
  await audit.record(req.user, 'edited', `client ${clientLabel(c)} <${c.email}>`, [{ field: 'Affiliate', from: a.name || a.email, to: '' }]);
  res.json({ ok: true });
}));

admin.post('/affiliates/:id/payouts', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const a = await getAffiliate(req.params.id);
  const paidOn = str(req.body.paid_on, 10) || billing.today();
  if (!DATE_ONLY.test(paidOn)) throw new HttpError(400, 'Paid on must be a date');
  const p = await affiliates.recordPayout(a.user_id, {
    method: str(req.body.method, 100), reference: str(req.body.reference, 200), note: str(req.body.note, 1000), paidOn, createdBy: req.user.id,
  });
  if (!p) throw new HttpError(400, 'Nothing is available to pay out right now');
  const emailed = req.body.notify === false ? false : await affiliates.emailPayout(a, p);
  await audit.record(req.user, 'added', `payout to affiliate ${a.name || a.email}`, [
    { field: 'Amount', from: '', to: affiliates.money(p.amount) }, { field: 'Paid on', from: '', to: paidOn },
    ...(p.method ? [{ field: 'Method', from: '', to: p.method }] : [])]);
  res.status(201).json({ payout: p, emailed });
}));

admin.delete('/affiliates/:id/payouts/:pid', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const a = await getAffiliate(req.params.id);
  const { rows: [p] } = await query('DELETE FROM affiliate_payouts WHERE id = $1 AND affiliate_id = $2 RETURNING *', [Number(req.params.pid) || 0, a.user_id]);
  if (!p) throw new HttpError(404, 'Payout not found');
  await audit.record(req.user, 'deleted', `payout to affiliate ${a.name || a.email}`, [{ field: 'Amount', from: affiliates.money(p.amount), to: '' }]);
  res.json({ ok: true });
}));

// A bonus (+) or deduction (−) the owner adds by hand; available right away.
admin.post('/affiliates/:id/adjustments', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const a = await getAffiliate(req.params.id);
  const amount = Math.round(Number(req.body.amount) * 100) / 100;
  if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1000000) throw new HttpError(400, 'Enter an amount (negative for a deduction)');
  const note = str(req.body.note, 500);
  if (!note) throw new HttpError(400, 'Add a short note saying what it is for');
  await query(`INSERT INTO affiliate_commissions (affiliate_id, kind, amount, note) VALUES ($1, 'manual', $2, $3)`, [a.user_id, amount, note]);
  await audit.record(req.user, 'added', `${amount > 0 ? 'bonus' : 'deduction'} for affiliate ${a.name || a.email}`, [
    { field: 'Amount', from: '', to: affiliates.money(amount) }, { field: 'Note', from: '', to: note }]);
  res.status(201).json({ ok: true });
}));

admin.delete('/affiliates/:id/adjustments/:cid', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const a = await getAffiliate(req.params.id);
  const { rows: [c] } = await query(
    "DELETE FROM affiliate_commissions WHERE id = $1 AND affiliate_id = $2 AND kind = 'manual' AND payout_id IS NULL RETURNING *", [Number(req.params.cid) || 0, a.user_id]);
  if (!c) throw new HttpError(400, 'Only a bonus or deduction that hasn\'t been paid out can be removed');
  await audit.record(req.user, 'deleted', `${Number(c.amount) > 0 ? 'bonus' : 'deduction'} for affiliate ${a.name || a.email}`, [{ field: 'Amount', from: affiliates.money(c.amount), to: '' }]);
  res.json({ ok: true });
}));

// Referral requests: accepting adds the person as a client linked to the
// affiliate (an existing client without an affiliate is linked instead).
admin.post('/referrals/:id/accept', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const { rows: [r] } = await query("SELECT * FROM affiliate_referrals WHERE id = $1 AND status = 'new'", [Number(req.params.id) || 0]);
  if (!r) throw new HttpError(404, 'Request not found or already handled');
  const a = await getAffiliate(r.affiliate_id);
  const { rows: [found] } = await query('SELECT id, role, reseller_id, affiliate_id, password_set FROM users WHERE email = $1', [r.email]);
  let clientId;
  if (found) {
    if (found.role !== 'client' || found.reseller_id) throw new HttpError(400, 'That email belongs to someone who isn\'t a direct client');
    if (found.affiliate_id && found.affiliate_id !== a.user_id) throw new HttpError(400, 'That client is already linked to another affiliate. Change it on the affiliate\'s page if you want to.');
    clientId = found.id;
    if (!found.affiliate_id) await linkClient(clientId, a.user_id);
  } else {
    const unusable = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
    const { rows: [u] } = await query(
      `INSERT INTO users (email, name, company, password_hash, password_set, added_by, affiliate_id, affiliate_since)
       VALUES ($1, $2, $3, $4, false, $5, $6, now()) RETURNING id`, [r.email, r.name, r.company, unusable, req.user.id, a.user_id]);
    clientId = u.id;
  }
  await query("UPDATE affiliate_referrals SET status = 'accepted', client_id = $1, decided_at = now() WHERE id = $2", [clientId, r.id]);
  await audit.record(req.user, 'added', `client ${r.company || r.name || r.email} <${r.email}> from affiliate ${a.name || a.email}`, [{ field: 'Affiliate', from: '', to: a.name || a.email }]);
  res.json({ ok: true, clientId, email: r.email, joined: Boolean(found && found.password_set) });
}));

admin.post('/referrals/:id/decline', ownerOr('affiliates'), asyncRoute(async (req, res) => {
  const { rows: [r] } = await query("UPDATE affiliate_referrals SET status = 'declined', decided_at = now() WHERE id = $1 AND status = 'new' RETURNING *", [Number(req.params.id) || 0]);
  if (!r) throw new HttpError(404, 'Request not found or already handled');
  res.json({ ok: true });
}));

// Records a referral request and tells the owner.
async function newReferral(aff, b, source, ip) {
  const email = str(b.email, 200).toLowerCase();
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email');
  const name = str(b.name, 200);
  const company = str(b.company, 200);
  if (!name && !company) throw new HttpError(400, 'Enter a name or company');
  const { rows: [dup] } = await query("SELECT 1 FROM affiliate_referrals WHERE email = $1 AND status = 'new'", [email]);
  if (dup) return { duplicate: true };
  await query(
    'INSERT INTO affiliate_referrals (affiliate_id, name, email, company, message, source, ip) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [aff.user_id, name, email, company, str(b.message, 2000), source, String(ip || '').slice(0, 64)]);
  const { rows: owners } = await query("SELECT email FROM users WHERE role = 'admin'");
  const settings = await getSettings();
  const to = [...new Set([...owners.map((o) => o.email), ...emailList(settings.support_email)])].slice(0, 5);
  const who = aff.name || aff.email;
  if (to.length) {
    await sendMail({
      to: to.join(', '),
      subject: `New referral from ${who}: ${company || name}`,
      text: `${source === 'link' ? `Someone used ${who}'s referral link` : `${who} referred a client`}.\n\n` +
        `Name: ${name || '—'}\nCompany: ${company || '—'}\nEmail: ${email}${b.message ? `\nMessage: ${str(b.message, 2000)}` : ''}\n\n` +
        `Accept or decline it on the Affiliates page: ${APP_URL || ''}/#/admin/affiliates`,
      heading: `New referral from ${who}`,
      cta: APP_URL ? { label: 'Open Affiliates', url: `${APP_URL}/#/admin/affiliates` } : null,
      reason: 'You receive this because you own the MithMill portal.',
    });
  }
  return { duplicate: false };
}

// Public referral link: /r/<code> opens the request form.
app.get('/r/:code', (req, res) => res.redirect(302, `/#/join/${encodeURIComponent(str(req.params.code, 20).toUpperCase())}`));
async function activeAffiliateByCode(code) {
  const { rows: [a] } = await query(
    `SELECT a.user_id, a.code, u.email, u.name FROM affiliates a JOIN users u ON u.id = a.user_id
      WHERE a.code = $1 AND a.active AND NOT u.access_blocked AND u.role = 'affiliate'`, [str(code, 20).toUpperCase()]);
  if (!a) throw new HttpError(404, 'This referral link is not valid. You can still contact MithMill directly.');
  return a;
}
app.get('/api/join/:code', asyncRoute(async (req, res) => {
  const a = await activeAffiliateByCode(req.params.code);
  res.json({ referrer: (a.name || '').split(' ')[0] || null });
}));
const joinAttempts = new Map();
app.post('/api/join/:code', asyncRoute(async (req, res) => {
  const now = Date.now();
  const hits = (joinAttempts.get(req.ip) || []).filter((t) => now - t < 3600000);
  if (hits.length >= 5) throw new HttpError(429, 'Too many requests. Please try again later.');
  joinAttempts.set(req.ip, [...hits, now]);
  if (str(req.body.website, 200)) return res.json({ ok: true }); // bots fill the hidden field
  const a = await activeAffiliateByCode(req.params.code);
  await newReferral(a, req.body, 'link', req.ip);
  res.json({ ok: true });
}));

// ---- Website leads: the public site (mithmill.com) posts its forms here, and they show
// on Admin → Website leads. Only listed origins may post; one IP can send 20 an hour.
const LEAD_ORIGINS = new Set((process.env.WEBSITE_ORIGINS || 'https://mithmill.com,https://www.mithmill.com').split(',').map((o) => o.trim()).filter(Boolean));
const LEAD_KINDS = { christmas_deal: 'Christmas deal', affiliate_application: 'Affiliate application', contact: 'Contact form' };
const leadCors = (req, res, next) => {
  const origin = req.headers.origin;
  if (origin && LEAD_ORIGINS.has(origin)) {
    res.set({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' });
  }
  if (req.method === 'OPTIONS') return res.sendStatus(origin && LEAD_ORIGINS.has(origin) ? 204 : 403);
  if (origin && !LEAD_ORIGINS.has(origin)) return next(new HttpError(403, 'Not allowed'));
  next();
};
const leadHits = new Map();
app.options('/api/public/leads', leadCors);
app.post('/api/public/leads', leadCors, asyncRoute(async (req, res) => {
  const now = Date.now();
  const hits = (leadHits.get(req.ip) || []).filter((t) => now - t < 3600000);
  if (hits.length >= 20) throw new HttpError(429, 'Too many requests. Please try again later.');
  leadHits.set(req.ip, [...hits, now]);
  const b = req.body || {};
  if (str(b._honey, 200)) return res.json({ ok: true }); // bots fill the hidden field
  const kind = str(b.kind, 40);
  if (!LEAD_KINDS[kind]) throw new HttpError(400, 'Unknown form');
  const email = str(b.email, 200).toLowerCase();
  if (!isEmail(email)) throw new HttpError(400, 'Enter a valid email');
  const data = {};
  const fields = b.fields && typeof b.fields === 'object' && !Array.isArray(b.fields) ? b.fields : {};
  Object.entries(fields).slice(0, 30).forEach(([k, v]) => {
    const key = String(k).replace(/[^a-z0-9_]/gi, '').slice(0, 40);
    if (key && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) data[key] = String(v).slice(0, 2000);
  });
  await query(
    'INSERT INTO website_leads (kind, email, name, data, page, ip, country) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [kind, email, str(b.name, 200), JSON.stringify(data), str(b.page, 500), String(req.ip || '').slice(0, 64), str(req.headers['cf-ipcountry'], 8)]);
  res.status(201).json({ ok: true });
  notifyLead(kind, email, str(b.name, 200), data, str(req.headers['cf-ipcountry'], 8))
    .catch((err) => console.error('[leads] notify failed:', err.message));
}));

// Emails the owner (and the support address in Settings) about each new website lead.
const LEAD_FIELD_LABELS = { inbox_type: 'Inbox type', inboxes: 'Inboxes', deal_price: 'Deal price', monthly_total: 'Monthly total', regular_price: 'Regular price',
  exclusive_discount: 'Exclusive (500+)', company: 'Company', website: 'Website', country: 'Country', type: 'Type', promotion: 'How they will promote',
  expected_referrals: 'Referrals / month', payout_preference: 'Payout preference', agreed_to_terms: 'Agreed to terms' };
async function notifyLead(kind, email, name, data, country) {
  const { rows: owners } = await query("SELECT email FROM users WHERE role = 'admin'");
  const settings = await getSettings();
  const to = [...new Set([...owners.map((o) => o.email), ...emailList(settings.support_email)])].slice(0, 5);
  if (!to.length) return;
  const subject = kind === 'christmas_deal'
    ? `🎄 ${email} revealed the Christmas offer: ${data.inboxes || '?'} ${data.inbox_type || ''} inboxes at ${data.deal_price || ''}`.replace(/\s+/g, ' ').trim()
    : kind === 'affiliate_application' ? `New affiliate application: ${name || email}${data.company && data.company !== '-' ? ` (${data.company})` : ''}`
      : `New website lead: ${email}`;
  const lines = [`Email: ${email}`, ...(name ? [`Name: ${name}`] : []),
    ...Object.entries(data).map(([k, v]) => `${LEAD_FIELD_LABELS[k] || k.replace(/_/g, ' ')}: ${v}`), ...(country ? [`Visitor country: ${country}`] : [])];
  const url = APP_URL ? `${APP_URL}/#/admin/leads` : '';
  await sendMail({
    to: to.join(', '),
    replyTo: email,
    subject: subject.slice(0, 200),
    text: `${kind === 'christmas_deal' ? `${email} just revealed their Christmas deal price on mithmill.com.` : `${name || email} sent the ${LEAD_KINDS[kind]} form on mithmill.com.`}\n\n${lines.join('\n')}\n\n` +
      `Reply to this email to write to them directly.${url ? `\nSee every lead on Website leads: ${url}` : ''}`,
    heading: kind === 'christmas_deal' ? 'Someone revealed the Christmas offer' : `New ${LEAD_KINDS[kind].toLowerCase()}`,
    cta: url ? { label: 'Open Website leads', url } : null,
    reason: 'You receive this because you own the MithMill portal.',
  });
}

const LEAD_STATUSES = ['new', 'contacted', 'won', 'lost'];
// Per-inbox-type selling points for follow-up emails. Matched loosely on the
// label the website form sent (e.g. "Google Pre-warmed", "Google Workspace",
// "Microsoft 365", "Azure"). Pre-warmed is checked before Google Workspace
// because the pre-warmed label also contains "Google".
function leadHighlights(inboxType) {
  const t = String(inboxType || '').toLowerCase();
  if (/azure/.test(t)) return ['US tenant', 'Individual tenant per domain', 'Choose 99, 50 or 25 mailboxes per domain'];
  if (/pre.?warm|warm.?up|warmed/.test(t)) return ['Send from day 1 — no warmup wait', 'Premium warmup pool, warmed for 20+ days', '3 inboxes per domain'];
  if (/workspace|g.?suite|gsuite|google/.test(t)) return ['Domain-level admin isolation', 'Full DNS and sequencer connection at no extra cost', 'Ready in 24 hours'];
  if (/365|microsoft|m365|outlook|office/.test(t)) return ['Lowest price on the market', '3 mailboxes per domain'];
  return [];
}
admin.get('/leads', ownerOr('leads'), asyncRoute(async (req, res) => {
  const { rows } = await query('SELECT id, kind, email, name, data, page, country, status, note, created_at FROM website_leads ORDER BY created_at DESC LIMIT 2000');
  res.json({ leads: rows, kinds: LEAD_KINDS, statuses: LEAD_STATUSES });
}));
admin.patch('/leads/:id', ownerOr('leads'), asyncRoute(async (req, res) => {
  const status = str(req.body.status, 20);
  if (status && !LEAD_STATUSES.includes(status)) throw new HttpError(400, 'Unknown status');
  const { rows: [l] } = await query(
    'UPDATE website_leads SET status = COALESCE(NULLIF($1, \'\'), status), note = COALESCE($2, note) WHERE id = $3 RETURNING id',
    [status, typeof req.body.note === 'string' ? str(req.body.note, 2000) : null, Number(req.params.id) || 0]);
  if (!l) throw new HttpError(404, 'Lead not found');
  res.json({ ok: true });
}));
// Send a friendly follow-up email to a lead (e.g. someone who revealed the
// Christmas price but hasn't ordered). Sets the lead to "contacted".
admin.post('/leads/:id/followup', ownerOr('leads'), asyncRoute(async (req, res) => {
  const { rows: [lead] } = await query('SELECT id, kind, email, name, data, status FROM website_leads WHERE id = $1', [Number(req.params.id) || 0]);
  if (!lead) throw new HttpError(404, 'Lead not found');
  if (!isEmail(lead.email)) throw new HttpError(400, 'This lead has no valid email to write to');
  if (!mailEnabled()) throw new HttpError(503, 'Email sending is not configured on the server');
  const settings = await getSettings();
  const first = (lead.name || '').trim().split(/\s+/)[0] || 'there';
  const site = settings.website_url || 'https://mithmill.com';
  const wa = (settings.whatsapp || '').trim();
  const contactLines = [`Email: ${settings.support_email}`, ...(wa ? [`WhatsApp: ${wa}`] : [])];
  const d = lead.data || {};
  let subject;
  let heading;
  let text;
  let cta;
  if (lead.kind === 'christmas_deal') {
    const what = [d.inboxes, d.inbox_type].filter(Boolean).join(' ');
    const price = d.deal_price ? ` at ${d.deal_price}${/inbox/i.test(d.deal_price) ? '' : ' per inbox'}` : '';
    // Highlights must match the inbox type the lead chose — "warmed / send from
    // day 1" is true only for pre-warmed, never Workspace / 365 / Azure.
    const highlights = leadHighlights(d.inbox_type);
    subject = `🎄 ${first}, your Christmas inbox deal is still reserved`;
    heading = 'Your exclusive Christmas price is still waiting';
    text = `Hey ${first},\n\n`
      + `Congrats on unlocking an exclusive discount in our Christmas deal${what ? ` — ${what} inboxes${price}` : ''}${d.monthly_total ? ` (${d.monthly_total}/month)` : ''}. `
      + `We've kept that price reserved just for you, but the Christmas offer won't be around much longer.\n\n`
      + `So — what's still stopping you from placing the order? Whether it's setup, deliverability, moving over from another provider, or just a question about pricing, our team can sort it out in minutes.\n\n`
      + (highlights.length ? `Why ${d.inbox_type || 'these inboxes'} from MithMill:\n${highlights.map((h) => `• ${h}`).join('\n')}\n\n` : '')
      + `Our team is on hand to help with setup and anything else you need — real humans, not a chatbot.\n\n`
      + `For a detailed message or to talk to our team, just reply to this email or reach us directly:\n`
      + `${contactLines.join('\n')}\n\n`
      + `Let's get your inboxes sending before the new year. 🚀`;
    cta = { label: 'Claim your Christmas deal', url: site };
  } else if (lead.kind === 'affiliate_application') {
    subject = `${first}, let's get your MithMill affiliate account live`;
    heading = 'Thanks for applying to the MithMill affiliate program';
    text = `Hey ${first},\n\n`
      + `Thanks for applying to become a MithMill affiliate — we'd love to have you on board.\n\n`
      + `What's the best way to help you get started? If you have any questions about commissions, payouts or the best way to promote us, our team is happy to walk you through all of it.\n\n`
      + `Just reply to this email or reach us directly:\n${contactLines.join('\n')}\n\n`
      + `Looking forward to working together. 🚀`;
    cta = { label: 'Visit MithMill', url: site };
  } else {
    subject = `${first}, following up from MithMill`;
    heading = 'Following up on your message';
    text = `Hey ${first},\n\n`
      + `Thanks for reaching out to MithMill — we wanted to follow up and make sure you got everything you needed.\n\n`
      + `Is there anything still holding you back, or a question we can answer for you? Our team is here to help.\n\n`
      + `Just reply to this email or reach us directly:\n${contactLines.join('\n')}\n\n`
      + `Talk soon. 🚀`;
    cta = { label: 'Visit MithMill', url: site };
  }
  const sent = await sendMail({
    to: lead.email,
    replyTo: settings.support_email,
    subject,
    heading,
    text,
    cta,
    note: `Questions? Email ${settings.support_email}${wa ? ` or message us on WhatsApp at ${wa}` : ''} — we usually reply within a few hours.`,
    reason: 'You receive this because you requested a quote or got in touch on mithmill.com.',
  });
  if (!sent) throw new HttpError(502, 'The email couldn\'t be sent. Check the mail settings and try again.');
  await query("UPDATE website_leads SET status = CASE WHEN status = 'new' THEN 'contacted' ELSE status END WHERE id = $1", [lead.id]);
  await audit.record(req.user, 'emailed', `Follow-up to ${lead.email} (${LEAD_KINDS[lead.kind] || lead.kind})`, []).catch(() => {});
  res.json({ ok: true, status: 'contacted' });
}));
admin.delete('/leads/:id', ownerOr('leads'), asyncRoute(async (req, res) => {
  await query('DELETE FROM website_leads WHERE id = $1', [Number(req.params.id) || 0]);
  res.json({ ok: true });
}));
admin.get('/leads.csv', ownerOr('leads'), asyncRoute(async (req, res) => {
  const { rows } = await query('SELECT * FROM website_leads ORDER BY created_at DESC');
  const keys = [...new Set(rows.flatMap((r) => Object.keys(r.data || {})))];
  const cell = (v) => `"${String(v === null || v === undefined ? '' : v).replace(/"/g, '""')}"`;
  const csv = [['Date', 'Form', 'Email', 'Name', ...keys, 'Status', 'Note', 'Country', 'Page'].map(cell).join(',')]
    .concat(rows.map((r) => [new Date(r.created_at).toISOString().slice(0, 16).replace('T', ' '), LEAD_KINDS[r.kind] || r.kind, r.email, r.name,
      ...keys.map((k) => (r.data || {})[k]), r.status, r.note, r.country, r.page].map(cell).join(','))).join('\n');
  res.attachment('mithmill-website-leads.csv').type('text/csv').send(csv);
}));

// The affiliate's own portal.
const affRouter = express.Router();
affRouter.use(auth, (req, res, next) => (req.user.role === 'affiliate' ? next() : next(new HttpError(403, 'Affiliates only'))));

affRouter.get('/overview', asyncRoute(async (req, res) => {
  const a = await getAffiliate(req.user.id);
  const [tot, clients, ledger, payouts, refs, pricing] = await Promise.all([
    affiliates.totals([a.user_id]),
    affiliates.clients(a.user_id),
    affiliates.ledger(a.user_id),
    affiliates.payouts(a.user_id),
    query('SELECT name, email, company, status, source, created_at FROM affiliate_referrals WHERE affiliate_id = $1 ORDER BY created_at DESC LIMIT 100', [a.user_id]),
    query("SELECT inbox_type, label FROM pricing WHERE inbox_type <> 'other' ORDER BY sort_order"),
  ]);
  const types = Object.entries(a.type_rates || {}).map(([k, v]) => ({ label: (pricing.rows.find((p) => p.inbox_type === k) || { label: k }).label, rate: Number(v) }));
  res.json({
    affiliate: {
      name: a.name, email: a.email, code: a.code, link: affiliates.referralLink(a.code), active: a.active,
      default_rate: Number(a.default_rate), type_rates: types, duration: a.duration, duration_months: a.duration_months,
      payout_method: a.payout_method, payout_details: affiliates.openDetails(a.payout_details),
    },
    holdDays: await affiliates.holdDays(),
    totals: tot[a.user_id],
    // Company names only: no client emails.
    clients: clients.map((c) => ({ id: c.id, name: c.company || c.name || 'Client', since: c.affiliate_since, status: c.status, mailboxes: c.mailboxes, earned: c.earned })),
    ledger: ledger.map(({ client_id: cid, ...l }) => l),
    payouts: payouts.map(({ created_by: cb, ...p }) => p),
    referrals: refs.rows,
  });
}));

affRouter.put('/payout-details', notWatching, asyncRoute(async (req, res) => {
  const method = str(req.body.method, 60);
  const details = str(req.body.details, 2000);
  await query('UPDATE affiliates SET payout_method = $1, payout_details = $2 WHERE user_id = $3', [method, affiliates.sealDetails(details), req.user.id]);
  res.json({ ok: true });
}));

affRouter.post('/referrals', asyncRoute(async (req, res) => {
  const a = await getAffiliate(req.user.id);
  if (!a.active) throw new HttpError(400, 'Your affiliate account is paused. Please contact MithMill.');
  const r = await newReferral(a, req.body, 'portal', req.ip);
  if (r.duplicate) throw new HttpError(400, 'Someone already referred that email. MithMill will be in touch with them.');
  res.status(201).json({ ok: true });
}));

affRouter.get('/earnings.csv', asyncRoute(async (req, res) => {
  const rows = await affiliates.ledger(req.user.id, 100000);
  const cell = (v) => `"${String(v === null || v === undefined ? '' : v).replace(/"/g, '""')}"`;
  const csv = [['Date', 'Client', 'Invoice', 'What', 'Invoice amount', 'Rate %', 'Commission', 'Status'].map(cell).join(',')]
    .concat(rows.map((r) => [String(new Date(r.earned_at).toISOString()).slice(0, 10), r.client, r.invoice_id || '', r.note,
      r.kind === 'manual' ? '' : r.base, r.kind === 'manual' ? '' : r.rate, r.amount, r.status].map(cell).join(','))).join('\n');
  res.attachment('mithmill-commissions.csv').type('text/csv').send(csv);
}));

app.use('/api/affiliate', affRouter);

// ---- Connect worker API (our own laptops; Bearer mmw_ token from Admin → Pre-warmed → Laptops).
const workerApi = express.Router();
workerApi.use(asyncRoute(async (req, res, next) => {
  const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const w = await handoff.workerByToken(t, req.ip, String(req.headers['x-worker-version'] || '').slice(0, 20) || null);
  if (!w) throw new HttpError(401, 'Unknown connect worker token');
  req.worker = w;
  next();
}));
const workerJob = async (req) => {
  const { rows: [j] } = await query("SELECT id FROM connect_jobs WHERE id = $1 AND worker_id = $2 AND status = 'running'", [Number(req.params.id) || 0, req.worker.id]);
  if (!j) throw new HttpError(404, 'This job is no longer assigned to this laptop');
  return j;
};
workerApi.post('/next', asyncRoute(async (req, res) => res.json(await handoff.claimForWorker(req.worker))));
workerApi.get('/jobs/:id/code', asyncRoute(async (req, res) => { await workerJob(req); res.json(await handoff.currentCode(Number(req.params.id)) || { code: null }); }));
workerApi.post('/jobs/:id/step', asyncRoute(async (req, res) => {
  await workerJob(req);
  await query('UPDATE connect_jobs SET step = $2 WHERE id = $1', [Number(req.params.id), String(req.body.step || '').slice(0, 200)]);
  res.json({ ok: true });
}));
workerApi.post('/jobs/:id/result', asyncRoute(async (req, res) => {
  await workerJob(req);
  res.json(await handoff.workerResult(req.worker, Number(req.params.id), req.body || {}));
}));
app.use('/api/worker', workerApi);
// The worker program itself (no secrets in it): Admin → Pre-warmed → Laptops shows how to install it.
const WORKER_FILES = { 'worker.js': 'worker/worker.js', 'package.json': 'worker/package.json', 'signin.js': 'signin.js' };
app.get('/worker/:file', (req, res) => {
  const f = WORKER_FILES[req.params.file];
  if (!f) return res.status(404).end();
  res.type(req.params.file.endsWith('.json') ? 'application/json' : 'application/javascript').sendFile(path.join(__dirname, f));
});

app.use('/api/admin', shared);
app.use('/api/admin', admin);

// Unsubscribe from offer emails. The link opens a page with a button (so mail
// scanners that open links don't unsubscribe anyone); mail apps' one-click
// unsubscribe POSTs straight here.
const unsubPage = (title, msg, form) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f7f6;font-family:Inter,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:#0f172a}
.c{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:36px 32px;max-width:420px;margin:16px;text-align:center;box-shadow:0 10px 30px rgba(15,23,42,.06)}
h1{font-size:21px;margin:0 0 10px}p{color:#475569;line-height:1.6;margin:0 0 20px}button{background:#211c5c;color:#fff;border:0;border-radius:10px;padding:12px 22px;font:600 15px inherit;cursor:pointer}</style></head>
<body><div class="c"><h1>${title}</h1><p>${msg}</p>${form || ''}</div></body></html>`;
app.get('/unsubscribe', (req, res) => {
  const uid = Number(req.query.u) || 0;
  if (!broadcast.validToken(uid, req.query.t)) return res.status(400).type('html').send(unsubPage('Link not valid', 'This unsubscribe link is not valid. Reply to any of our emails and we will take you off the list.'));
  res.type('html').send(unsubPage('Unsubscribe from offers?', 'You will stop getting offer emails from MithMill. Invoices and account emails still reach you.',
    `<form method="post" action="/unsubscribe?u=${uid}&t=${encodeURIComponent(String(req.query.t))}"><button type="submit">Unsubscribe</button></form>`));
});
app.post('/unsubscribe', express.urlencoded({ extended: false }), asyncRoute(async (req, res) => {
  const ok = await broadcast.unsubscribe(Number(req.query.u) || 0, req.query.t);
  if (!ok) return res.status(400).type('html').send(unsubPage('Link not valid', 'This unsubscribe link is not valid.'));
  res.type('html').send(unsubPage('You are unsubscribed', 'You will not get offer emails from MithMill any more. Invoices and account emails still reach you.'));
}));

// External scheduler hook (e.g. cron-job.org hitting this daily). Also wakes a
// sleeping free-tier service so reminders still go out.
app.all('/api/cron/billing', asyncRoute(async (req, res) => {
  if (!CRON_SECRET || req.query.key !== CRON_SECRET) throw new HttpError(403, 'Forbidden');
  res.json(await billing.runBilling());
}));

app.get('/healthz', (req, res) => res.json({ ok: true }));

// ---------------------------------------------------------------- static + errors

// The page is served with its CSS/JS URLs stamped with a per-deploy version,
// and nothing is cached without re-checking, so a deploy reaches every
// browser on the next page load instead of hiding behind a stale copy.
const fs = require('fs');
const ASSET_VERSION = crypto.createHash('sha1')
  .update(['app.js', 'styles.css'].map((f) => fs.readFileSync(path.join(__dirname, 'public', f))).join(''))
  .digest('hex').slice(0, 10);
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
  .replace('href="styles.css"', `href="styles.css?v=${ASSET_VERSION}"`)
  .replace('src="app.js"', `src="app.js?v=${ASSET_VERSION}"`);
const sendIndex = (req, res) => res.set('Cache-Control', 'no-cache').type('html').send(INDEX_HTML);
app.get(['/', '/index.html'], sendIndex);
// Domain host and sequencer logos (public: they're on the login-free pages too).
app.get('/brand-logo/:key', asyncRoute(brandlogos.handler));
// QR reader for importing Google Authenticator's export codes (admin, loaded on demand).
app.get('/vendor/jsQR.js', (req, res) => res.set('Cache-Control', 'public, max-age=604800').sendFile(require.resolve('jsqr/dist/jsQR.js')));

app.use(express.static(path.join(__dirname, 'public'), {
  index: false,
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
}));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 && !(err instanceof HttpError) ? 'Something went wrong' : err.message, ...(err.code ? { code: err.code } : {}) });
});

async function fixAzurePrewarm() {
  const { rows: [done] } = await query("SELECT 1 FROM settings WHERE key = 'fix_azure_prewarm_20261213'");
  if (done) return;
  await inTransaction(async (db) => {
    const { rows } = await db.query(`UPDATE prewarmed SET inbox_type = 'microsoft_pre_warmed'
      WHERE inbox_type = 'azure' AND created_at >= '2026-12-13' AND created_at < '2026-12-14'
        AND EXISTS (SELECT 1 FROM pricing WHERE inbox_type = 'microsoft_pre_warmed') RETURNING lower(email) AS email`);
    const m = rows.length ? await db.query("UPDATE mailboxes SET inbox_type = 'microsoft_pre_warmed', updated_at = now() WHERE inbox_type = 'azure' AND lower(email) = ANY($1)", [rows.map((r) => r.email)]) : { rowCount: 0 };
    await db.query("INSERT INTO settings (key, value) VALUES ('fix_azure_prewarm_20261213', $1) ON CONFLICT (key) DO NOTHING", [new Date().toISOString()]);
    console.log(`[prewarmed] azure fix: ${rows.length} pre-warmed inbox(es) and ${m.rowCount} mailbox(es) set to Microsoft Pre Warmed`);
  });
}

// ---------------------------------------------------------------- boot

async function ensureAdmin() {
  if (!ADMIN_EMAIL) return;
  const { rows: [user] } = await query('SELECT id FROM users WHERE email = $1', [ADMIN_EMAIL]);
  if (user) {
    await query("UPDATE users SET role = 'admin' WHERE id = $1", [user.id]);
    return;
  }
  const password = process.env.ADMIN_PASSWORD;
  if (!password || password.length < 8) {
    console.warn('ADMIN_PASSWORD (8+ chars) is required to create the admin account');
    return;
  }
  await query(
    "INSERT INTO users (email, name, company, password_hash, role) VALUES ($1, 'Mithmill Admin', 'Mithmill', $2, 'admin')",
    [ADMIN_EMAIL, await bcrypt.hash(password, 10)],
  );
  console.log(`Created admin account ${ADMIN_EMAIL}`);
}

// One-time fix: invoices created with mailbox lines but no batch (before the
// invoice editor could add batches) never counted on the client's dashboard.
// Turn them into active monthly batches, once.
async function linkStandaloneInvoices() {
  const flag = 'standalone_invoices_linked_v1';
  const { rows: [done] } = await query('SELECT 1 FROM settings WHERE key = $1', [flag]);
  if (done) return;
  const { rows } = await query(
    `SELECT i.id FROM invoices i
      WHERE i.order_id IS NULL AND i.status <> 'void'
        AND EXISTS (SELECT 1 FROM invoice_items it JOIN pricing p ON p.inbox_type = it.inbox_type WHERE it.invoice_id = i.id)
      ORDER BY i.id`,
  );
  for (const { id } of rows) {
    try {
      const ids = await createBatchesFromInvoice(id, 1);
      console.log(`Invoice #${id}: added batch(es) ${ids.join(', ')}`);
    } catch (err) {
      console.warn(`Invoice #${id}: not converted (${err.message})`);
    }
  }
  await query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [flag, new Date().toISOString()]);
}

// One-time: recurring Other lines saved on batch invoices before they became batches.
// One batch with several types: batches made from one invoice's lines become
// parts of that invoice's batch, and parts' own upcoming unpaid renewal
// invoices merge into the batch's invoice for the same period.
async function linkBatchParts() {
  const linked = await query(
    `UPDATE orders o SET parent_order_id = i.order_id FROM invoices i, orders b
      WHERE o.from_invoice_id = i.id AND i.order_id IS NOT NULL AND o.id <> i.order_id AND b.id = i.order_id
        AND b.parent_order_id IS NULL AND o.parent_order_id IS NULL AND o.user_id = b.user_id RETURNING o.id, i.order_id`);
  for (const r of linked.rows) console.log(`Batch ${r.id} is now part of batch ${r.order_id}`);
  const linkedIds = linked.rows.map((r) => r.id);
  const { rows: own } = await query(
    `SELECT pi.id, pi.order_id AS part, pi.period_start, o.parent_order_id AS parent FROM invoices pi JOIN orders o ON o.id = pi.order_id
      WHERE o.parent_order_id IS NOT NULL AND pi.status = 'unpaid' AND pi.period_start IS NOT NULL AND pi.period_start >= $1`, [billing.today()]);
  for (const p of own) {
    const { rows: [main] } = await query('SELECT id, status FROM invoices WHERE order_id = $1 AND period_start = $2', [p.parent, p.period_start]);
    if (main && main.status !== 'unpaid') continue;
    if (main) {
      // Move the part's lines onto the batch's invoice.
      const { rows: [{ n }] } = await query('SELECT count(*)::int AS n FROM invoice_items WHERE invoice_id = $1', [main.id]);
      await query('UPDATE invoice_items SET invoice_id = $1, sort_order = sort_order + $3 WHERE invoice_id = $2', [main.id, p.id, n]);
      await query('UPDATE invoices SET amount = (SELECT COALESCE(SUM(quantity * unit_price), 0) FROM invoice_items WHERE invoice_id = $1) - discount WHERE id = $1', [main.id]);
      await query('DELETE FROM invoices WHERE id = $1', [p.id]);
      await billing.resellerCost(main.id);
      console.log(`Invoice #${p.id} merged into batch ${p.parent}'s invoice #${main.id}`);
    } else {
      await query("UPDATE invoices SET status = 'void' WHERE id = $1", [p.id]);
      console.log(`Invoice #${p.id} voided: batch ${p.part} now renews on batch ${p.parent}'s invoice`);
    }
  }
  // The batch's upcoming renewal invoice gets newly linked parts' lines.
  for (const id of linkedIds) {
    const n = await billing.addPartToUpcomingInvoices(id);
    if (n) console.log(`Batch ${id}: added to its batch's upcoming renewal invoice`);
  }
}

async function syncExistingOtherLines() {
  // One-time undo: the first version of the repair below also made a batch from
  // the only mailbox line of invoices whose line type differs from their batch
  // (e.g. invoice #8). Remove those batches if nothing else uses them yet.
  const undo = 'mailbox_lines_undo_v2';
  const { rows: [undone] } = await query('SELECT 1 FROM settings WHERE key = $1', [undo]);
  if (!undone) {
    const { rows: wrong } = await query(
      `SELECT o.id, o.from_invoice_id FROM orders o JOIN invoices i ON i.id = o.from_invoice_id
        WHERE o.id <> i.order_id AND o.inbox_type <> 'other'
          AND (SELECT count(*) FROM invoice_items it WHERE it.invoice_id = i.id AND it.inbox_type <> 'other') = 1
          AND NOT EXISTS (SELECT 1 FROM invoices x WHERE x.order_id = o.id)
          AND NOT EXISTS (SELECT 1 FROM mailboxes m WHERE m.order_id = o.id)`);
    for (const w of wrong) {
      await query('DELETE FROM orders WHERE id = $1', [w.id]);
      console.log(`Invoice #${w.from_invoice_id}: removed batch ${w.id} (its only line belongs to the invoice's own batch)`);
    }
    await query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [undo, new Date().toISOString()]);
  }
  // One-time: invoices linked to a batch that also carry another mailbox type.
  const flag2 = 'mailbox_lines_synced_v1';
  const { rows: [done2] } = await query('SELECT 1 FROM settings WHERE key = $1', [flag2]);
  if (!done2) {
    const { rows } = await query(
      `SELECT i.id FROM invoices i JOIN orders o ON o.id = i.order_id
        WHERE i.status <> 'void' AND EXISTS (SELECT 1 FROM invoice_items it WHERE it.invoice_id = i.id
          AND it.inbox_type <> 'other' AND it.inbox_type <> o.inbox_type) ORDER BY i.id`);
    for (const { id } of rows) {
      const ids = await syncRecurringOtherLines(id);
      if (ids.length) console.log(`Invoice #${id}: extra line(s) now batch(es) ${ids.join(', ')}`);
    }
    await query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [flag2, new Date().toISOString()]);
  }
  const flag = 'other_lines_synced_v1';
  const { rows: [done] } = await query('SELECT 1 FROM settings WHERE key = $1', [flag]);
  if (done) return;
  const { rows } = await query(
    `SELECT DISTINCT i.id FROM invoices i JOIN invoice_items it ON it.invoice_id = i.id
      WHERE i.order_id IS NOT NULL AND i.status <> 'void' AND it.inbox_type = 'other' AND it.recurring ORDER BY i.id`);
  for (const { id } of rows) {
    const ids = await syncRecurringOtherLines(id);
    if (ids.length) console.log(`Invoice #${id}: recurring Other line(s) now batch(es) ${ids.join(', ')}`);
  }
  await query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [flag, new Date().toISOString()]);
}

// One-time: Sold by moved from batches/invoices to the client. Each client
// takes the value from their most recent invoice or batch that had one.
async function moveSoldByToClients() {
  const flag = 'sold_by_on_clients_v1';
  const { rows: [done] } = await query('SELECT 1 FROM settings WHERE key = $1', [flag]);
  if (done) return;
  await query(`UPDATE users u SET sold_by = s.sold_by FROM (
      SELECT DISTINCT ON (user_id) user_id, sold_by FROM (
        SELECT user_id, sold_by, created_at FROM invoices WHERE sold_by <> ''
        UNION ALL SELECT user_id, sold_by, created_at FROM orders WHERE sold_by <> '') x
      ORDER BY user_id, created_at DESC) s
    WHERE u.id = s.user_id AND u.sold_by = ''`);
  await query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [flag, new Date().toISOString()]);
}

async function scheduledBilling() {
  try {
    const result = await billing.runBilling();
    if (result.remindersSent) console.log('Billing run:', result);
  } catch (err) {
    console.error('Billing run failed:', err);
  }
}

(async () => {
  await migrate();
  await ensureAdmin();
  await linkStandaloneInvoices();
  await syncExistingOtherLines();
  await linkBatchParts();
  await units.load();
  await moveSoldByToClients();
  const fixedLocations = await geo.forgetCloudflareLocations();
  if (fixedLocations) console.log(`Cleared ${fixedLocations} location(s) recorded from Cloudflare addresses`);
  // Resellers' invoices from before reseller prices existed get their cost worked out.
  const { rows: uncosted } = await query(
    'SELECT i.id FROM invoices i JOIN users u ON u.id = i.user_id WHERE u.reseller_id IS NOT NULL AND i.reseller_cost IS NULL');
  for (const { id } of uncosted) await billing.resellerCost(id);
  // One-time: pre-warmed types don't need the client's domains.
  await query(`INSERT INTO settings (key, value) VALUES ('prewarmed_no_domains_v1', now()::text) ON CONFLICT (key) DO NOTHING`).then(async (r) => {
    if (r.rowCount) await query("UPDATE pricing SET needs_domains = false WHERE label ~* 'pre.?warm' OR inbox_type ~* 'pre_?warm'");
  });
  await syncEmailBrand();
  // One-time switch requested by Mithmill: cancellation requests go to support@.
  await query(
    `INSERT INTO settings (key, value) VALUES ('support_email_moved_v1', now()::text) ON CONFLICT (key) DO NOTHING`,
  ).then(async (r) => {
    if (r.rowCount) await query("UPDATE settings SET value = 'support@mithmill.com' WHERE key = 'support_email'");
  });
  // One-time: list the domains already written on batches.
  await query(`INSERT INTO settings (key, value) VALUES ('domains_imported_v1', now()::text) ON CONFLICT (key) DO NOTHING`).then(async (r) => {
    if (r.rowCount) console.log(`Domains: imported ${(await importBatchDomains('true', [])).length} from batches`);
  });
  const fromMailboxes = await domainsFromAllMailboxes();
  if (fromMailboxes) console.log(`Domains: added ${fromMailboxes} from uploaded mailboxes`);
  // One-time: invoice #10288's unpaid alert was claimed by a run that crashed before sending it.
  await query(`INSERT INTO settings (key, value) VALUES ('realert_10288_v1', now()::text) ON CONFLICT (key) DO NOTHING`).then(async (r) => {
    if (r.rowCount) await query("UPDATE invoices SET overdue_alert_at = NULL WHERE id = 10288 AND status = 'unpaid' AND overdue_alert_at < '2026-12-01T18:04:00Z'");
  }).catch((err) => console.error('Re-alert repair failed:', err.message));
  // One-time: batches whose newest invoice was corrected before invoices updated batches.
  await query(`INSERT INTO settings (key, value) VALUES ('batch_qty_from_invoice_v1', now()::text) ON CONFLICT (key) DO NOTHING`).then(async (r) => {
    if (!r.rowCount) return;
    const { rows } = await query(`SELECT DISTINCT ON (order_id) id FROM invoices WHERE order_id IS NOT NULL AND status <> 'void'
                                   ORDER BY order_id, COALESCE(issue_date, created_at::date) DESC, id DESC`);
    for (const { id } of rows) {
      for (const c of await syncBatchFromInvoice(id)) console.log(`Batch #${c.id}: ${c.from} -> ${c.to} mailboxes (from invoice #${id})`);
    }
  }).catch((err) => console.error('Batch size repair failed:', err.message));
  app.listen(PORT, () => console.log(`Mithmill client portal on :${PORT}`));
  brandlogos.warm();
  scheduledBilling();
  setInterval(scheduledBilling, 60 * 60 * 1000);
  // After repairs, domains with problems are rechecked right away (the checks may have improved).
  repairGluedDomains().catch((err) => console.error('Glued domain repair failed:', err))
    .then(async () => checkDomains((await query("SELECT id FROM domains WHERE dns_status = 'error'")).rows.map((r) => r.id)))
    .catch((err) => console.error('Domain recheck failed:', err))
    .then(recheckDomains);
  setInterval(recheckDomains, 60 * 60 * 1000);
  // Pre-warmed stock: stage moves hourly, domain expiry lookups in the background.
  const prewarmTick = () => prewarmed.advance().then(() => prewarmed.checkExpiry()).catch((err) => console.warn('[prewarmed]', err.message));
  prewarmTick();
  setInterval(prewarmTick, 60 * 60 * 1000);
  // Expiry lookups also every 15 minutes, so rate-limited registries are retried soon.
  setInterval(() => prewarmed.checkExpiry().catch((err) => console.warn('[prewarmed]', err.message)), 15 * 60 * 1000);
  connector.start().catch((err) => console.error('[connect] start failed:', err));
  gworkspace.start();
  apppw.start();
  broadcast.kick(); // finish any offer email that was sending before a restart
  // Affiliate commissions: catch up on any invoice changes, and send the monthly statements.
  affiliates.tick();
  setInterval(affiliates.tick, 60 * 60 * 1000);
  setTimeout(() => postmaster.refreshLevels().catch((err) => console.warn('[postmaster] levels:', err.message)), 20 * 1000);
  // One-off (Dec 2026): the 13 Dec Microsoft pre-warmed upload was typed Azure by the old type matching.
  setTimeout(() => fixAzurePrewarm().catch((err) => console.warn('[prewarmed] azure fix:', err.message)), 25 * 1000);
  setTimeout(postmaster.tick, 90 * 1000);
  setInterval(postmaster.tick, 60 * 60 * 1000);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

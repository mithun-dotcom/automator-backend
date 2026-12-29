'use strict';

// ------------------------------------------------------------------ utils

const $app = document.getElementById('app');

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.startsWith('/api/auth/')) {
    state.me = null;
    go('#/login');
    throw new Error(data.error || 'Please log in');
  }
  if ((data.code === 'vpn' || data.code === 'blocked') && !/^\/api\/(auth|invites)\//.test(url)) {
    // "Block VPN" is on and they're on a VPN, or the owner paused their access: nothing works until that changes.
    if (data.code === 'vpn') renderVpnBlocked(); else renderAccessPaused(data.error);
    throw Object.assign(new Error(data.error), { vpn: true });
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Turns URLs in already-escaped text into links.
const linkify = (html) => html.replace(/\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)]/g, (u) => `<a href="${u}" target="_blank" rel="noopener">${u}</a>`);
const money = (n) => `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function fmtDate(d) {
  if (!d) return '—';
  const s = String(d);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : new Date(s);
  return date.toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', ...(s.length === 10 ? { timeZone: 'UTC' } : {}),
  });
}

function fmtWhen(ts) {
  return new Date(ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

const STATUS_LABEL = { pending: 'Pending', in_progress: 'Setting up', active: 'Active', cancelled: 'Cancelled', paid: 'Paid', unpaid: 'Unpaid', void: 'Void', overdue: 'Overdue' };
const badge = (s) => `<span class="badge b-${esc(s)}">${esc(STATUS_LABEL[s] || s)}</span>`;

const TYPE_INFO = {
  google_workspace: 'Google Workspace mailboxes set up on your domains.',
  azure: 'Microsoft mailboxes provisioned through an Azure tenant.',
  m365_admin: 'Microsoft 365 mailboxes, with admin access to the tenant.',
  m365_non_admin: 'Microsoft 365 mailboxes, without tenant admin access.',
};

const ACCESS_LABEL = {
  delegate: 'I will add Mithmill as a delegate / team member at my registrar',
  registrar_login: 'I will share my registrar login with Mithmill',
  client_dns: 'I will update the DNS records myself',
};
const SEQUENCERS = ['Instantly', 'Smartlead', 'PlusVibe', 'EmailBison', 'ManyReach', 'Lemlist', 'Reply.io', 'Other', 'None'];

let toastTimer;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

const go = (hash) => { if (location.hash !== hash) location.hash = hash; else route(); };
const lines = (s) => String(s || '').split('\n').map((l) => l.trim()).filter(Boolean);

function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}

// Disables the submit button while `fn` runs and shows errors under the form.
function onSubmit(form, fn) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('[type=submit]');
    const err = form.querySelector('.error:not(.csv-err)');
    if (err) err.textContent = '';
    if (btn) btn.disabled = true;
    try {
      await fn(formData(form));
    } catch (ex) {
      if (err) err.textContent = ex.message; else toast(ex.message);
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
    }
  });
}

// Onboarding CSV: same rules as the server (onboarding.js), checked on upload
// so the client sees problems straight away.
function parseCsv(text) {
  const rows = []; let row = []; let field = ''; let quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; } else if (c === '"') quoted = false; else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}

function checkOnboardingCsv(text) {
  const norm = (h) => String(h).toLowerCase().replace(/[^a-z0-9]/g, '');
  const all = parseCsv(text);
  if (all.length < 2) throw new Error('The CSV has no rows under the header. Add one row per mailbox user.');
  const header = all[0].map(norm);
  const col = (name) => header.indexOf(norm(name));
  const need = ['Domain name', 'Full name', 'Username'];
  const missing = need.filter((n) => col(n) === -1);
  if (missing.length) throw new Error(`The CSV is missing these columns: ${missing.join(', ')}. Please use the sample file.`);
  const rows = all.slice(1).map((r) => ({ domain: (r[col('Domain name')] || '').trim(), name: (r[col('Full name')] || '').trim(), user: (r[col('Username')] || '').trim() }));
  rows.forEach((r, i) => { if (!r.domain || !r.name || !r.user) throw new Error(`Row ${i + 2}: domain name, full name and username are required`); });
  const domains = [...new Set(rows.map((r) => r.domain.toLowerCase()))];
  return { users: rows.length, domains, usernames: rows.map((r) => `${r.name} - ${r.user}@${r.domain}`) };
}

function cancelNote() {
  return `<div class="note note-info"><span class="note-icon">${icon('mail')}</span><div><strong>Need to cancel?</strong> ${esc(state.dash.cancelNote)}</div></div>`;
}

// Team members ("staff") get the admin panel too; the owner ("admin") also
// sees Team and Settings.
// Admins, team members and resellers all use the admin-style panel; a
// reseller's is limited to their own clients.
const isAdminRole = (r) => r === 'admin' || r === 'staff' || r === 'reseller';
const isOwner = () => state.me && state.me.role === 'admin';
// The owner, or a team member the owner granted this permission (Team page).
const can = (k) => Boolean(isOwner() || (state.me && state.me.role === 'staff' && (state.me.perms || []).includes(k)));
const seesResellerClients = () => isOwner() || can('reseller_invoices') || can('resellers');
const isReseller = () => state.me && state.me.role === 'reseller';
const isAffiliate = () => state.me && state.me.role === 'affiliate';
// Resellers use the same pages against their own, scoped API.
const API = () => (isReseller() ? '/api/reseller' : '/api/admin');

// ------------------------------------------------------------------ state + router

const state = { me: undefined, dash: null, admin: null, order: null };

async function route() {
  const hash = location.hash || '#/';
  const parts = hash.replace(/^#\/?/, '').split('/');

  if (parts[0] === 'invite' && parts[1]) return renderInvite(parts[1]);
  if (parts[0] === 'forgot') return renderForgot();
  if (parts[0] === 'join' && parts[1]) return renderJoin(parts[1]);

  if (state.me === undefined) {
    try { state.me = await api('GET', '/api/me'); } catch (ex) { state.me = null; if (ex.vpn) return; }
  }
  if (!state.me) { updateWatchBar(); return renderLogin(); }
  updateWatchBar();
  applyClientBrand();
  if (!state.me.watching && !state.me.resellerClient) tawkIdentify();
  setAdminTabs();
  // Resellers sign the Reseller Agreement before anything else.
  if (isReseller() && !state.agreementOk && !state.me.watching && parts[0] !== 'password') {
    try {
      const ag = await api('GET', '/api/reseller/agreement');
      if (!ag.signed) return renderAgreement(ag);
      state.agreementOk = true;
    } catch (ex) {
      $app.innerHTML = `<div class="boot">${esc(ex.message)}</div>`;
      return;
    }
  }
  if (isAffiliate()) {
    try {
      if (parts[0] === 'password') return renderPassword();
      if (parts[0] !== 'affiliate') return go('#/affiliate');
      return await renderAffiliatePortal(parts[1] || 'home');
    } catch (ex) {
      $app.innerHTML = `<div class="boot">${esc(ex.message)}</div>`;
      return;
    }
  }
  if (parts[0] === 'login' || parts[0] === '') return go(isAdminRole(state.me.role) ? '#/admin' : '#/dashboard');

  try {
    if (parts[0] === 'password') return renderPassword();
    if (isAdminRole(state.me.role)) {
      if (parts[0] !== 'admin') return go('#/admin');
      return await renderAdmin(parts[1] || 'orders', parts[2], parts[3]);
    }
    if (parts[0] === 'admin') return go('#/dashboard');
    return await renderClient(parts[0], parts[1], parts[2]);
  } catch (ex) {
    $app.innerHTML = `<div class="boot">${esc(ex.message)}</div>`;
  }
}
window.addEventListener('hashchange', () => { pageEnter(); route(); });

// Tells the Tawk.to chat (loaded in index.html) who is chatting, so chats show
// the person's name, email and whether they're a client, reseller or admin.
let tawkDone = '';
function tawkIdentify() {
  const me = state.me;
  if (!me || !window.Tawk_API || tawkDone === me.email) return;
  const attrs = {
    name: me.name || me.email,
    email: me.email,
    role: me.role === 'admin' ? 'Owner' : me.role === 'staff' ? 'Team member' : me.role === 'reseller' ? 'Reseller' : me.role === 'affiliate' ? 'Affiliate' : 'Client',
    ...(me.company ? { company: me.company } : {}),
  };
  const apply = () => {
    try { window.Tawk_API.setAttributes(attrs, () => {}); tawkDone = me.email; } catch { /* chat not ready */ }
  };
  if (typeof window.Tawk_API.setAttributes === 'function') apply();
  else window.Tawk_API.onLoad = apply;
}

const ICONS = {
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  eyeOff: '<path d="M3 3l18 18"/><path d="M10.6 5.1A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.2M6.6 6.6C3.9 8.4 2 12 2 12s3.5 7 10 7a9.8 9.8 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  download: '<path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  upload: '<path d="M12 15V3M7 8l5-5 5 5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  shield: '<path d="M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6z"/><path d="m9 12 2 2 4-4"/>',
  pause: '<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>',
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  flame: '<path d="M12 22c4 0 7-2.7 7-6.8 0-4.2-3.2-6.4-4.4-9.7-.3-.8-1.3-1-1.8-.3C11.5 7.3 13 9 11 10.6 10 9.7 9.6 8.6 9.4 7.7c-.1-.6-.9-.8-1.2-.2C7 9.4 5 11.8 5 15.2 5 19.3 8 22 12 22z"/>',
  calendar: '<rect x="3" y="4.5" width="18" height="16.5" rx="2.5"/><path d="M3 9.5h18M8 2.5v4M16 2.5v4"/>',
  receipt: '<path d="M5 2.5h14v19l-2.3-1.5-2.4 1.5-2.3-1.5-2.3 1.5-2.4-1.5L5 21.5z"/><path d="M9 7.5h6M9 11.5h6M9 15.5h4"/>',
  link: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/>',
  x: '<path d="M17 7 7 17M7 7l10 10"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  minus: '<path d="M6 12h12"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.8-3.5M4 4v4h4M4 13a8 8 0 0 0 14.8 3.5M20 20v-4h-4"/>',
  sparkle: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/>',
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5h13l3.5 7v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-6z"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  lock: '<rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
  send: '<path d="M21 3 10.5 13.5M21 3l-6.5 18-4-7.5L3 9.5z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  gauge: '<path d="M12 14l4-4"/><path d="M3.3 19a10 10 0 1 1 17.4 0"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><path d="M21 3v5h-5"/>',
  edit: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  affiliate: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M19 8v6M16 11h6"/>',
  megaphone: '<path d="M3 11v2a1 1 0 0 0 1 1h2l5 4V6L6 10H4a1 1 0 0 0-1 1z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/>',
  dashboard: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  order: '<circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/>',
  billing: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20M6 15h4"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  orders: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  clients: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  invoices: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M16 13H8M16 17H8M10 9H8"/>',
  team: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1"/><path d="m17 3 1.5 1.5L21 2"/>',
  chart: '<path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 6-7"/>',
  map: '<path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  reseller: '<rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/>',
  settings: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  close: '<path d="M18 6 6 18M6 6l12 12"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
  mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-10 6L2 7"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
};
const icon = (name) => `<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ''}</svg>`;

// ---- Brand marks for mailbox types (Google, Microsoft, Azure; pre-warmed
// types get a small flame). The provider is read from the type key or label,
// so types the owner adds later pick up the right mark too.
const BRAND_SVG = {
  google: '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#FBBC05" d="M43.6 20.1H42V20H24v8h11.3c-1.6 4.7-6.1 8-11.3 8-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3l5.7-5.7C34 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z"/><path fill="#EA4335" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 8 3l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#34A853" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2A11.9 11.9 0 0 1 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#4285F4" d="M43.6 20.1H42V20H24v8h11.3a12 12 0 0 1-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z"/></svg>',
  microsoft: '<svg viewBox="0 0 23 23" aria-hidden="true"><path fill="#F25022" d="M1 1h10v10H1z"/><path fill="#7FBA00" d="M12 1h10v10H12z"/><path fill="#00A4EF" d="M1 12h10v10H1z"/><path fill="#FFB900" d="M12 12h10v10H12z"/></svg>',
  azure: '<svg viewBox="0 0 96 96" aria-hidden="true"><defs><linearGradient id="az-a" x1="58.97" y1="9.23" x2="31.04" y2="91.7" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#114a8b"/><stop offset="1" stop-color="#0669bc"/></linearGradient><linearGradient id="az-c" x1="46.2" y1="11.48" x2="76.86" y2="93.18" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#3ccbf4"/><stop offset="1" stop-color="#2892df"/></linearGradient></defs><path fill="url(#az-a)" d="M33.34 6.54h26.04l-27.03 80.1a4.15 4.15 0 0 1-3.94 2.81H8.15a4.14 4.14 0 0 1-3.93-5.47L29.4 9.37a4.15 4.15 0 0 1 3.94-2.83z"/><path fill="#0078d4" d="M71.18 60.26H29.89a1.91 1.91 0 0 0-1.31 3.31l26.53 24.76a4.17 4.17 0 0 0 2.85 1.12h23.38z"/><path fill="url(#az-c)" d="M66.6 9.36a4.14 4.14 0 0 0-3.93-2.82H33.65a4.15 4.15 0 0 1 3.93 2.82l25.18 74.62a4.15 4.15 0 0 1-3.93 5.47h29.02a4.15 4.15 0 0 0 3.93-5.47z"/></svg>',
  other: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="#64748b" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m4 7 8 6 8-6"/></svg>',
};
const FLAME_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="#f97316" d="M12 2s5 4.5 5 10a5 5 0 0 1-10 0c0-2 1-3.5 1-3.5S9 11 10.5 11C10.5 7 12 2 12 2z"/><path fill="#fde047" d="M12 13s2 1.6 2 3.4a2 2 0 0 1-4 0c0-1.3 2-3.4 2-3.4z"/></svg>';
function brandOf(type, label) {
  const k = `${type || ''} ${label || ''}`.toLowerCase();
  return {
    brand: /google|gmail|gsuite|workspace/.test(k) ? 'google' : /azure/.test(k) ? 'azure' : /m365|microsoft|office|outlook|365/.test(k) ? 'microsoft' : 'other',
    warm: /pre[\s_-]?warm/.test(k),
  };
}
// Just the mark, sized by the caller's font-size.
function brandLogo(type, label, cls = '') {
  const { brand, warm } = brandOf(type, label);
  return `<span class="brand-logo brand-${brand} ${cls}" title="${esc(label || '')}">${BRAND_SVG[brand]}${warm ? `<span class="brand-warm">${FLAME_SVG}</span>` : ''}</span>`;
}
// Mark + name, for tables and lists.
// Types sold per domain (pricing.per_domain = inboxes per domain, e.g. Azure:
// one price per domain of up to 99 inboxes) versus per mailbox.
const allPricing = () => (state.dash && state.dash.pricing) || (state.admin && state.admin.pricing) || [];
const perDomain = (type, o) => Number((o && o.per_domain) || (allPricing().find((x) => x.inbox_type === type) || {}).per_domain) || 0;
const unitPrice = (type) => (perDomain(type) ? `per domain (up to ${perDomain(type)} inboxes)` : 'per mailbox');
const qtyText = (type, n, o) => (perDomain(type, o) ? `${n} domain${Number(n) === 1 ? '' : 's'}` : `${n} mailbox${Number(n) === 1 ? '' : 'es'}`);
const qtyCell = (o) => (perDomain(o.inbox_type, o) ? `${o.quantity}<div class="muted small">domain${o.quantity === 1 ? '' : 's'} · up to ${o.quantity * perDomain(o.inbox_type, o)} inboxes</div>` : String(o.quantity));
const typeChip = (type, label) => (label ? `<span class="type-chip">${brandLogo(type, label)}<span>${esc(label)}</span></span>` : '<span class="muted">—</span>');
// A mailbox's avatar: initials on a colour picked from the address, with the
// provider's mark as a badge.
const AVATAR_TONES = [['#eef2ff', '#4338ca'], ['#ecfeff', '#0e7490'], ['#fdf2f8', '#be185d'], ['#f0fdf4', '#15803d'], ['#fff7ed', '#c2410c'], ['#f5f3ff', '#6d28d9'], ['#eff6ff', '#1d4ed8'], ['#fefce8', '#a16207']];
// A person's avatar: initials of their name (or email) on a colour picked
// from their email, so each client keeps the same colour everywhere.
function personAvatar(name, email, cls = '') {
  const words = String(name || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  const local = String(email || '').split('@')[0].split(/[._-]+/).filter(Boolean);
  const src = words.length ? words : local;
  const ini = ((src[0] || '?')[0] + (src[1] ? src[1][0] : (src[0] || '')[1] || '')).toUpperCase();
  let h = 0; for (const ch of String(email || name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const [bg, fg] = AVATAR_TONES[h % AVATAR_TONES.length];
  return `<span class="mb-avatar ${cls}" style="--av-bg:${bg};--av-fg:${fg}">${esc(ini)}</span>`;
}
// Admin lists: avatar and name; the chevron opens the details (contact, email, sold by).
function clientCell(c, extra = '') {
  const title = c.company || c.name || c.email;
  return `<details class="client-cell">
    <summary>${personAvatar(title, c.email)}<span class="cc-name">${esc(title)}</span><span class="cc-chev">${icon('chevron')}</span></summary>
    <div class="cc-body">
      ${c.company && c.name ? `<div class="cc-row">${icon('team')}<span>${esc(c.name)}</span></div>` : ''}
      <div class="cc-row">${icon('mail')}<span class="cc-email">${esc(c.email)}</span><button type="button" class="icon-btn icon-btn-sm" data-copy-ns="${esc(c.email)}" data-copy-what="Email" title="Copy email" aria-label="Copy ${esc(c.email)}">${icon('copy')}</button></div>
      <div class="cc-row">${icon('reseller')}<span>${c.seller ? `Sold by <strong>${esc(c.seller)}</strong>` : '<span class="muted">Sold by: not set</span>'}</span></div>
      ${extra}
    </div></details>`;
}
// A compact "More" menu for secondary actions.
const moreMenu = (items) => `<details class="menu"><summary class="btn btn-sm btn-ghost menu-btn" aria-label="More actions"><svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="19" cy="12" r="1.6" fill="currentColor"/></svg></summary><div class="menu-pop">${items}</div></details>`;

function mailboxAvatar(email, type, label) {
  const local = String(email || '').split('@')[0].replace(/[^a-z0-9._-]/gi, '');
  const parts = local.split(/[._-]+/).filter(Boolean);
  const ini = ((parts[0] || '?')[0] + (parts[1] ? parts[1][0] : (parts[0] || '')[1] || '')).toUpperCase();
  let h = 0; for (const ch of String(email)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const [bg, fg] = AVATAR_TONES[h % AVATAR_TONES.length];
  return `<span class="mb-avatar" style="--av-bg:${bg};--av-fg:${fg}">${esc(ini)}${type || label ? `<span class="mb-avatar-badge">${brandLogo(type, label)}</span>` : ''}</span>`;
}
const NAV_ICONS = {
  '#/dashboard': 'dashboard', '#/mailboxes': 'mail', '#/sequencers': 'send', '#/admin/mailboxes': 'mail', '#/domains': 'globe', '#/admin/domains': 'globe', '#/admin/prewarmed': 'flame', '#/admin/broadcast': 'megaphone', '#/admin/active-domains': 'shield', '#/admin/postmaster': 'gauge', '#/domain-guard': 'shield', '#/order': 'order', '#/billing': 'billing', '#/notifications': 'bell',
  '#/admin/orders': 'orders', '#/admin/clients': 'clients', '#/admin/invoices': 'invoices', '#/admin/team': 'team', '#/admin/watch': 'eye', '#/admin/settings': 'settings', '#/admin/analytics': 'chart', '#/admin/resellers': 'reseller', '#/admin/payouts': 'billing', '#/admin/locations': 'map',
  '#/admin/affiliates': 'affiliate', '#/admin/leads': 'mail', '#/affiliate': 'dashboard', '#/affiliate/clients': 'clients', '#/affiliate/earnings': 'chart', '#/affiliate/payouts': 'billing', '#/affiliate/refer': 'send',
};

// Layout borrowed from the MithMill commission portal: navy sidebar with the
// nav and account, a sticky page header, and the page content. A page's
// `.page-head` (title, subtitle, actions) is lifted into the sticky header.
function shell(tabs, active, content) {
  const isClient = !isAdminRole(state.me.role) && !isAffiliate();
  const unread = isClient && state.dash ? state.dash.notifications.filter((n) => !n.read_at).length : 0;
  const items = isClient ? [...tabs, ['#/notifications', 'Notifications']] : tabs;
  const current = active || (location.hash.startsWith('#/notifications') ? '#/notifications' : '');
  const nav = items.map(([href, label]) => `<a href="${href}" class="${href === current ? 'active' : ''}" title="${esc(label)}">${icon(NAV_ICONS[href])}<span class="label">${label}</span>${href === '#/notifications' && unread ? `<span class="sb-badge">${unread}</span>` : ''}</a>`).join('');
  const b = isClient && state.me.brand;
  const logo = (sub) => (b
    ? `<a class="sb-logo sb-logo-brand" href="#/">${b.logo ? `<span class="sb-brand-logo"><img src="${esc(b.logo)}" alt=""></span>` : ''}<div><div class="sb-name">${esc(b.name)}</div><div class="sb-sub">${sub}</div></div></a>`
    : `<a class="sb-logo" href="#/"><img src="logo-mark-white.png" alt=""><div><div class="sb-name">MithMill</div><div class="sb-sub">${sub}</div></div></a>`);

  document.body.classList.remove('nav-open');
  $app.innerHTML = `
    <aside class="sidebar" aria-label="Main navigation">
      <div class="row" style="flex-wrap:nowrap">${logo(isClient ? 'Client Portal' : isAffiliate() ? 'Affiliate Portal' : isReseller() ? 'Reseller Portal' : 'Admin Portal')}<button class="sb-close" id="nav-close" aria-label="Close menu">${icon('close')}</button></div>
      <div class="sb-sep"></div>
      <nav class="sb-nav">${nav}</nav>
      <div class="sb-user">
        <div class="avatar">${esc((state.me.name || state.me.email || '?').charAt(0).toUpperCase())}</div>
        <div class="sb-user-info"><div class="email" title="${esc(state.me.email)}">${esc(state.me.email)}</div><div class="role">${isClient ? esc(state.me.company || 'Client') : isOwner() ? 'Owner' : isAffiliate() ? 'Affiliate' : isReseller() ? 'Reseller' : 'Team member'}</div></div>
        <a class="sb-icon-btn" href="#/password" title="Change password" aria-label="Change password">${icon('key')}</a>
        <button class="sb-icon-btn" id="logout" title="Log out" aria-label="Log out">${icon('logout')}</button>
      </div>
    </aside>
    <div class="sb-backdrop" id="nav-backdrop"></div>
    <div class="mobilebar"><img src="logo-mark-white.png" alt="MithMill"><button id="nav-open" aria-label="Open menu">${icon('menu')}</button></div>
    <div class="content">
      <header class="header"><div class="header-inner" id="header-slot"></div></header>
      <main class="main">${content}</main>
    </div>`;

  const head = $app.querySelector('.main > .page-head');
  if (head) document.getElementById('header-slot').appendChild(head);
  document.getElementById('nav-open').onclick = () => document.body.classList.add('nav-open');
  document.getElementById('nav-close').onclick = () => document.body.classList.remove('nav-open');
  document.getElementById('nav-backdrop').onclick = () => document.body.classList.remove('nav-open');
  document.getElementById('logout').onclick = async () => {
    if (state.me.watching) return switchAccount('/api/auth/stop-watching');
    await api('POST', '/api/auth/logout');
    Object.assign(state, { me: null, dash: null, admin: null, order: null, agreementOk: false });
    go('#/login');
  };
}

// ---- "Watch": the owner opens someone's dashboard as them, then comes back.

async function switchAccount(url) {
  try {
    await api('POST', url);
  } catch (ex) { toast(ex.message); return; }
  Object.assign(state, { me: undefined, dash: null, admin: null, order: null, agreementOk: false });
  document.body.classList.remove('nav-open');
  if (location.hash === '#/') route(); else location.hash = '#/';
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-watch]');
  if (!b) return;
  e.preventDefault();
  switchAccount(`/api/admin/watch/${b.dataset.watch}`);
});

// The owner can watch anyone; a team member only the people picked for them (view only).
const canWatch = (id) => isOwner() || (can('watch') && (state.me.watch_ids || []).includes(Number(id)));
const watchBtn = (id) => (canWatch(id) ? `<button class="btn btn-sm btn-watch" data-watch="${id}" title="${isOwner() ? 'Open their dashboard as them (view and edit)' : 'Open their dashboard (view only)'}">${icon('eye')} Watch</button>` : '');

function updateWatchBar() {
  let bar = document.getElementById('watch-bar');
  const w = state.me && state.me.watching;
  document.body.classList.toggle('watching', Boolean(w));
  if (!w) { if (bar) bar.remove(); return; }
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'watch-bar';
    bar.setAttribute('role', 'status');
    document.body.appendChild(bar);
  }
  const role = { client: 'client', reseller: 'reseller', staff: 'team member', affiliate: 'affiliate' }[state.me.role] || state.me.role;
  bar.innerHTML = `${icon('eye')}<span>Watching <strong>${esc((state.me.role === 'staff' ? state.me.name : state.me.company || state.me.name) || state.me.email)}</strong> (${role}). ${w.viewOnly ? '<strong>View only</strong>: you can look around, but nothing can be changed.' : 'Changes are saved as them.'}</span>
    <button class="btn btn-sm" id="watch-stop">Back to my account</button>`;
  document.getElementById('watch-stop').onclick = () => switchAccount('/api/auth/stop-watching');
}

function welcome(name, stats, eyebrow = 'Welcome back') {
  return `<div class="welcome">
    <div><div class="eyebrow">${esc(eyebrow)}</div><div class="name">${esc(name)}</div></div>
    <div class="wstats">${stats.map(([v, l]) => `<div class="wstat"><div class="wv">${v}</div><div class="wl">${esc(l)}</div></div>`).join('')}</div>
  </div>`;
}

// ------------------------------------------------------------------ auth pages

// ---- A reseller's clients see the reseller's brand (white-label): login and
// invite pages (?b=<reseller id>, remembered on this browser), sidebar, title;
// no Mithmill chat, and no New order page (they order through the reseller).
let loginBrand = null;
const savedBrandId = () => { try { return localStorage.getItem('portalBrand'); } catch { return null; } };
let hostBrandChecked = false;
async function loadLoginBrand() {
  // A reseller's own domain shows their brand, whatever ?b says.
  if (!hostBrandChecked) {
    hostBrandChecked = true;
    try { const { brand } = await api('GET', '/api/brand-host'); if (brand) { loginBrand = brand; return; } } catch { /* main domain */ }
  } else if (loginBrand && loginBrand.host) return;
  const id = new URLSearchParams(location.search).get('b') || savedBrandId();
  if (!id || (loginBrand && String(loginBrand.id) === String(id))) return;
  try {
    const { brand } = await api('GET', `/api/brand/${encodeURIComponent(id)}`);
    loginBrand = brand;
    try { if (brand) localStorage.setItem('portalBrand', String(brand.id)); else localStorage.removeItem('portalBrand'); } catch { /* private mode */ }
  } catch { loginBrand = null; }
}
function hideChat() {
  const hide = () => { try { window.Tawk_API.hideWidget(); } catch { /* not loaded */ } };
  if (window.Tawk_API && typeof window.Tawk_API.hideWidget === 'function') hide();
  else if (window.Tawk_API) window.Tawk_API.onLoad = hide;
}
function applyClientBrand() {
  const me = state.me;
  if (!me || !me.resellerClient) return;
  const i = CLIENT_TABS.findIndex(([h]) => h === '#/order');
  if (i !== -1) CLIENT_TABS.splice(i, 1);
  hideChat();
  if (me.brand) {
    loginBrand = { id: me.brand.id, name: me.brand.name, logo: me.brand.logo };
    try { localStorage.setItem('portalBrand', String(me.brand.id)); } catch { /* private mode */ }
    document.title = `${me.brand.name} Client Portal`;
  }
}

function authCard(inner) {
  if (loginBrand) hideChat();
  const logo = loginBrand
    ? `${loginBrand.logo ? `<img src="${esc(loginBrand.logo)}" alt="${esc(loginBrand.name)}" style="max-height:64px">` : `<div class="auth-brand-name">${esc(loginBrand.name)}</div>`}`
    : '<img src="logo-full.png" alt="MithMill — From Cold to Gold: Email Strategies That Shine">';
  if (loginBrand) document.title = `${loginBrand.name} Client Portal`;
  $app.innerHTML = `<div class="auth"><div class="card"><div class="auth-logo">${logo}</div>${inner}</div></div>`;
}

async function renderLogin() {
  if (location.hash !== '#/login') history.replaceState(null, '', `${location.search}#/login`);
  await loadLoginBrand();
  authCard(`
    <h1>Client portal</h1>
    <p class="muted">Log in to see your mailboxes, billing and orders.</p>
    <form id="f">
      <div class="field"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required></div>
      <div class="field"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
        <div class="hint" style="text-align:right"><a href="#/forgot">Forgot password?</a></div></div>
      <button class="btn btn-primary" style="width:100%" type="submit">Log in</button>
      <div class="error"></div>
    </form>
    <p class="muted small" style="margin:16px 0 0">Access is by invitation only. Need an account? Contact your ${esc(loginBrand ? loginBrand.name : 'Mithmill')} account manager.</p>`);
  onSubmit(document.getElementById('f'), async (d) => {
    const r = await api('POST', '/api/auth/login', d);
    state.me = await api('GET', '/api/me');
    go(isAdminRole(r.role) ? '#/admin' : '#/dashboard');
  });
}

function renderVpnBlocked() {
  if (document.getElementById('vpn-retry')) return;
  authCard(`
    <div class="vpn-icon" aria-hidden="true">${icon('shield')}</div>
    <h1>Turn off your VPN to connect</h1>
    <p class="muted">We detected a VPN or proxy on your connection. For security, this account can only be used without one.</p>
    <ol class="vpn-steps">
      <li>Turn off your VPN or proxy (also check browser VPN extensions).</li>
      <li>Click <strong>Try again</strong>.</li>
    </ol>
    <button class="btn btn-primary" style="width:100%" id="vpn-retry">Try again</button>
    <p class="muted small" style="margin:16px 0 0">Still seeing this with the VPN off? Contact your ${esc(loginBrand ? loginBrand.name : 'Mithmill')} account manager.</p>`);
  document.getElementById('vpn-retry').onclick = () => { state.me = undefined; route(); };
}

function renderAccessPaused(message) {
  authCard(`
    <div class="vpn-icon" aria-hidden="true">${icon('pause')}</div>
    <h1>Portal access paused</h1>
    <p class="muted">${esc(message || 'Your portal access is paused. Please contact MithMill.')}</p>
    <button class="btn btn-primary" style="width:100%" id="paused-retry">Try again</button>
    <p class="muted small" style="margin:16px 0 0"><a href="#/login" id="paused-logout">Log out</a></p>`);
  document.getElementById('paused-retry').onclick = () => { state.me = undefined; route(); };
  document.getElementById('paused-logout').onclick = async (e) => {
    e.preventDefault();
    await api('POST', '/api/auth/logout');
    state.me = null;
    renderLogin();
  };
}

function renderForgot() {
  authCard(`
    <h1>Forgot your password?</h1>
    <p class="muted">Enter the email you log in with and we'll send you a link to set a new password.</p>
    <form id="f">
      <div class="field"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="email" required></div>
      <button class="btn btn-primary" style="width:100%" type="submit">Send reset link</button>
      <div class="error"></div>
    </form>
    <p class="muted small" style="margin:16px 0 0"><a href="#/login">← Back to login</a></p>`);
  onSubmit(document.getElementById('f'), async (d) => {
    await api('POST', '/api/auth/forgot', d);
    authCard(`
      <h1>Check your email</h1>
      <p class="muted">If <strong>${esc(d.email)}</strong> has an account, we've sent it a link to set a new password. The link works for 1 hour.</p>
      <p class="muted small">Nothing arrived after a few minutes? Check your spam folder, or contact your ${esc(loginBrand ? loginBrand.name : 'Mithmill')} account manager.</p>
      <a class="btn" href="#/login">Back to login</a>`);
  });
}

async function renderInvite(token) {
  authCard('<p class="muted" style="margin-top:16px">Checking your invite…</p>');
  let inv;
  try {
    inv = await api('GET', `/api/invites/${encodeURIComponent(token)}`);
    if (inv.brand) loginBrand = inv.brand; else await loadLoginBrand();
  } catch (ex) {
    authCard(`<h1>Invite not valid</h1><p class="muted">${esc(ex.message)}</p><a class="btn" href="#/login">Go to login</a>`);
    return;
  }
  authCard(`
    <h1>${inv.reset ? 'Set a new password' : `Welcome to ${esc(inv.brand ? inv.brand.name : 'Mithmill')}`}</h1>
    <p class="muted">${inv.reset ? 'Choose a new password for' : 'Create your password to activate your account for'} <strong>${esc(inv.email)}</strong>.</p>
    <form id="f">
      ${inv.reset ? '' : `<div class="field"><label for="name">Your name</label><input id="name" name="name" value="${esc(inv.name)}" autocomplete="name"></div>`}
      <div class="field"><label for="password">Password</label><input id="password" name="password" type="password" minlength="8" autocomplete="new-password" required><div class="hint">At least 8 characters.</div></div>
      <button class="btn btn-primary" style="width:100%" type="submit">${inv.reset ? 'Save password' : 'Activate account'}</button>
      <div class="error"></div>
    </form>`);
  onSubmit(document.getElementById('f'), async (d) => {
    await api('POST', `/api/invites/${encodeURIComponent(token)}/accept`, d);
    state.me = await api('GET', '/api/me');
    go(isAdminRole(state.me.role) ? '#/admin' : '#/dashboard');
  });
}

function renderPassword() {
  const tabs = isAffiliate() ? AFF_TABS : isAdminRole(state.me.role) ? ADMIN_TABS : CLIENT_TABS;
  shell(tabs, '', `
    <div class="page-head"><div><h1>Change password</h1><p class="muted">${esc(state.me.email)}</p></div></div>
    <form class="card card-pad" id="pw" style="max-width:440px">
      <div class="field"><label for="current">Current password</label><input id="current" name="current" type="password" autocomplete="current-password" required></div>
      <div class="field"><label for="password">New password</label><input id="password" name="password" type="password" minlength="8" autocomplete="new-password" required><div class="hint">At least 8 characters.</div></div>
      <button class="btn btn-primary" type="submit">Save password</button>
      <div class="error"></div>
    </form>`);
  onSubmit(document.getElementById('pw'), async (d) => {
    await api('POST', '/api/auth/password', d);
    toast('Password changed');
    go(isAffiliate() ? '#/affiliate' : isAdminRole(state.me.role) ? '#/admin' : '#/dashboard');
  });
}

// ------------------------------------------------------------------ client

const CLIENT_TABS = [['#/dashboard', 'Dashboard'], ['#/mailboxes', 'Mailboxes'], ['#/sequencers', 'Sequencers'], ['#/domains', 'Domains'], ['#/domain-guard', 'Domain Guard'], ['#/order', 'New order'], ['#/billing', 'Billing']];

async function renderClient(page, arg, sub) {
  state.dash = await api('GET', '/api/dashboard');
  if (page === 'invoice' && arg) {
    renderInvoiceView(await api('GET', `/api/invoices/${encodeURIComponent(arg)}`), false);
    // "⬇ PDF": open the print dialog, where the client saves it as a PDF.
    if (sub === 'pdf') { history.replaceState(null, '', `#/invoice/${arg}`); setTimeout(() => window.print(), 300); }
    return;
  }
  if (page === 'order') return state.me.resellerClient ? go('#/dashboard') : renderOrder();
  if (page === 'billing') return renderBilling();
  if (page === 'notifications') return renderNotifications();
  if (page === 'mailboxes' || page === 'sequencers') {
    const [{ mailboxes: rows, tags, app_pw: appPw }, seq] = await Promise.all([api('GET', '/api/mailboxes'), api('GET', '/api/sequencers')]);
    state.appPw = Boolean(appPw);
    return renderMyMailboxes(rows, seq, page, tags);
  }
  if (page === 'domains') {
    const [{ domains }, hosts] = await Promise.all([api('GET', '/api/domains'), api('GET', '/api/domain-hosts')]);
    return renderMyDomains(domains, hosts);
  }
  if (page === 'domain-guard') return renderDomainGuard(await api('GET', '/api/domain-guard'));
  return renderDashboard();
}

// A batch with several mailbox types is one batch: its parts (parent_order_id)
// show as sections of it, with one total.
function groupBatches(orders) {
  const byId = new Map(orders.map((o) => [o.id, o]));
  const groups = [];
  const seen = new Set();
  for (const o of orders) {
    if (o.parent_order_id && byId.has(o.parent_order_id)) continue;
    const parts = orders.filter((p) => p.parent_order_id === o.id);
    groups.push({ main: o, all: [o, ...parts] });
    seen.add(o.id); parts.forEach((p) => seen.add(p.id));
  }
  orders.filter((o) => !seen.has(o.id)).forEach((o) => groups.push({ main: o, all: [o] }));
  return groups;
}

function batchesTable(orders) {
  if (!orders.length) return `<div class="empty">${state.me && state.me.resellerClient ? 'No mailboxes yet.' : 'No orders yet. Place your first order to get mailboxes set up.'}</div>`;
  return `<div class="table-wrap"><table>
    <thead><tr><th>Batch</th><th>Type</th><th class="num">Mailboxes</th><th>Status</th><th class="num">Amount</th><th>Next renewal</th><th>Ordered</th><th></th></tr></thead>
    <tbody>${groupBatches(orders).map(({ main: o, all }) => {
      const live = all.filter((p) => p.status !== 'cancelled');
      const multi = all.length > 1;
      const mailboxes = all.filter((p) => p.inbox_type !== 'other').reduce((n, p) => n + p.quantity, 0);
      return `<tr>
      <td>${o.batch_name ? `<strong>${esc(o.batch_name)}</strong><div class="muted small">#${o.id}</div>` : `#${o.id}`}</td>
      <td>${multi ? all.map((p) => `<div class="batch-part"><strong>${p.inbox_type === 'other' ? `${brandLogo('other', '')} ${esc(p.batch_name || 'Other service')}` : typeChip(p.inbox_type, p.inbox_label)}</strong> <span class="muted small">× ${p.quantity}${p.status === 'cancelled' ? ' · cancelled' : ''} · ${money(cycleAmount(p))}</span></div>`).join('')
        : typeChip(o.inbox_type, o.inbox_label)}<div class="muted small">${esc(lines(o.domains).slice(0, 2).join(', '))}${lines(o.domains).length > 2 ? '…' : ''}</div></td>
      <td class="num">${multi ? mailboxes : qtyCell(o)}</td>
      <td>${badge(o.status)}</td>
      <td class="num">${o.status === 'cancelled' ? '<span class="muted">—</span>' : money(live.reduce((t, p) => t + cycleAmount(p), 0))}</td>
      <td>${o.status === 'active' ? fmtDate(o.next_billing_date) : '—'}</td>
      <td>${fmtDate(o.created_at)}</td>
      <td>${o.status !== 'cancelled' ? `<button class="btn btn-sm btn-danger" data-cancel="${o.id}">Cancel</button>` : ''}</td>
    </tr>`;
    }).join('')}</tbody></table></div>`;
}

// Billing cycles: prices are per mailbox per month; a cycle is 1 (monthly),
// 12 (yearly) or any custom number of months.
const cycleOf = (o) => Math.max(1, Number(o.billing_months) || 1);
const cycleName = (n) => (n === 1 ? 'Monthly' : n === 12 ? 'Yearly' : `Every ${n} months`);
const perCycle = (n) => (n === 1 ? 'month' : n === 12 ? 'year' : `${n} months`);
const cycleAmount = (o) => o.quantity * o.price_per_mailbox * cycleOf(o);

function cycleFields(months = 1) {
  const kind = months === 1 ? 'monthly' : months === 12 ? 'yearly' : 'custom';
  return `<div class="field"><label>Billing cycle</label>
    <div class="row" style="flex-wrap:nowrap">
      <select name="billing_cycle" data-cycle>
        <option value="monthly" ${kind === 'monthly' ? 'selected' : ''}>Monthly</option>
        <option value="yearly" ${kind === 'yearly' ? 'selected' : ''}>Yearly</option>
        <option value="custom" ${kind === 'custom' ? 'selected' : ''}>Custom</option>
      </select>
      <span class="row" style="flex-wrap:nowrap;gap:6px" data-custom ${kind === 'custom' ? '' : 'hidden'}>every <input name="custom_months" type="number" min="1" max="36" value="${kind === 'custom' ? months : 3}" style="width:80px"> months</span>
    </div>
    <div class="hint">Renews on the same day every cycle. Invoices cover the whole cycle at the monthly price.</div></div>`;
}
function wireCycleFields(root) {
  root.querySelectorAll('[data-cycle]').forEach((sel) => {
    const custom = sel.parentElement.querySelector('[data-custom]');
    sel.addEventListener('change', () => { custom.hidden = sel.value !== 'custom'; });
  });
}
const cycleFromForm = (d) => (d.billing_cycle === 'yearly' ? 12 : d.billing_cycle === 'custom' ? Number(d.custom_months) || 1 : 1);

// Client-side twin of billing.nextBillingDate: same day of month, clamped.
function addMonths(d, day, months) {
  const [y, m] = d.split('-').map(Number);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12); const nm = (total % 12) + 1;
  const dim = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, '0')}-${String(Math.min(day, dim)).padStart(2, '0')}`;
}

const batchTitle = (o) => (o.batch_name ? `${o.batch_name} (#${o.id})` : `Batch #${o.id}`);

// Clients cancel by emailing us from their registered address. This builds
// the pre-written request for one batch.
// Domains in a batch with how many mailboxes each has, counted from the
// usernames ("Name - user@domain"). Domains without a matching username
// still appear, just without a count.
function domainBreakdown(o) {
  const counts = new Map();
  lines(o.domains).forEach((d) => counts.set(d.toLowerCase(), 0));
  lines(o.usernames).forEach((u) => {
    const m = u.match(/@([a-z0-9.-]+\.[a-z]{2,})/i);
    if (m) { const d = m[1].toLowerCase(); counts.set(d, (counts.get(d) || 0) + 1); }
  });
  return [...counts.entries()];
}

function cancelEmail(o) {
  const { user, appUrl } = state.dash;
  const subject = `Cancellation request: ${batchTitle(o)}`;
  const domains = domainBreakdown(o);
  const domainLines = domains.length
    ? domains.map(([d, n]) => `- ${d}: ${o.inbox_label}${n ? `, ${n} mailbox${n === 1 ? '' : 'es'}` : ''}`)
    : ['- No domains on file for this batch'];
  const body = [
    `Hi ${state.dash.brandName || 'Mithmill'} team,`,
    '',
    'I would like to cancel all the inboxes from this order.',
    '',
    `Order name: ${batchTitle(o)} - ${o.inbox_label} (${o.quantity} mailboxes)`,
    ...(o.csv_rows ? [`CSV sheet link: ${appUrl}/api/admin/orders/${o.id}/onboarding.csv`] : []),
    `Order creation date: ${fmtDate(o.created_at)}`,
    `Payment amount: ${money(cycleAmount(o))}`,
    '',
    `Domains (${domains.length}):`,
    ...domainLines,
    '',
    'Thank you,',
    user.name || '',
    user.company || '',
    user.email,
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
  return { subject, body };
}

function openCancelDialog(order) {
  const { user, supportEmail } = state.dash;
  const { subject, body } = cancelEmail(order);
  const mailto = `mailto:${encodeURIComponent(supportEmail)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  const dlg = document.createElement('dialog');
  dlg.className = 'modal';
  dlg.innerHTML = `
    <div class="modal-head"><h2>Cancel batch #${order.id}</h2><button class="btn btn-sm btn-ghost" data-close aria-label="Close">${icon('close')}</button></div>
    <div class="note"><span class="note-icon">${icon('alert')}</span><div><strong>Please copy this email and send it from your registered email, ${esc(user.email)}, to <a href="mailto:${esc(supportEmail)}">${esc(supportEmail)}</a>.</strong> Requests from other addresses can't be accepted. Your mailboxes stay active until we confirm the cancellation.</div></div>
    <div class="field" style="margin:16px 0 8px"><label>Subject</label><input readonly value="${esc(subject)}" id="cx-subject"></div>
    <div class="field"><label>Email</label><textarea readonly id="cx-body" rows="14" style="font-family:inherit">${esc(body)}</textarea></div>
    <div class="row" style="justify-content:flex-end">
      <button class="btn" data-close>Close</button>
      <a class="btn" href="${mailto}">Open in email app</a>
      <button class="btn btn-primary" id="cx-copy">Copy email</button>
    </div>`;
  document.body.appendChild(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  dlg.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => dlg.close(); });
  dlg.querySelector('#cx-copy').onclick = async () => {
    const text = `To: ${supportEmail}\nSubject: ${subject}\n\n${body}`;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = dlg.querySelector('#cx-body'); ta.select(); document.execCommand('copy');
    }
    toast('Email copied. Paste it into a new email to ' + supportEmail);
  };
  dlg.showModal();
}

function renderDashboard() {
  const { stats, orders, user } = state.dash;
  shell(CLIENT_TABS, '#/dashboard', `
    <div class="page-head">
      <div><h1>Dashboard</h1><p class="muted">${esc(user.company || user.email)}${stats.nextRenewal ? ` · Next renewal ${fmtDate(stats.nextRenewal)}` : ''}</p></div>
      ${state.me.resellerClient ? '' : '<a class="btn btn-primary" href="#/order">+ New order</a>'}
    </div>
    <div class="stack">
      ${guardBanner(state.dash.guardAlerts)}
      ${(state.dash.gwSetups || []).length ? `<div class="card"><div class="card-head"><div><h2>Google Workspace setup</h2><div class="muted small">Created automatically: workspace, users, domain verification, DNS, 2-Step Verification and DKIM. Passwords and 2FA codes are on the Mailboxes page.</div></div></div>${gwSetupsHtml(state.dash.gwSetups.slice(0, 20))}</div>` : ''}
      ${welcome((user.name || user.company || 'there').split(' ')[0], [
        [stats.activeMailboxes, 'Active mailboxes'],
        [stats.pendingMailboxes, 'Being set up'],
        [money(stats.monthlyBilling), 'Monthly billing'],
        [money(stats.outstanding), `Outstanding · ${stats.unpaidInvoices} unpaid`],
      ])}
      <div class="card">
        <div class="card-head"><h2>Your batches</h2></div>
        ${batchesTable(orders)}
      </div>
      ${cancelNote()}
    </div>`);
  document.querySelectorAll('[data-cancel]').forEach((b) => {
    b.onclick = () => openCancelDialog(orders.find((o) => String(o.id) === b.dataset.cancel));
  });
}

// Domain Guard: the client's domains with Gmail's spam rate (from Postmaster
// Tools). At 0.3% they're told to stop sending and warm the domain up.
const GUARD = {
  bad: ['Stop sending', 'pm-bad', 'Spam rate 0.3% or more: Gmail is sending this domain\'s mail to spam or rejecting it. Stop campaigns and keep its mailboxes on warm-up only.'],
  warn: ['Watch', 'pm-warn', 'Spam rate 0.1–0.3%: above Google\'s target. Lower volume, clean your lists and check your copy.'],
  good: ['Healthy', 'pm-ok', 'Spam rate under 0.1%, Google\'s target.'],
  none: ['No Gmail data', '', 'Gmail only reports domains that send a meaningful volume to Gmail users each day.'],
  off: ['Not monitored yet', '', 'This domain isn\'t in Gmail Postmaster Tools yet. We\'re adding it.'],
};
const guardKey = (d) => (d.monitored || d.level !== 'none' ? d.level : 'off');
// Domain health of a row joined with Postmaster (pm_level, pm_state, pm_spam,
// pm_spam7, pm_day): the same labels as Domain Guard, in every domain list.
const pmKey = (r) => (r.pm_level && r.pm_level !== 'none' ? r.pm_level : r.pm_state === 'verified' ? 'none' : 'off');
function healthCell(r) {
  const k = pmKey(r);
  const [label, cls, tip] = GUARD[k];
  if (k === 'off' && isAdminRole(state.me.role)) return '<span class="muted small" title="Not verified in Gmail Postmaster yet (see Gmail Postmaster)">Not in Postmaster</span>';
  if (k === 'off' || k === 'none') return `<span class="muted small" title="${esc(tip)}">${label}</span>`;
  const vals = [r.pm_spam, r.pm_spam7].filter((v) => v != null);
  const rate = vals.length ? Math.max(...vals) : null; // the worse of latest day and 7-day average decides the level
  const detail = [r.pm_spam != null ? `Latest${r.pm_day ? ` (${fmtDate(r.pm_day)})` : ''}: ${pctOf(r.pm_spam)}` : '', r.pm_spam7 != null ? `7-day average: ${pctOf(r.pm_spam7)}` : ''].filter(Boolean).join(' · ');
  return `<span class="pm-pill ${cls}" title="${esc(`${tip}${detail ? `\n${detail}` : ''}`)}">${label}</span><div class="pw-sub"><span class="pm-rate pm-${spamLevel(rate)}" style="font-size:11.5px">${pctOf(rate)}</span> spam</div>`;
}
const HEALTH_FILTER = [['bad', 'Stop sending (0.3%+)'], ['warn', 'Watch (0.1–0.3%)'], ['good', 'Healthy'], ['none', 'No Gmail data'], ['off', 'Not monitored']];
function guardBanner(domains) {
  if (!domains || !domains.length) return '';
  const one = domains.length === 1;
  return `<div class="note guard-alert"><span class="note-icon">${icon('alert')}</span><div><strong>High spam rate on ${one ? esc(domains[0]) : `${domains.length} domains`}.</strong>
    Stop sending campaigns from ${one ? 'it' : 'them'} and keep the mailboxes on warm-up only until the spam rate is back under 0.1%. <a href="#/domain-guard">Open Domain Guard</a></div></div>`;
}
function renderDomainGuard(d) {
  const rank = { bad: 0, warn: 1, good: 2, none: 3, off: 4 };
  const rows = d.domains.map((r) => ({ ...r, key: guardKey(r) }))
    .sort((a, b) => rank[a.key] - rank[b.key] || (b.spam7 ?? b.spam ?? -1) - (a.spam7 ?? a.spam ?? -1) || a.domain.localeCompare(b.domain));
  const n = (k) => rows.filter((r) => r.key === k).length;
  const bad = rows.filter((r) => r.key === 'bad');
  shell(CLIENT_TABS, '#/domain-guard', `
    <div class="page-head"><div><h1>Domain Guard</h1><p class="muted">The health of each of your sending domains in Gmail: the share of recipients marking your mail as spam, and SPF/DKIM/DMARC results. Checked twice a day${d.last_sync ? `, last ${esc(fmtWhen(d.last_sync))}` : ''}.</p></div></div>
    <div class="stack">
      ${bad.length ? `<div class="note guard-alert"><span class="note-icon">${icon('alert')}</span><div>
        <strong>Stop sending from ${bad.length === 1 ? esc(bad[0].domain) : `these ${bad.length} domains`} and put ${bad.length === 1 ? 'it' : 'them'} on warm-up.</strong>
        Gmail reports a spam rate of 0.3% or more, the level where it starts sending mail to spam or rejecting it.
        <ol class="guard-steps"><li>Pause every cold campaign using ${bad.length === 1 ? 'its' : 'their'} mailboxes.</li><li>Keep the mailboxes on warm-up only for 2 to 3 weeks.</li><li>Resume slowly, at lower volume, once the spam rate is back under 0.1%.</li></ol></div></div>` : ''}
      ${!d.monitoring ? `<div class="note note-info"><span class="note-icon">${icon('info')}</span><div>Domain monitoring is being set up. Domain health shows here once it's on.</div></div>` : ''}
      <div class="pay-tiles">
        <div class="pay-tile strong"><div class="kpi-label">Stop sending</div><div class="kpi-value">${n('bad')}</div><div class="kpi-sub">Spam rate 0.3% or more</div></div>
        <div class="pay-tile"><div class="kpi-label">Watch</div><div class="kpi-value">${n('warn')}</div><div class="kpi-sub">Spam rate 0.1–0.3%</div></div>
        <div class="pay-tile"><div class="kpi-label">Healthy</div><div class="kpi-value">${n('good')}</div><div class="kpi-sub">Spam rate under 0.1%</div></div>
        <div class="pay-tile"><div class="kpi-label">No Gmail data</div><div class="kpi-value">${n('none') + n('off')}</div><div class="kpi-sub">Low volume or not monitored yet</div></div>
      </div>
      <div class="card">
        ${filterBar('guard', [{ name: 'health', label: 'Health: any', options: [['bad', 'Stop sending'], ['warn', 'Watch'], ['good', 'Healthy'], ['none', 'No Gmail data'], ['off', 'Not monitored yet']] }])}
        ${rows.length ? `<div class="table-wrap"><table class="pm-table">
          <thead><tr><th>Domain</th><th>Health</th><th class="num">Spam rate</th><th>Last 30 days</th><th class="num">7-day avg</th><th class="num">SPF / DKIM / DMARC</th></tr></thead>
          <tbody>${rows.map((r) => {
            const [label, cls, tip] = GUARD[r.key];
            return `<tr data-search="${searchText(r.domain)}" data-health="${r.key}">
              <td><strong>${esc(r.domain)}</strong><div class="muted small">${r.mailbox_count} mailbox${r.mailbox_count === 1 ? '' : 'es'}${r.inbox_label ? ` · ${esc(r.inbox_label)}` : ''}</div></td>
              <td><span class="pm-pill ${cls}" title="${esc(tip)}">${label}</span>${r.key === 'bad' ? '<div class="small access-off" style="margin-top:4px">Put on warm-up</div>' : ''}${r.alerted_at ? `<div class="muted small">Alert sent ${esc(fmtDate(r.alerted_at))}</div>` : ''}</td>
              <td class="num"><span class="pm-rate pm-${spamLevel(r.spam)}">${pctOf(r.spam)}</span>${r.last_day ? `<div class="muted small">${esc(fmtDate(r.last_day))}</div>` : ''}</td>
              <td>${spark(r.series) || '<span class="muted small">—</span>'}</td>
              <td class="num"><span class="pm-rate pm-${spamLevel(r.spam7)}">${pctOf(r.spam7)}</span></td>
              <td class="num small">${[r.spf7, r.dkim7, r.dmarc7].map((v) => (v == null ? '—' : `<span class="${v < 0.98 ? 'access-off' : ''}">${pctOf(v, 0)}</span>`)).join(' / ')}</td></tr>`;
          }).join('')}</tbody></table></div>` : '<div class="empty">No domains yet. They appear here once your mailboxes are set up.</div>'}
      </div>
      <details class="card"><summary class="card-head"><h2>How to read this</h2></summary><div class="card-pad muted small pm-help">
        <p><strong>Spam rate</strong> is the share of Gmail recipients who marked your mail as spam. Keep it under <strong>0.1%</strong>. At <strong>0.3%</strong> Gmail starts putting the domain's mail in spam or rejecting it. When a domain gets there, we notify you by email and here.</p>
        <p><strong>Warm-up</strong> means the mailboxes only send and receive warm-up emails (no campaigns), which rebuilds the domain's standing. Give it 2 to 3 weeks, then resume slowly.</p>
        <p><strong>No Gmail data?</strong> Gmail only reports days when a domain sends a meaningful volume to Gmail users (roughly a few hundred emails or more). Data shows up with about a day's delay.</p>
        <p><strong>SPF / DKIM / DMARC</strong> show the share of your mail that passed each check. Under 98% usually means a DNS record needs fixing: contact support.</p>
      </div></details>
    </div>`);
  wireFilterBar('guard');
}

function paymentNote() {
  return `<div class="note"><span class="note-icon">${icon('info')}</span><div><strong>Payment notice:</strong> ${esc(state.dash.paymentNote)}</div></div>`;
}

function renderBilling() {
  const { stats, invoices, orders, today } = state.dash;
  const active = orders.filter((o) => o.status === 'active').sort((a, b) => String(a.next_billing_date).localeCompare(b.next_billing_date));
  shell(CLIENT_TABS, '#/billing', `
    <div class="page-head"><div><h1>Billing</h1><p class="muted">Your monthly charges, renewals and invoices.</p></div></div>
    <div class="stack">
      ${paymentNote()}
      ${cancelNote()}
      <div class="stats">
        <div class="card stat"><div class="label">Monthly billing</div><div class="value">${money(stats.monthlyBilling)}</div></div>
        <div class="card stat"><div class="label">Outstanding</div><div class="value">${money(stats.outstanding)}</div></div>
        <div class="card stat"><div class="label">Unpaid invoices</div><div class="value">${stats.unpaidInvoices}</div></div>
        <div class="card stat"><div class="label">Next renewal</div><div class="value" style="font-size:22px">${fmtDate(stats.nextRenewal)}</div></div>
      </div>
      <div class="card">
        <div class="card-head"><h2>Upcoming renewals</h2><span class="muted small">Reminders are sent 7, 3 and 1 day before each renewal.</span></div>
        ${active.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Batch</th><th>Type</th><th class="num">Mailboxes</th><th>Renews on</th><th class="num">Amount</th></tr></thead>
          <tbody>${active.map((o) => `<tr><td>${esc(batchTitle(o))}</td><td>${typeChip(o.inbox_type, o.inbox_label)}</td><td class="num">${qtyCell(o)}</td><td>${fmtDate(o.next_billing_date)}</td><td class="num">${money(cycleAmount(o))}</td></tr>`).join('')}</tbody>
        </table></div>` : '<div class="empty">No active batches yet.</div>'}
      </div>
      <div class="card">
        <div class="card-head"><h2>Invoices</h2></div>
        ${invoices.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Invoice</th><th>Description</th><th>Date</th><th>Status</th><th class="num">Amount</th><th></th></tr></thead>
          <tbody>${invoices.map((i) => {
            const s = i.status === 'unpaid' && i.due_date < today ? 'overdue' : i.status;
            return `<tr><td><a href="#/invoice/${i.id}">#${i.id}</a></td><td>${esc(i.description)}</td><td>${fmtDate(i.issue_date || i.created_at)}${i.status === 'unpaid' ? `<div class="muted small">Due ${fmtDate(i.due_date)}</div>` : ''}</td><td>${badge(s)}${i.paid_at ? `<div class="muted small">${fmtDate(i.paid_at)}</div>` : ''}</td><td class="num">${money(i.amount)}</td><td><div class="row" style="flex-wrap:nowrap"><a class="btn btn-sm" href="#/invoice/${i.id}">View</a><a class="btn btn-sm" href="#/invoice/${i.id}/pdf" title="Download as PDF">${icon('download')} PDF</a></div></td></tr>`;
          }).join('')}</tbody>
        </table></div>` : '<div class="empty">No invoices yet.</div>'}
      </div>
    </div>`);
}

async function renderNotifications() {
  const list = state.dash.notifications;
  shell(CLIENT_TABS, '', `
    <div class="page-head"><div><h1>Notifications</h1><p class="muted">Order updates, invoices and renewal reminders.</p></div></div>
    <div class="card">${list.length ? list.map((n) => `
      <div class="notif ${n.read_at ? '' : 'unread'}">
        <div class="row" style="justify-content:space-between"><h3>${esc(n.title)}</h3><span class="when">${fmtWhen(n.created_at)}</span></div>
        <div>${esc(n.body)}</div>
      </div>`).join('') : '<div class="empty">No notifications yet.</div>'}</div>`);
  if (list.some((n) => !n.read_at)) {
    await api('POST', '/api/notifications/read', {});
    list.forEach((n) => { n.read_at = n.read_at || new Date().toISOString(); });
    const dot = document.querySelector('.bell .dot');
    if (dot) dot.remove();
  }
}

// ---- order wizard: 1 type → 2 details → 3 review

function renderOrder() {
  if (!state.order) state.order = { step: 1, data: { quantity: '' } };
  const { step, data } = state.order;
  const pricing = state.dash.pricing;
  const price = pricing.find((p) => p.inbox_type === data.inbox_type);
  const stepper = ['Inbox type', 'Details', 'Review'].map((l, i) => `<div class="step ${i + 1 <= step ? 'on' : ''}"><span class="n">${i + 1}</span>${l}</div>`).join('');

  let body = '';
  if (step === 1) {
    body = `
      <div class="card card-pad">
        <h2 style="margin-bottom:14px">Which inbox type do you need?</h2>
        <div class="types">${pricing.map((p) => `
          <button type="button" class="type ${data.inbox_type === p.inbox_type ? 'sel' : ''}" data-type="${esc(p.inbox_type)}">
            <div class="t-logo">${brandLogo(p.inbox_type, p.label)}</div>
            <div class="t-name">${esc(p.label)}</div>
            <div class="t-price">${money(p.price_per_mailbox)} ${unitPrice(p.inbox_type)} / month</div>
            <div class="t-desc">${esc(p.description || TYPE_INFO[p.inbox_type] || '')}</div>
          </button>`).join('')}</div>
        <div class="row" style="justify-content:flex-end;margin-top:20px"><button class="btn btn-primary" id="next1" ${data.inbox_type ? '' : 'disabled'}>Continue</button></div>
      </div>`;
  } else if (step === 2 && gwAutoOrder(price)) {
    body = gwOrderFormHtml(data, price);
  } else if (step === 2) {
    const v = (k) => esc(data[k] || '');
    const sel = (k, val) => (data[k] === val ? 'selected' : '');
    const support = state.dash.supportEmail || 'support@mithmill.com';
    // Pre-warmed types come on our own domains: nothing to ask about domains.
    const own = price.needs_domains !== false;
    body = `
      <form class="card card-pad" id="f2">
        <h2>${esc(price.label)} details</h2>
        <p class="muted small" style="margin:4px 0 16px">${money(price.price_per_mailbox)} ${unitPrice(price.inbox_type)} / month</p>

        ${own ? '' : `<div class="note note-info" style="margin-bottom:16px"><span class="note-icon">${icon('flame')}</span><div><strong>${esc(price.label)} come ready on our own warmed-up domains.</strong> You don't need to give us any domains or DNS access. Just tell us how many mailboxes you need and invite us to your sequencer below.</div></div>`}
        <div class="csv-box" ${own ? '' : 'hidden'}>
          <div class="csv-head">
            <div><h3>Onboarding sheet (CSV)</h3>
              <div class="muted small">One row per mailbox user: domain, full name, username, passwords, domain and sequencer access, profile picture link and domain forward.
              ${state.dash.csvRequiredMin > 0 ? `<strong>Required for orders of ${state.dash.csvRequiredMin} or more mailboxes.</strong>` : ''}</div></div>
            <a class="btn btn-sm" href="/api/onboarding-template.csv" download>${icon('download')} Download sample CSV</a>
          </div>
          <div class="row">
            <label class="btn btn-sm btn-primary file-btn">${icon('upload')} Upload filled CSV<input type="file" id="csv-file" accept=".csv,text/csv" hidden></label>
            <span class="small" id="csv-status">${data.onboarding_filename ? `<span class="ok-ico">${icon('check')}</span> ${esc(data.onboarding_filename)}: ${data.csv_users} users across ${data.csv_domains} domain${data.csv_domains === 1 ? '' : 's'} <button type="button" class="btn btn-sm btn-ghost" id="csv-remove">Remove</button>` : '<span class="muted">No file uploaded</span>'}</span>
          </div>
          <div class="error csv-err" id="csv-error" role="alert"></div>
        </div>

        <div class="grid-2">
          <div class="field"><label for="quantity">${perDomain(price.inbox_type) ? `Number of domains <span class="muted small">(up to ${perDomain(price.inbox_type)} inboxes each)</span>` : 'Number of mailboxes'}</label><input id="quantity" name="quantity" type="number" min="1" max="10000" required value="${v('quantity')}"></div>
          <div class="field"><label>Estimated monthly cost</label><input id="est" disabled value="${money((Number(data.quantity) || 0) * price.price_per_mailbox)}"></div>
        </div>

        <div id="domain-part" ${own ? '' : 'hidden'}>
        <div class="grid-2">
          <div class="field"><label for="domains">Domain names</label><textarea id="domains" name="domains" placeholder="acme-mail.com&#10;getacme.co">${v('domains')}</textarea><div class="hint">One domain per line.${data.onboarding_csv ? ' Filled in from your CSV.' : ''}</div></div>
          <div class="field"><label for="usernames">Usernames</label><textarea id="usernames" name="usernames" placeholder="John Smith - john&#10;Jane Doe - jane.doe">${v('usernames')}</textarea><div class="hint">One per line: full name and the part before the @.</div></div>
        </div>

        <h3 class="section-title">Domain access</h3>
        <div class="note note-info invite-note"><span class="note-icon">${icon('globe')}</span><div>
          <strong>Invite us to manage your domains' DNS:</strong> at your domain registrar or DNS provider (GoDaddy, Namecheap, Cloudflare…), add
          <strong>${esc(support)}</strong> as a user / delegate with DNS access.
          <label class="check invite-check"><input type="checkbox" name="domain_invited" id="domain_invited" ${data.domain_invited ? 'checked' : ''}> I've sent the invitation to ${esc(support)}</label>
        </div></div>
        <div id="domain-invited-msg" class="muted small" ${data.domain_invited ? '' : 'hidden'} style="margin:-6px 0 14px">Great, we'll accept it and set up the domains and usernames you listed above.</div>
        <div id="domain-manual" ${data.domain_invited ? 'hidden' : ''}>
        <div class="field"><label for="domain_access_method">Not invited us? How will we get access to your domains?</label>
          <select id="domain_access_method" name="domain_access_method" ${data.domain_invited || !own ? '' : 'required'}>
            <option value="">Choose…</option>
            ${Object.entries(ACCESS_LABEL).map(([k, l]) => `<option value="${k}" ${sel('domain_access_method', k)}>${esc(l)}</option>`).join('')}
          </select></div>
        <div class="grid-2">
          <div class="field"><label for="registrar">Domain registrar / DNS provider</label><input id="registrar" name="registrar" placeholder="GoDaddy, Namecheap, Cloudflare…" value="${v('registrar')}"></div>
          <div class="field"><label for="registrar_email">Registrar account email</label><input id="registrar_email" name="registrar_email" type="email" value="${v('registrar_email')}"></div>
        </div>
        <div class="field"><label for="domain_access_notes">Domain access notes</label><textarea id="domain_access_notes" name="domain_access_notes" style="min-height:64px">${v('domain_access_notes')}</textarea>
          <div class="hint">Please don't paste passwords here. If you're sharing a login, we'll contact you to collect it securely.</div></div>
        </div>
        </div>

        <h3 class="section-title">Sequencer access</h3>
        <div class="note note-info invite-note"><span class="note-icon">${icon('send')}</span><div>
          <strong>Invite us to your sequencer so we can connect the mailboxes:</strong> add <strong>${esc(support)}</strong> as a team member in your sequencer workspace.
          <label class="check invite-check"><input type="checkbox" name="sequencer_invited" id="sequencer_invited" ${data.sequencer_invited ? 'checked' : ''}> I've sent the invitation to ${esc(support)}</label>
        </div></div>
        <div class="grid-2">
          <div class="field"><label for="sequencer">Which sequencer?</label>
            <select id="sequencer" name="sequencer" required>
              <option value="">Choose…</option>
              ${SEQUENCERS.map((s) => `<option ${sel('sequencer', s)}>${s}</option>`).join('')}
            </select></div>
          <div class="field"><label for="sequencer_workspace">Workspace name</label><input id="sequencer_workspace" name="sequencer_workspace" value="${v('sequencer_workspace')}" ${data.sequencer_invited ? 'required' : ''}></div>
        </div>
        <div class="field" id="seq-other" ${data.sequencer === 'Other' ? '' : 'hidden'}><label for="sequencer_other">Sequencer name</label><input id="sequencer_other" name="sequencer_other" value="${v('sequencer_other')}" placeholder="e.g. Saleshandy" ${data.sequencer === 'Other' ? 'required' : ''}></div>
        <div class="grid-2" id="seq-manual" ${data.sequencer_invited ? 'hidden' : ''}>
          <div class="field"><label for="sequencer_email">Sequencer login email</label><input id="sequencer_email" name="sequencer_email" type="email" value="${v('sequencer_email')}"></div>
          <div class="field"><label for="sequencer_notes">Sequencer access notes</label><input id="sequencer_notes" name="sequencer_notes" placeholder="e.g. invite us as a team member" value="${v('sequencer_notes')}"></div>
        </div>

        <div class="field"><label for="notes">Anything else?</label><textarea id="notes" name="notes" style="min-height:64px">${v('notes')}</textarea></div>
        <div class="row" style="justify-content:space-between"><button type="button" class="btn" id="back2">Back</button><button class="btn btn-primary" type="submit">Review order</button></div>
        <div class="error"></div>
      </form>`;
  } else {
    const row = (k, val) => (val ? `<dt>${k}</dt><dd>${esc(val)}</dd>` : '');
    body = `
      <div class="stack">
        <div class="card review">
          <div class="card-head"><h2>Review your order</h2><button class="btn btn-sm" id="edit3">Edit</button></div>
          <div class="card-pad"><dl>
            ${row('Inbox type', price.label)}
            ${perDomain(price.inbox_type) ? row('Domains', `${data.quantity} (up to ${data.quantity * perDomain(price.inbox_type)} inboxes)`) : row('Mailboxes', String(data.quantity))}
            ${row('Onboarding CSV', data.onboarding_filename ? `${data.onboarding_filename} (${data.csv_users} users)` : '')}
            ${data.gw_auto ? row('Setup', 'Automatic: we create the Google Workspace, users, domain verification, MX, SPF and DMARC for you') : ''}
            ${row('Domains', lines(data.domains).join('\n'))}
            ${row('Usernames', lines(data.usernames).join('\n'))}
            ${price.needs_domains === false ? row('Domains', 'Our own pre-warmed domains (nothing needed from you)') : ''}
            ${price.needs_domains === false ? '' : row('Domain access', data.domain_invited ? `Invited ${state.dash.supportEmail || 'support@mithmill.com'} to manage DNS` : ACCESS_LABEL[data.domain_access_method])}
            ${row('Registrar', data.registrar)}
            ${row('Registrar email', data.registrar_email)}
            ${row('Domain access notes', data.domain_access_notes)}
            ${row('Sequencer', data.sequencer === 'Other' ? data.sequencer_other : data.sequencer)}
            ${row('Sequencer access', data.sequencer_invited ? `Invited ${state.dash.supportEmail || 'support@mithmill.com'}` : '')}
            ${row('Workspace', data.sequencer_workspace)}
            ${row('Sequencer email', data.sequencer_email)}
            ${row('Sequencer notes', data.sequencer_notes)}
            ${row('Notes', data.notes)}
          </dl></div>
          <div class="total"><span>${data.quantity} × ${money(price.price_per_mailbox)} per month</span><span class="amt">${money(data.quantity * price.price_per_mailbox)}/mo</span></div>
        </div>
        ${paymentNote()}
        <div class="row" style="justify-content:space-between"><button class="btn" id="back3">Back</button><button class="btn btn-primary" id="place">Place order</button></div>
        <div class="error" id="err3"></div>
      </div>`;
  }

  shell(CLIENT_TABS, '#/order', `
    <div class="page-head"><div><h1>New order</h1><p class="muted">Order mailboxes in three quick steps.</p></div></div>
    <div class="steps">${stepper}</div>
    ${body}`);

  if (step === 1) {
    document.querySelectorAll('.type').forEach((b) => {
      b.onclick = () => { data.inbox_type = b.dataset.type; renderOrder(); };
    });
    document.getElementById('next1').onclick = () => { state.order.step = 2; renderOrder(); };
  } else if (step === 2 && gwAutoOrder(price)) {
    gwOrderFormWire(data, price);
  } else if (step === 2) {
    const form = document.getElementById('f2');
    // Checkboxes as true/false (FormData leaves unticked ones out).
    const save = () => Object.assign(data, formData(form), {
      domain_invited: form.domain_invited.checked, sequencer_invited: form.sequencer_invited.checked,
    });
    // "I've sent the invitation" hides the access details we no longer need.
    const syncInvites = () => {
      const dom = form.domain_invited.checked;
      document.getElementById('domain-manual').hidden = dom;
      document.getElementById('domain-invited-msg').hidden = !dom;
      form.domain_access_method.required = !dom && price.needs_domains !== false;
      const seq = form.sequencer_invited.checked;
      document.getElementById('seq-manual').hidden = seq;
      form.sequencer_workspace.required = seq;
      const other = form.sequencer.value === 'Other';
      document.getElementById('seq-other').hidden = !other;
      form.sequencer_other.required = other;
    };
    ['domain_invited', 'sequencer_invited', 'sequencer'].forEach((n) => form[n].addEventListener('change', syncInvites));
    form.querySelector('#quantity').oninput = (e) => {
      form.querySelector('#est').value = money((Number(e.target.value) || 0) * price.price_per_mailbox);
    };
    document.getElementById('back2').onclick = () => { save(); state.order.step = 1; renderOrder(); };
    document.getElementById('csv-file').onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const errEl = document.getElementById('csv-error');
      errEl.textContent = '';
      try {
        if (file.size > 4 * 1024 * 1024) throw new Error('The CSV is larger than 4 MB');
        const text = await file.text();
        const info = checkOnboardingCsv(text);
        save();
        Object.assign(data, {
          onboarding_csv: text, onboarding_filename: file.name, csv_users: info.users, csv_domains: info.domains.length,
          quantity: String(info.users),
          domains: lines(data.domains).length ? data.domains : info.domains.join('\n'),
          usernames: lines(data.usernames).length ? data.usernames : info.usernames.join('\n'),
        });
        renderOrder();
        toast(`CSV loaded: ${info.users} users`);
      } catch (ex) {
        errEl.textContent = ex.message;
        e.target.value = '';
      }
    };
    const removeBtn = document.getElementById('csv-remove');
    if (removeBtn) {
      removeBtn.onclick = () => {
        save();
        ['onboarding_csv', 'onboarding_filename', 'csv_users', 'csv_domains'].forEach((k) => delete data[k]);
        renderOrder();
      };
    }
    onSubmit(form, async (d) => {
      Object.assign(data, d, { domain_invited: form.domain_invited.checked, sequencer_invited: form.sequencer_invited.checked });
      if (data.domain_invited) delete data.domain_access_method;
      if (price.needs_domains === false) {
        ['domains', 'usernames', 'domain_access_method', 'registrar', 'registrar_email', 'domain_access_notes',
          'onboarding_csv', 'onboarding_filename', 'csv_users', 'csv_domains'].forEach((k) => delete data[k]);
        data.domain_invited = false;
        state.order.step = 3;
        renderOrder();
        window.scrollTo(0, 0);
        return;
      }
      const min = state.dash.csvRequiredMin;
      if (min > 0 && Number(d.quantity) >= min && !data.onboarding_csv) {
        throw new Error(`Orders of ${min} or more mailboxes need the onboarding CSV. Download the sample, fill it in and upload it above.`);
      }
      const cap = perDomain(price.inbox_type);
      if (data.onboarding_csv && !cap && Number(d.quantity) !== data.csv_users) {
        throw new Error(`Your CSV has ${data.csv_users} users but the order is for ${d.quantity} mailboxes. Make them match (one CSV row per mailbox).`);
      }
      if (data.onboarding_csv && cap && data.csv_users > Number(d.quantity) * cap) {
        throw new Error(`Your CSV has ${data.csv_users} users, but ${d.quantity} domain(s) include up to ${Number(d.quantity) * cap} inboxes (${cap} per domain). Order more domains or remove rows.`);
      }
      if (!data.onboarding_csv && !lines(d.domains).length) throw new Error('Add at least one domain');
      if (!data.onboarding_csv && !lines(d.usernames).length) throw new Error('Add at least one username');
      state.order.step = 3;
      renderOrder();
      window.scrollTo(0, 0);
    });
  } else {
    document.getElementById('back3').onclick = () => { state.order.step = 2; renderOrder(); };
    document.getElementById('edit3').onclick = () => { state.order.step = 2; renderOrder(); };
    document.getElementById('place').onclick = async (e) => {
      e.target.disabled = true;
      try {
        const r = await api('POST', '/api/orders', data);
        state.order = null;
        toast(`Order #${r.id} placed. We'll notify you when it's active.`);
        go('#/dashboard');
      } catch (ex) {
        document.getElementById('err3').textContent = ex.message;
        e.target.disabled = false;
      }
    };
  }
}

// Automatic Google Workspace order (beta clients): the client picks each
// domain from their domains on our Cloudflare and lists its users; the
// first user of each domain is its admin.
const gwAutoOrder = (price) => Boolean(state.dash.gwAuto && price && price.inbox_type === 'google_workspace');
const gwBlankUser = () => ({ first_name: '', last_name: '', username: '', password: '' });
function gwOrderFormHtml(data, price) {
  if (!data.gw) data.gw = [{ domain: '', users: [gwBlankUser()] }];
  const doms = state.dash.gwDomains || [];
  const picked = (i) => new Set(data.gw.filter((_, j) => j !== i).map((d) => d.domain));
  const total = data.gw.reduce((n, d) => n + d.users.length, 0);
  const v = (k) => esc(data[k] || '');
  const sel = (k, val) => (data[k] === val ? 'selected' : '');
  return `
    <form class="card card-pad" id="f2" novalidate>
      <h2>${esc(price.label)} details <span class="badge">Automatic setup</span></h2>
      <p class="muted small" style="margin:4px 0 16px">${money(price.price_per_mailbox)} ${unitPrice(price.inbox_type)} / month. We create the workspace, the users, verify the domain with Google and set MX, SPF and DMARC in DNS. No DNS access to share.</p>
      ${doms.length ? '' : `<div class="note" style="margin-bottom:16px"><div><strong>No domains ready yet.</strong> Add your domain on the <a href="#/domains">Domains</a> page and switch it to our Cloudflare (nameservers) first, then come back here.</div></div>`}
      ${data.gw.map((d, i) => `
        <div class="card card-pad gw-dom" data-i="${i}" style="margin-bottom:14px">
          <div class="row" style="justify-content:space-between;align-items:flex-end">
            <div class="field" style="flex:1;margin:0"><label for="gw-d${i}">Domain ${data.gw.length > 1 ? i + 1 : ''}</label>
              <select id="gw-d${i}" data-dom="${i}"><option value="">Choose a domain…</option>
                ${doms.filter((x) => !picked(i).has(x.domain)).map((x) => `<option value="${esc(x.domain)}" ${d.domain === x.domain ? 'selected' : ''}>${esc(x.domain)}${x.cf_status && x.cf_status !== 'active' ? ' (nameservers not switched yet)' : ''}</option>`).join('')}
              </select></div>
            ${data.gw.length > 1 ? `<button type="button" class="btn btn-sm btn-ghost" data-rm-dom="${i}">${icon('close')} Remove domain</button>` : ''}
          </div>
          <div class="table-wrap" style="margin-top:12px"><table class="gw-users"><thead><tr><th></th><th>First name</th><th>Last name</th><th>Username</th><th>Password <span class="muted small">(optional)</span></th><th></th></tr></thead><tbody>
            ${d.users.map((u, j) => `<tr data-j="${j}">
              <td class="small nowrap">${j === 0 ? '<strong>Admin</strong>' : j + 1}</td>
              <td><input data-f="first_name" value="${esc(u.first_name)}" placeholder="John" autocomplete="off"></td>
              <td><input data-f="last_name" value="${esc(u.last_name)}" placeholder="Smith" autocomplete="off"></td>
              <td><div class="row" style="gap:4px;flex-wrap:nowrap"><input data-f="username" value="${esc(u.username)}" placeholder="john" autocomplete="off" style="min-width:90px"><span class="muted small nowrap">@${esc(d.domain || 'domain')}</span></div></td>
              <td><input data-f="password" type="text" value="${esc(u.password)}" placeholder="We'll make one" autocomplete="new-password"></td>
              <td>${d.users.length > 1 ? `<button type="button" class="btn btn-sm btn-ghost" data-rm-user="${j}" title="Remove">${icon('close')}</button>` : ''}</td>
            </tr>`).join('')}
          </tbody></table></div>
          <div class="row" style="margin-top:8px"><button type="button" class="btn btn-sm" data-add-user="${i}">${icon('plus')} Add user</button><span class="muted small">The first user is the domain's admin. Full name in Gmail = first + last name.</span></div>
        </div>`).join('')}
      <div class="row" style="margin-bottom:16px"><button type="button" class="btn btn-sm" id="gw-add-dom" ${data.gw.length >= doms.length ? 'disabled' : ''}>${icon('plus')} Add another domain</button>
        <span class="muted small" id="gw-total">${total} mailbox${total === 1 ? '' : 'es'} · ${money(total * price.price_per_mailbox)}/month</span></div>

      <h3 class="section-title">Sequencer</h3>
      <div class="grid-2">
        <div class="field"><label for="sequencer">Which sequencer?</label>
          <select id="sequencer" name="sequencer" required>
            <option value="">Choose…</option>
            ${SEQUENCERS.map((x) => `<option ${sel('sequencer', x)}>${x}</option>`).join('')}
          </select></div>
        <div class="field"><label for="sequencer_workspace">Workspace name <span class="muted small">(optional)</span></label><input id="sequencer_workspace" name="sequencer_workspace" value="${v('sequencer_workspace')}"></div>
      </div>
      <div class="field" id="seq-other" ${data.sequencer === 'Other' ? '' : 'hidden'}><label for="sequencer_other">Sequencer name</label><input id="sequencer_other" name="sequencer_other" value="${v('sequencer_other')}"></div>
      <div class="field"><label for="notes">Anything else?</label><textarea id="notes" name="notes" style="min-height:64px">${v('notes')}</textarea></div>
      <div class="row" style="justify-content:space-between"><button type="button" class="btn" id="back2">Back</button><button class="btn btn-primary" type="submit">Review order</button></div>
      <div class="error"></div>
    </form>`;
}
function gwOrderFormWire(data, price) {
  const form = document.getElementById('f2');
  const read = () => {
    form.querySelectorAll('.gw-dom').forEach((card) => {
      const d = data.gw[Number(card.dataset.i)];
      d.domain = card.querySelector('[data-dom]').value;
      card.querySelectorAll('tbody tr').forEach((tr) => {
        const u = d.users[Number(tr.dataset.j)];
        tr.querySelectorAll('[data-f]').forEach((inp) => { u[inp.dataset.f] = inp.value.trim(); });
      });
    });
    Object.assign(data, { sequencer: form.sequencer.value, sequencer_workspace: form.sequencer_workspace.value, sequencer_other: form.sequencer_other.value, notes: form.notes.value });
  };
  const redraw = () => { read(); renderOrder(); };
  form.querySelectorAll('[data-dom]').forEach((x) => { x.onchange = redraw; });
  form.querySelectorAll('[data-add-user]').forEach((b) => { b.onclick = () => { read(); data.gw[Number(b.dataset.addUser)].users.push(gwBlankUser()); renderOrder(); }; });
  form.querySelectorAll('[data-rm-user]').forEach((b) => { b.onclick = () => { read(); data.gw[Number(b.closest('.gw-dom').dataset.i)].users.splice(Number(b.dataset.rmUser), 1); renderOrder(); }; });
  form.querySelectorAll('[data-rm-dom]').forEach((b) => { b.onclick = () => { read(); data.gw.splice(Number(b.dataset.rmDom), 1); renderOrder(); }; });
  document.getElementById('gw-add-dom').onclick = () => { read(); data.gw.push({ domain: '', users: [gwBlankUser()] }); renderOrder(); };
  // Username suggested from the first name (john.smith) while it's empty.
  form.querySelectorAll('tbody tr').forEach((tr) => {
    const un = tr.querySelector('[data-f="username"]');
    const fill = () => {
      if (un.dataset.touched) return;
      const f = tr.querySelector('[data-f="first_name"]').value.trim().toLowerCase();
      const l = tr.querySelector('[data-f="last_name"]').value.trim().toLowerCase();
      un.value = [f, l].filter(Boolean).join('.').normalize('NFD').replace(/[^a-z0-9.]/g, '');
    };
    if (un.value) un.dataset.touched = '1';
    un.oninput = () => { un.dataset.touched = un.value ? '1' : ''; };
    tr.querySelector('[data-f="first_name"]').addEventListener('input', fill);
    tr.querySelector('[data-f="last_name"]').addEventListener('input', fill);
  });
  form.sequencer.onchange = () => { document.getElementById('seq-other').hidden = form.sequencer.value !== 'Other'; };
  document.getElementById('back2').onclick = () => { read(); state.order.step = 1; renderOrder(); };
  onSubmit(form, async () => {
    read();
    data.gw.forEach((d, i) => {
      if (!d.domain) throw new Error(`Choose domain ${i + 1}`);
      d.users.forEach((u, j) => {
        const where = `${d.domain}, user ${j + 1}`;
        if (!u.first_name || !u.last_name) throw new Error(`${where}: add the first and last name`);
        if (!/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i.test(u.username)) throw new Error(`${where}: the username can use letters, numbers, dots, dashes and underscores`);
        if (u.password && u.password.length < 8) throw new Error(`${where}: the password needs at least 8 characters`);
      });
    });
    if (!data.sequencer) throw new Error('Choose your sequencer');
    if (data.sequencer === 'Other' && !data.sequencer_other) throw new Error('Tell us which sequencer you use');
    const total = data.gw.reduce((n, d) => n + d.users.length, 0);
    Object.assign(data, {
      gw_auto: true, gw_domains: data.gw, quantity: String(total),
      domains: data.gw.map((d) => d.domain).join('\n'),
      usernames: data.gw.flatMap((d) => d.users.map((u, j) => `${u.first_name} ${u.last_name} - ${u.username}@${d.domain}${j === 0 ? ' (admin)' : ''}`)).join('\n'),
      domain_invited: true, sequencer_invited: false,
    });
    state.order.step = 3;
    renderOrder();
    window.scrollTo(0, 0);
  });
}

// ------------------------------------------------------------------ admin

const ADMIN_TABS = [];
function setAdminTabs() {
  ADMIN_TABS.length = 0;
  if (isReseller()) {
    ADMIN_TABS.push(['#/admin/orders', 'Batches'], ['#/admin/clients', 'Clients'], ['#/admin/mailboxes', 'Mailboxes'], ['#/admin/domains', 'Domains'], ['#/admin/invoices', 'Invoices'], ['#/admin/payouts', 'Payouts'], ['#/admin/settings', 'Settings']);
    return;
  }
  ADMIN_TABS.push(['#/admin/orders', 'Orders'], ['#/admin/clients', 'Clients & invites'], ['#/admin/mailboxes', 'Mailboxes'], ['#/admin/domains', 'Domains'], ['#/admin/prewarmed', 'Pre-warmed'], ...(canActiveDomains() ? [['#/admin/active-domains', 'Active domains']] : []), ['#/admin/invoices', 'Invoices']);
  if (can('analytics')) ADMIN_TABS.unshift(['#/admin/analytics', 'Analytics']);
  [['broadcasts', '#/admin/broadcast', 'Email clients'], ['postmaster', '#/admin/postmaster', 'Gmail Postmaster'], ['affiliates', '#/admin/affiliates', 'Affiliates'], ['leads', '#/admin/leads', 'Website leads'], ['resellers', '#/admin/resellers', 'Resellers'], ['locations', '#/admin/locations', 'Locations']]
    .forEach(([k, href, label]) => { if (can(k)) ADMIN_TABS.push([href, label]); });
  if (isOwner()) ADMIN_TABS.push(['#/admin/team', 'Team']);
  else if (can('watch')) ADMIN_TABS.push(['#/admin/watch', 'Portals I can view']);
  if (can('settings')) ADMIN_TABS.push(['#/admin/workspaces', 'Workspaces'], ['#/admin/settings', 'Settings']);
}

async function renderAdmin(page, arg, sub) {
  const raw = await api('GET', `${API()}/overview`);
  // The owner's main pages leave out resellers' clients; they're on the Resellers page.
  const direct = (rows) => rows.filter((r) => !r.reseller_id);
  // Invoices: the owner also sees resellers' invoices there, tagged (team members never get them).
  state.admin = seesResellerClients() && page !== 'invoice'
    ? { ...raw, orders: direct(raw.orders), clients: direct(raw.clients), invoices: page === 'invoices' ? raw.invoices : direct(raw.invoices) } : raw;
  if (isReseller()) {
    if (page === 'settings') return resellerSettings(await api('GET', '/api/reseller/settings'));
    if (page === 'payouts') return resellerPayouts(await api('GET', '/api/reseller/payouts'));
    if (['team', 'analytics', 'resellers'].includes(page)) return go('#/admin/orders');
  }
  if ((page === 'domains' || page === 'mailboxes') && !state.samples) state.samples = await api('GET', '/api/upload-samples');
  if (page === 'domains') return arg ? adminDomainClient(await api('GET', `${API()}/clients/${encodeURIComponent(arg)}/domains`)) : adminDomains();
  if (page === 'mailboxes') return arg ? adminMailboxClient(await api('GET', `${API()}/clients/${encodeURIComponent(arg)}/mailboxes`)) : adminMailboxes();
  if (page === 'active-domains') return canActiveDomains() ? adminActiveDomains(await api('GET', '/api/admin/active-domains')) : go('#/admin/orders');
  if (page === 'prewarmed') return isReseller() ? go('#/admin/orders') : adminPrewarmed(await api('GET', '/api/admin/prewarmed'));
  if (page === 'broadcast') return can('broadcasts') ? adminBroadcast(await api('GET', '/api/admin/broadcasts')) : go('#/admin/orders');
  if (page === 'affiliates') {
    if (!can('affiliates')) return go('#/admin/orders');
    return arg ? renderAffiliateDetail(await api('GET', `/api/admin/affiliates/${encodeURIComponent(arg)}`))
      : renderAffiliates(await api('GET', '/api/admin/affiliates'));
  }
  if (page === 'leads') return can('leads') ? renderLeads(await api('GET', '/api/admin/leads')) : go('#/admin/orders');
  if (page === 'postmaster') return can('postmaster') ? renderPostmaster(await api('GET', '/api/admin/postmaster')) : go('#/admin/orders');
  if (page === 'locations') return can('locations') ? renderLocations(await api('GET', '/api/admin/locations')) : go('#/admin/orders');
  if (page === 'resellers') {
    if (!can('resellers')) return go('#/admin/orders');
    return arg ? renderResellerDetail({
      ...(await api('GET', `/api/admin/resellers/${encodeURIComponent(arg)}`)),
      pay: await api('GET', `/api/admin/resellers/${encodeURIComponent(arg)}/payouts`),
    })
      : renderResellers(await api('GET', '/api/admin/resellers'));
  }
  if (page === 'invoice') {
    if (arg === 'new') return invoiceEditor(null);
    const inv = await api('GET', `${API()}/invoices/${encodeURIComponent(arg)}`);
    return sub === 'edit' ? invoiceEditor(inv) : renderInvoiceView(inv, true);
  }
  if (page === 'team' && isOwner()) return renderTeam(await api('GET', `${API()}/team`));
  if (page === 'watch') return can('watch') && !isOwner() ? renderMyWatch(await api('GET', '/api/admin/my-watch')) : go('#/admin/orders');
  if (page === 'analytics') return can('analytics') ? renderAnalytics(await loadAnalytics()) : go('#/admin/orders');
  if (page === 'workspaces') return can('settings') && !isReseller() ? adminWorkspaces() : go('#/admin/orders');
  if (page === 'settings' && !can('settings')) return go('#/admin/orders');
  const pages = { orders: adminOrders, clients: isReseller() ? resellerClients : adminClients, invoices: adminInvoices, settings: adminSettings };
  if (page === 'orders' && arg) return adminOrders(Number(arg));
  (pages[page] || adminOrders)();
}

const reloadAdmin = () => route();

// focusId: open that batch (from a link like #/admin/orders/12), with its
// domains box ready to edit.
// Remember the chosen status filter. sessionStorage can throw (private mode or
// storage disabled), so keep an in-memory fallback and never let it break the
// click — otherwise the filter buttons would silently do nothing.
let orderFilterMem = null;
const getOrderFilter = () => { try { return sessionStorage.getItem('orderFilter') || orderFilterMem; } catch { return orderFilterMem; } };
const setOrderFilter = (v) => { orderFilterMem = v; try { sessionStorage.setItem('orderFilter', v); } catch { /* private mode */ } };
function adminOrders(focusId) {
  const { orders } = state.admin;
  const filter = focusId ? 'all' : getOrderFilter() || (isReseller() ? 'active' : 'open');
  const shown = orders.filter((o) => (filter === 'all' ? true
    : filter === 'open' ? ['pending', 'in_progress'].includes(o.status) : o.status === filter));
  const counts = (s) => orders.filter((o) => (s === 'open' ? ['pending', 'in_progress'].includes(o.status) : s === 'all' || o.status === s)).length;
  const kv = (k, v) => (v ? `<dt>${k}</dt><dd>${esc(v)}</dd>` : '');

  shell(ADMIN_TABS, '#/admin/orders', `
    <div class="page-head">
      ${isReseller() ? '<div><h1>Batches</h1><p class="muted">Your clients\' mailboxes. Add a batch for a client; renewal invoices and the 7, 3 and 1-day reminders then go out automatically.</p></div>'
        : '<div><h1>Orders</h1><p class="muted">Open an order and click ✓ Mark as completed once its mailboxes are delivered. That activates them for the client and creates the first invoice.</p></div>'}
      <div class="row"><button class="btn btn-sm btn-primary" id="add-batch">+ Add batch</button>${[['open', 'To do'], ['active', 'Active'], ['cancelled', 'Cancelled'], ['all', 'All']].map(([k, l]) => `<button class="btn btn-sm ${filter === k ? 'btn-primary' : ''}" data-filter="${k}">${l} (${counts(k)})</button>`).join('')}</div>
    </div>
    <div class="stack">
    ${(() => {
      const active = orders.filter((o) => o.status === 'active');
      const unpaid = state.admin.invoices.filter((i) => i.status === 'unpaid');
      return welcome((state.me.name || (isReseller() ? 'there' : 'Admin')).split(' ')[0], [
        isReseller() ? [state.admin.clients.length, 'Clients'] : [counts('open'), 'Orders to do'],
        [active.reduce((n, o) => n + o.quantity, 0), 'Active mailboxes'],
        [money(active.reduce((n, o) => n + o.quantity * o.price_per_mailbox, 0)), 'Monthly revenue'],
        [money(unpaid.reduce((n, i) => n + i.amount, 0)), `Unpaid · ${unpaid.length} invoice${unpaid.length === 1 ? '' : 's'}`],
      ]);
    })()}
    <div class="card">
      ${shown.length ? shown.map((o) => `
      <details class="order" id="order-${o.id}" ${o.id === focusId ? 'open' : ''}>
        <summary>
          <strong>#${o.id}</strong>
          <span>${esc(o.company || o.name || o.email)}<div class="muted small">${o.parent_order_id ? `<strong>Part of batch #${o.parent_order_id}</strong> (same invoice) · ` : ''}${o.batch_name ? `${esc(o.batch_name)} · ` : ''}${esc(o.email)}${o.seller ? ` · Sold by ${esc(o.seller)}` : ''}</div></span>
          <span class="hide-sm">${typeChip(o.inbox_type, o.inbox_label)}</span>
          <span class="hide-sm num">${perDomain(o.inbox_type, o) ? qtyText(o.inbox_type, o.quantity, o) : `${o.quantity} boxes`}</span>
          <span class="hide-sm">${o.status === 'active' && o.next_billing_date ? `${fmtDate(o.next_billing_date)}<div class="muted small">${cycleName(cycleOf(o))}</div>` : `<span class="muted small">Ordered</span> ${fmtDate(o.created_at)}`}</span>
          <span>${badge(o.status)}</span>
        </summary>
        <div class="order-body">
          <div class="stack" style="gap:14px">
            ${o.gw_count ? `<div class="gw-order" data-order="${o.id}"><span class="muted small">Loading the Workspace setup…</span></div>` : ''}
            ${o.domains ? `<div><h3>Domains</h3><pre>${esc(o.domains)}</pre></div>` : ''}
            ${o.usernames ? `<div><h3>Usernames</h3><pre>${esc(o.usernames)}</pre></div>` : ''}
            ${o.parent_order_id ? `<div class="note note-info"><div>Part of <a href="#/admin/orders/${o.parent_order_id}">batch #${o.parent_order_id}</a>: billed on the same invoice and payment link, renews and cancels with it.</div></div>` : ''}
            <dl class="kv">
              ${kv('Type', o.inbox_label)}
              ${o.seller ? kv('Sold by', `${o.seller} (set on the client)`) : ''}
              ${perDomain(o.inbox_type, o) ? kv('Domains', `${o.quantity} (up to ${o.quantity * perDomain(o.inbox_type, o)} inboxes)`) : kv('Mailboxes', String(o.quantity))}
              ${kv('Price', `${money(o.price_per_mailbox)} ${unitPrice(o.inbox_type)} / month → ${money(cycleAmount(o))} per ${perCycle(cycleOf(o))}`)}
              ${kv('Billing', `${cycleName(cycleOf(o))}${o.status === 'active' && o.next_billing_date ? `, next renewal ${fmtDate(o.next_billing_date)}` : ''}`)}
              ${o.domain_invited ? kv('DNS invitation', 'Client says they invited our support email') : ''}
              ${o.sequencer_invited ? kv('Sequencer invitation', 'Client says they invited our support email') : ''}
              ${o.domain_invited ? '' : kv('Domain access', ACCESS_LABEL[o.domain_access_method] || o.domain_access_method)}
              ${kv('Registrar', o.registrar)}
              ${kv('Registrar email', o.registrar_email)}
              ${kv('Access notes', o.domain_access_notes)}
              ${kv('Sequencer', o.sequencer)}
              ${kv('Workspace', o.sequencer_workspace)}
              ${kv('Sequencer email', o.sequencer_email)}
              ${kv('Sequencer notes', o.sequencer_notes)}
              ${kv('Client notes', o.notes)}
            </dl>
            ${isReseller() ? '' : o.csv_rows ? `<div><a class="btn btn-primary btn-sm" href="/api/admin/orders/${o.id}/onboarding.csv">${icon('download')} Download onboarding CSV (${o.csv_rows} rows)</a></div>` : '<div class="muted small">No onboarding CSV uploaded.</div>'}
          </div>
          <form class="order-form" data-id="${o.id}">
            ${['pending', 'in_progress'].includes(o.status) ? `<div class="complete-box">
              <button type="button" class="btn btn-success" data-complete="${o.id}">${icon('check')} Mark as completed</button>
              <div class="hint">Use this once the mailboxes are delivered. It activates them for the client, creates the first invoice (${money(cycleAmount(o))} for ${perCycle(cycleOf(o)) === 'month' ? 'the first month' : `the first ${perCycle(cycleOf(o))}`}), starts the ${cycleName(cycleOf(o)).toLowerCase()} renewals from today and notifies the client.</div>
            </div>` : ''}
            <div class="field"><label>Status</label>
              <select name="status">${['pending', 'in_progress', 'active', 'cancelled'].map((s) => `<option value="${s}" ${o.status === s ? 'selected' : ''}>${s === 'active' ? 'Active (completed)' : STATUS_LABEL[s]}</option>`).join('')}</select>
              ${o.activated_at ? '' : '<div class="hint">Activating creates the first month\'s invoice and sets the renewal date one month from today.</div>'}
            </div>
            <div class="grid-2">
              <div class="field"><label>${perDomain(o.inbox_type, o) ? 'Domains' : 'Mailboxes'}</label><input type="number" name="quantity" min="1" max="10000" required value="${o.quantity}"></div>
              <div class="field"><label>Price ${perDomain(o.inbox_type, o) ? 'per domain' : 'per mailbox'} ($)</label><input type="number" name="price_per_mailbox" step="0.01" min="0" required value="${o.price_per_mailbox}"></div>
            </div>
            ${o.status !== 'cancelled' ? cycleFields(cycleOf(o)) : ''}
            <div class="grid-2">
              <div class="field"><label>Domains</label><textarea name="domains" style="min-height:80px" placeholder="One per line">${esc(o.domains)}</textarea></div>
              <div class="field"><label>Usernames</label><textarea name="usernames" style="min-height:80px" placeholder="Name - user@domain.com">${esc(o.usernames)}</textarea></div>
            </div>
            <div class="hint" style="margin:-8px 0 14px">Shown to the client and listed per domain in their cancellation email. Use "Name - user@domain.com" so mailboxes are counted per domain.</div>
            <div class="field"><label>Batch name</label><input name="batch_name" value="${esc(o.batch_name || '')}" placeholder="e.g. Q4 outreach"></div>
            <div class="field"><label>Internal notes</label><textarea name="admin_notes" style="min-height:64px">${esc(o.admin_notes)}</textarea></div>
            <div class="row" style="justify-content:space-between">
              <button class="btn btn-primary" type="submit">Save</button>
              <div class="row">
                ${o.status === 'active' ? `<button type="button" class="btn" data-history="${o.id}">Add past invoices</button>` : ''}
                ${o.status !== 'cancelled' ? `<button type="button" class="btn btn-danger" data-cancel-sub="${o.id}">Cancel subscription</button>` : ''}
                <button type="button" class="btn btn-ghost" data-delete-batch="${o.id}">Delete batch</button>
              </div>
            </div>
            <div class="error"></div>
          </form>
        </div>
      </details>`).join('') : '<div class="empty">Nothing here.</div>'}
    </div>
    </div>`);

  document.getElementById('add-batch').onclick = () => openBatchDialog();
  if (focusId) {
    const el = document.getElementById(`order-${focusId}`);
    if (el) {
      el.scrollIntoView({ block: 'start' });
      const domains = el.querySelector('textarea[name=domains]');
      if (domains) domains.focus({ preventScroll: true });
    }
  }
  document.querySelectorAll('[data-filter]').forEach((b) => {
    b.onclick = () => { setOrderFilter(b.dataset.filter); adminOrders(); };
  });
  wireCycleFields(document);
  document.querySelectorAll('.order-form').forEach((form) => {
    onSubmit(form, async (d) => {
      const body = { status: d.status, admin_notes: d.admin_notes, batch_name: d.batch_name, domains: d.domains, usernames: d.usernames, quantity: Number(d.quantity), price_per_mailbox: d.price_per_mailbox };
      if (d.billing_cycle) Object.assign(body, { billing_cycle: d.billing_cycle, custom_months: d.custom_months });
      const r = await api('PATCH', `${API()}/orders/${form.dataset.id}`, body);
      toast(r.invoiceId ? `Order #${form.dataset.id} completed. Invoice #${r.invoiceId} created.` : `Order #${form.dataset.id} saved`);
      reloadAdmin();
    });
  });
  document.querySelectorAll('[data-history]').forEach((b) => {
    b.onclick = async () => {
      const o = orders.find((x) => String(x.id) === b.dataset.history);
      const since = prompt(`Add the missing invoices for ${batchTitle(o)}, one per billing period, marked paid, so the client's portal shows their full history.\n\n` +
        'Since which date did this client start? (YYYY-MM-DD)', String(o.activated_at || o.created_at).slice(0, 10));
      if (since === null) return;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(since.trim())) return toast('Enter the date as YYYY-MM-DD');
      try {
        const r = await api('POST', `${API()}/orders/${o.id}/history`, { from: since.trim() });
        toast(r.created ? `${r.created} past invoice${r.created === 1 ? '' : 's'} added (marked paid)` : 'Nothing missing: every past period already has an invoice');
        reloadAdmin();
      } catch (ex) { toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-cancel-sub]').forEach((b) => {
    b.onclick = async () => {
      const o = orders.find((x) => String(x.id) === b.dataset.cancelSub);
      openCancelSubDialog({ orders: [o], url: `${API()}/orders/${o.id}/cancel` });
    };
  });
  document.querySelectorAll('[data-delete-batch]').forEach((b) => {
    b.onclick = async () => {
      const o = orders.find((x) => String(x.id) === b.dataset.deleteBatch);
      if (!confirm(`Delete ${batchTitle(o)} (${o.company || o.email}) permanently?\n\nUse this for batches added by mistake. Its unpaid invoices are voided; paid invoices stay as history. To end a real subscription, use Cancel subscription instead.`)) return;
      try {
        await api('DELETE', `${API()}/orders/${o.id}`);
        toast(`${batchTitle(o)} deleted`);
        reloadAdmin();
      } catch (ex) { toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-complete]').forEach((b) => {
    b.onclick = async () => {
      const form = b.closest('form');
      const d = formData(form);
      const id = b.dataset.complete;
      const total = money(Number(d.quantity) * Number(d.price_per_mailbox) * cycleFromForm(d));
      if (!confirm(`Mark order #${id} as completed?\n\nThis activates the mailboxes for the client, creates the first month's invoice (${total}) and sends them a notification.`)) return;
      b.disabled = true;
      try {
        const r = await api('PATCH', `${API()}/orders/${id}`, {
          status: 'active', admin_notes: d.admin_notes, quantity: Number(d.quantity), price_per_mailbox: d.price_per_mailbox,
          billing_cycle: d.billing_cycle, custom_months: d.custom_months,
        });
        toast(r.invoiceId ? `Order #${id} completed. Invoice #${r.invoiceId} created — see Invoices.` : `Order #${id} completed`);
        reloadAdmin();
      } catch (ex) {
        toast(ex.message);
        b.disabled = false;
      }
    };
  });
}


// Cancel a subscription (one batch, or an invoice's batches) with a reason.
// The client gets an email worded for it: a thank-you when they asked, or a
// note that the payment never came after several follow-ups.
const CANCEL_REASONS = [
  ['requested', 'Requested by client', 'Thanks them for choosing us and says we hope to see them again soon.'],
  ['no_payment', 'No payment made', 'Says the subscription was cancelled because the payment didn\'t arrive after multiple follow-ups.'],
  ['other', 'Other reason', 'Your reason is included in the email.'],
];
function openCancelSubDialog({ orders, url, invoice }) {
  const who = orders[0].company || orders[0].name || orders[0].email;
  const unpaidInvoice = invoice && invoice.status === 'unpaid';
  const dlg = document.createElement('dialog');
  dlg.className = 'modal';
  dlg.innerHTML = `<form id="cx-form">
    <div class="modal-head"><h2>Cancel subscription</h2><button type="button" class="btn btn-sm btn-ghost" data-close aria-label="Close">${icon('close')}</button></div>
    <p class="muted small" style="margin:-6px 0 14px">${esc(who)} · ${esc(orders[0].email)}</p>
    ${orders.length > 1 ? `<div class="field"><label>Batches to cancel</label>${orders.map((o) => `<label class="check"><input type="checkbox" name="order_ids" value="${o.id}" checked> ${esc(batchTitle(o))} · ${o.quantity} × ${esc(o.inbox_label)}</label>`).join('')}</div>`
      : `<div class="note note-info" style="margin-bottom:14px"><div><strong>${esc(batchTitle(orders[0]))}</strong> · ${orders[0].quantity} × ${esc(orders[0].inbox_label)} · ${money(cycleAmount(orders[0]))} per ${perCycle(cycleOf(orders[0]))}</div></div>`}
    <div class="field"><label>Reason</label>
      <div class="reason-list">${CANCEL_REASONS.map(([v, l, h], i) => `<label class="reason"><input type="radio" name="reason" value="${v}" ${i === 0 ? 'checked' : ''}><span><strong>${l}</strong><span class="muted small">${h}</span></span></label>`).join('')}</div></div>
    <div class="field"><label id="cx-note-label">Note for the client (optional)</label><textarea name="note" style="min-height:70px" placeholder="Added to the email"></textarea></div>
    ${unpaidInvoice ? `<label class="check" style="margin-bottom:10px"><input type="checkbox" name="void_invoice" ${invoice.due_date < state.admin.today ? 'checked' : ''}> Also void invoice #${invoice.id} (${money(invoice.amount)}, unpaid)</label>` : ''}
    <label class="check" style="margin-bottom:14px"><input type="checkbox" name="notify" checked> Email the client about the cancellation</label>
    <p class="muted small" style="margin:0 0 14px">The subscription stops renewing, its upcoming unpaid invoices are voided, and it no longer counts on the client's dashboard.</p>
    <div class="error"></div>
    <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Keep subscription</button><button class="btn btn-danger-solid" type="submit">Cancel subscription</button></div>
  </form>`;
  document.body.appendChild(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  dlg.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => dlg.close(); });
  const f = dlg.querySelector('form');
  const sync = () => {
    const other = f.reason.value === 'other';
    dlg.querySelector('#cx-note-label').textContent = other ? 'Reason (shown to the client)' : 'Note for the client (optional)';
    f.note.required = other;
    if (f.void_invoice && f.reason.value === 'no_payment') f.void_invoice.checked = true;
  };
  f.addEventListener('change', (e) => { if (e.target.name === 'reason') sync(); });
  sync();
  onSubmit(f, async () => {
    const ids = [...f.querySelectorAll('input[name=order_ids]:checked')].map((x) => Number(x.value));
    if (orders.length > 1 && !ids.length) throw new Error('Choose at least one batch');
    const r = await api('POST', url, {
      reason: f.reason.value, note: f.note.value, notify: f.notify.checked,
      ...(orders.length > 1 ? { order_ids: ids } : {}), ...(f.void_invoice ? { void_invoice: f.void_invoice.checked } : {}),
    });
    dlg.close();
    toast(`Subscription cancelled${r.emailed ? ` · email sent to ${r.to}` : ''}`);
    reloadAdmin();
  });
  dlg.showModal();
}

// Add a batch on a client's behalf: an existing purchase with its billing
// dates, or an order taken outside the portal.
// "Sold by" (who gets the commission): admin-only, suggests team members' names.
function soldByField(value, attrs = 'name="sold_by"') {
  const names = (state.admin && state.admin.sellers) || [];
  return `<div class="field"><label>Sold by <span class="muted small">(admin only, not shown to the client)</span></label>
    <input ${attrs} list="sellers-list" value="${esc(value || '')}" placeholder="Team member who brought in this client" maxlength="100">
    <div class="hint">They get the commission on all of this client's batches, invoices and renewals.</div>
    <datalist id="sellers-list">${names.map((n) => `<option value="${esc(n)}">`).join('')}</datalist></div>`;
}

function openBatchDialog(userId) {
  const { clients, pricing, clientPricing, today } = state.admin;
  const priceFor = (uid, type) => {
    const own = clientPricing.find((cp) => String(cp.user_id) === String(uid) && cp.inbox_type === type);
    const std = pricing.find((p) => p.inbox_type === type);
    return own ? own.price_per_mailbox : std ? std.price_per_mailbox : '';
  };
  const dlg = document.createElement('dialog');
  dlg.className = 'modal modal-wide';
  dlg.innerHTML = `
    <form id="batch-form">
      <div class="modal-head"><h2>Add batch</h2><button type="button" class="btn btn-sm btn-ghost" data-close aria-label="Close">${icon('close')}</button></div>
      <p class="muted small" style="margin:-6px 0 16px">${isReseller() ? 'Mailboxes for one of your clients. Renewal invoices and reminders are sent to the client automatically.' : 'For mailboxes a client already has with you, or an order taken outside the portal. The client sees it as soon as they log in.'}</p>
      <div class="grid-2">
        <div class="field"><label>Client</label><select name="user_id" required><option value="">Choose…</option>
          ${clients.map((c) => `<option value="${c.id}" ${c.id === userId ? 'selected' : ''}>${esc(c.company || c.name || c.email)} (${esc(c.email)})</option>`).join('')}</select></div>
        <div class="field"><label>Batch name (optional)</label><input name="batch_name" placeholder="e.g. Q4 outreach"></div>
      </div>
      <div class="grid-2">
        <div class="field"><label>Mailbox type</label><select name="inbox_type" required><option value="">Choose…</option>
          ${pricing.map((p) => `<option value="${esc(p.inbox_type)}">${esc(p.label)}</option>`).join('')}</select></div>
        <div class="field"><label>Status</label><select name="status">
          <option value="active" selected>Active (live, renews every cycle)</option><option value="in_progress">Setting up</option>
          <option value="pending">Pending</option><option value="cancelled">Cancelled (history only)</option></select></div>
      </div>
      <div class="grid-2">
        <div class="field"><label id="ab-qty-label">Mailboxes</label><input name="quantity" type="number" min="1" max="10000" required></div>
        <div class="field"><label id="ab-price-label">Price per mailbox / month ($)</label><input name="price_per_mailbox" type="number" step="0.01" min="0" required></div>
      </div>
      <div class="grid-2">
        <div class="field"><label>Start date</label><input name="start_date" type="date" value="${esc(today)}"><div class="hint">When the mailboxes went live / were purchased.</div></div>
        <div class="billing-only">${cycleFields(1)}</div>
      </div>
      <div class="note note-info billing-only" style="margin:-4px 0 16px"><span class="note-icon">${icon('calendar')}</span><div id="renew-preview"></div></div>
      <div class="field billing-only"><label>Invoices</label><select name="current_period">
        <option value="all_paid_current_unpaid" selected>Current period unpaid (still to be paid), earlier periods paid</option>
        <option value="all_paid">Everything already paid, including the current period</option>
        <option value="unpaid">Only the current period, unpaid</option>
        <option value="paid">Only the current period, paid</option>
        <option value="none">Don't create invoices</option></select>
        <div class="note note-info" style="margin-top:8px"><span class="note-icon">${icon('receipt')}</span><div id="inv-preview"></div></div></div>
      <div class="grid-2">
        <div class="field"><label>Domains (optional)</label><textarea name="domains" style="min-height:70px" placeholder="One per line"></textarea></div>
        <div class="field"><label>Usernames (optional)</label><textarea name="usernames" style="min-height:70px" placeholder="One per line"></textarea></div>
      </div>
      <div class="field"><label>Internal notes (optional)</label><input name="admin_notes"></div>
      <div class="error"></div>
      <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn btn-primary" type="submit">Add batch</button></div>
    </form>`;
  document.body.appendChild(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  dlg.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => dlg.close(); });
  const f = dlg.querySelector('form');
  const fillPrice = () => { if (f.user_id.value && f.inbox_type.value) f.price_per_mailbox.value = priceFor(f.user_id.value, f.inbox_type.value); };
  f.user_id.onchange = fillPrice;
  f.inbox_type.onchange = () => {
    fillPrice();
    const cap = perDomain(f.inbox_type.value);
    dlg.querySelector('#ab-qty-label').innerHTML = cap ? `Domains <span class="muted small">(up to ${cap} inboxes each)</span>` : 'Mailboxes';
    dlg.querySelector('#ab-price-label').textContent = `Price per ${cap ? 'domain' : 'mailbox'} / month ($)`;
  };
  f.status.onchange = () => dlg.querySelectorAll('.billing-only').forEach((el) => { el.hidden = f.status.value !== 'active'; });
  wireCycleFields(dlg);
  const preview = () => {
    const start = f.start_date.value || today;
    const months = cycleFromForm(formData(f));
    const day = Number(start.slice(8));
    let next = addMonths(start, day, months);
    while (next <= today) next = addMonths(next, day, months);
    const qty = Number(f.quantity.value) || 0; const price = Number(f.price_per_mailbox.value) || 0;
    let periods = 0;
    for (let p = start; p < next && periods < 120; p = addMonths(p, day, months)) periods += 1;
    dlg.querySelector('#renew-preview').innerHTML = `Renews on day <strong>${day}</strong> ${cycleName(months).toLowerCase()}. Next renewal: <strong>${fmtDate(next)}</strong>${qty && price ? ` · ${money(qty * price * months)} per ${perCycle(months)}` : ''}` +
      `<div class="muted small">${periods} billing period${periods === 1 ? '' : 's'} since the start date${periods > 1 ? `: from ${fmtDate(start)} to ${fmtDate(addMonths(next, day, -months))}` : ''}.</div>`;
    // What the Invoices choice will create.
    const mode = f.current_period.value;
    const per = qty && price ? money(qty * price * months) : 'the batch price';
    const current = addMonths(next, day, -months);
    const count = mode.startsWith('all') ? periods : mode === 'none' ? 0 : 1;
    const unpaid = ['all_paid_current_unpaid', 'unpaid'].includes(mode);
    dlg.querySelector('#inv-preview').innerHTML = count === 0 ? 'No invoices: the client won\'t be billed until the next renewal.'
      : `Creates <strong>${count} invoice${count === 1 ? '' : 's'}</strong>${count > 1 ? ` (one per period, ${count - (unpaid ? 1 : 0)} marked paid)` : ''}. ` +
        `The current period, from ${fmtDate(current)}, is <strong>${unpaid ? `unpaid: the client owes ${per}` : 'marked paid'}</strong>.`;
  };
  ['input', 'change'].forEach((ev) => f.addEventListener(ev, preview));
  preview();
  onSubmit(f, async (d) => {
    const r = await api('POST', `${API()}/orders`, d);
    clearFilters('invoices'); // so the new invoice shows on the Invoices page
    dlg.close();
    toast(`Batch #${r.id} added${r.invoiceId ? `. Invoice #${r.invoiceId} is ready under Invoices to edit and send.` : ''}`);
    reloadAdmin();
  });
  dlg.showModal();
}

// Edit a client's name, company and (owner only) login email.
function openClientDialog(c) {
  const dlg = document.createElement('dialog');
  dlg.className = 'modal';
  dlg.innerHTML = `<div class="modal-head"><h2>Edit client</h2><button class="btn btn-sm btn-ghost" type="button" id="c-close" aria-label="Close">${icon('close')}</button></div>
    <form id="client-form">
    <div class="field"><label for="c-email">${isReseller() ? 'Email' : 'Login email'}</label>
      <input id="c-email" name="email" type="email" required value="${esc(c.email)}" ${isOwner() || isReseller() ? '' : 'readonly'}>
      <div class="hint">${isReseller() ? 'Invoices and renewal reminders are sent to this email.' : isOwner() ? (c.password_set ? 'They log in with this email. If you change it, both the old and new address get an email about it, and their password stays the same.' : 'Pending invites to the old email stop working. Send a new invite afterwards.') : 'Only the owner can change a client\'s email.'}</div></div>
    <div class="field"><label for="c-name">Name</label><input id="c-name" name="name" value="${esc(c.name)}"></div>
    <div class="field"><label for="c-company">Company</label><input id="c-company" name="company" value="${esc(c.company)}"></div>
    ${isReseller() ? '' : soldByField(c.seller)}
    ${isReseller() || c.reseller_id ? '' : affiliateField(c.affiliate_id)}
    ${ccToggle(c.invoice_cc || '', c.invoice_bcc || '')}
    <div class="row"><button class="btn btn-primary" type="submit">Save</button><button class="btn" type="button" id="c-cancel">Cancel</button></div>
    <div class="error"></div>
  </form>`;
  document.body.appendChild(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  dlg.querySelector('#c-cancel').onclick = () => dlg.close();
  dlg.querySelector('#c-close').onclick = () => dlg.close();
  dlg.showModal();
  wireCcToggle(dlg);
  onSubmit(dlg.querySelector('form'), async (d) => {
    if (!isOwner() && !isReseller()) delete d.email;
    const r = await api('PATCH', `${API()}/clients/${c.id}`, ccBody(d));
    dlg.close();
    toast(r.emailChanged ? `Email changed to ${d.email}` : 'Client saved');
    reloadAdmin();
  });
}


// ---- search + filters for list tables
// Rows carry data-search (lowercase text) and data-<filter> attributes (one or
// more space-separated values); rows that don't match are hidden. Every visit
// to the page starts unfiltered, so nothing stays hidden by an old filter.

function filterBar(key, filters) {
  return `<div class="filter-bar" data-fb="${key}">
    <input type="search" class="fb-q" placeholder="Search name, email, company…" aria-label="Search">
    ${filters.map((f) => `<select data-f="${f.name}" aria-label="${esc(f.label)}"><option value="">${esc(f.label)}</option>
      ${f.options.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</select>`).join('')}
    <button type="button" class="btn btn-sm btn-ghost fb-clear" hidden>Clear</button>
    <span class="muted small fb-count"></span>
  </div>`;
}

function wireFilterBar(key) {
  const bar = document.querySelector(`[data-fb="${key}"]`);
  if (!bar) return;
  const table = bar.parentElement.querySelector('table');
  const q = bar.querySelector('.fb-q');
  const selects = [...bar.querySelectorAll('select[data-f]')];
  const clear = bar.querySelector('.fb-clear');
  const apply = () => {
    const words = q.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const rows = table ? [...table.querySelectorAll('tbody tr[data-search]')] : [];
    let shown = 0;
    let total = 0;
    rows.forEach((tr) => {
      const ok = words.every((w) => tr.dataset.search.includes(w))
        && selects.every((sel) => !sel.value || (tr.getAttribute(`data-${sel.dataset.f}`) || '').split(' ').includes(sel.value));
      tr.hidden = !ok;
      // Rows that belong to this one (e.g. the client's pricing editor) follow it.
      if (!ok) table.querySelectorAll(`tr[data-for="${tr.dataset.id}"]`).forEach((x) => { x.hidden = true; });
      if (ok) { shown += 1; total += Number(tr.dataset.amount || 0); }
    });
    const active = words.length || selects.some((sel) => sel.value);
    clear.hidden = !active;
    bar.classList.toggle('fb-active', Boolean(active));
    // Never a silently empty list: say the filters are hiding everything.
    let empty = bar.parentElement.querySelector('.fb-empty');
    if (!empty && table) {
      empty = document.createElement('div');
      empty.className = 'empty fb-empty';
      empty.innerHTML = 'Nothing matches your search and filters. <button type="button" class="btn btn-sm">Clear filters</button>';
      empty.querySelector('button').onclick = () => clear.click();
      table.closest('.table-wrap').after(empty);
    }
    if (empty) empty.hidden = !(active && shown === 0);
    const sum = rows.some((tr) => tr.dataset.amount !== undefined) ? ` · ${money(total)}` : '';
    bar.querySelector('.fb-count').textContent = active ? `${shown} of ${rows.length}${sum}` : '';
  };
  q.addEventListener('input', apply);
  selects.forEach((sel) => sel.addEventListener('change', apply));
  clear.onclick = () => { q.value = ''; selects.forEach((sel) => { sel.value = ''; }); apply(); q.focus(); };
  apply();
}

function clearFilters(key) {
  try { sessionStorage.removeItem(`fb:${key}`); } catch { /* private mode */ }
}

// "Sold by" choices: team members plus anyone already set on a client.
function sellerOptions(rows) {
  const names = new Set([...(state.admin.sellers || []), ...rows.map((r) => r.seller).filter(Boolean)]);
  return [...[...names].sort().map((n) => [n, n]), ['__none', 'Not set']];
}
const searchText = (...parts) => esc(parts.filter((x) => x !== null && x !== undefined).join(' ').toLowerCase());

function adminClients() {
  const { clients, invites, mailEnabled, pricing, clientPricing } = state.admin;
  const labelOf = (t) => (pricing.find((p) => p.inbox_type === t) || {}).label || t;
  shell(ADMIN_TABS, '#/admin/clients', `
    <div class="page-head"><div><h1>Clients & invites</h1><p class="muted">The portal is invite-only. Clients can only join through a link you send.</p></div></div>
    <div class="stack">
      <form class="card card-pad" id="inv">
        <h2 style="margin-bottom:4px">Invite or add a client</h2>
        <p class="muted small" style="margin:0 0 14px">Existing client? Click <strong>Add without inviting</strong>, add their batches and billing, then send the invite when everything is in place.</p>
        <div class="grid-2">
          <div class="field"><label for="i-email">Email</label><input id="i-email" name="email" type="email" required></div>
          <div class="field"><label for="i-name">Name</label><input id="i-name" name="name"></div>
        </div>
        <div class="grid-2">
          <div class="field"><label for="i-company">Company</label><input id="i-company" name="company"></div>
          ${soldByField('')}
        </div>
        ${affiliateField('')}
        ${ccToggle()}
        ${isOwner() ? vpnToggle() : ''}
        <div class="row"><button class="btn btn-primary" type="submit">Send invite</button><button class="btn" type="button" id="add-client">Add without inviting</button>
          <span class="muted small">${mailEnabled ? 'The invite is emailed, and you also get the link to share.' : 'Email is not configured yet: copy the link and send it yourself.'}</span></div>
        <div class="error"></div>
        <div id="inv-link"></div>
      </form>

      <div class="card">
        <div class="card-head"><h2>Clients</h2><span class="muted small">${clients.length} total</span></div>
        ${clients.length ? filterBar('clients', [
          { name: 'seller', label: 'Sold by: anyone', options: sellerOptions(clients) },
          { name: 'account', label: 'Account: any', options: [['joined', 'Joined'], ['invited', 'Invited'], ['not_invited', 'Not invited']] },
          { name: 'active', label: 'Mailboxes: any', options: [['yes', 'Has active mailboxes'], ['no', 'No active mailboxes']] },
        ]) : ''}
        ${clients.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Client</th><th>Account</th><th>Pricing</th><th class="num">Active mailboxes</th><th class="num">Monthly</th><th></th></tr></thead>
          <tbody>${clients.map((c) => {
            const custom = clientPricing.filter((cp) => cp.user_id === c.id);
            return `<tr data-id="${c.id}" data-search="${searchText(c.company, c.name, c.email, c.seller)}" data-seller="${esc(c.seller || '__none')}"
              data-account="${c.password_set ? 'joined' : c.invited ? 'invited' : 'not_invited'}" data-active="${c.active_mailboxes > 0 ? 'yes' : 'no'}">
            <td>${clientCell(c, `<div class="cc-row">${icon('calendar')}<span>Added ${fmtDate(c.created_at)}</span></div>${c.affiliate_id && affiliateName(c.affiliate_id) ? `<div class="cc-row">${icon('affiliate')}<span>Affiliate: <a href="#/admin/affiliates/${c.affiliate_id}">${esc(affiliateName(c.affiliate_id))}</a></span></div>` : ''}`)}</td>
            <td>${c.password_set ? '<span class="badge b-active">Joined</span>' : c.invited ? '<span class="badge b-in_progress">Invited</span>' : '<span class="badge b-pending">Not invited</span>'}
              ${isOwner() ? `<label class="access-toggle" title="Turn off to block this client from the portal for now"><span class="switch switch-sm"><input type="checkbox" data-access="${c.id}" aria-label="Portal access for ${esc(c.email)}" ${c.access_blocked ? '' : 'checked'}><span></span></span><span class="small ${c.access_blocked ? 'access-off' : 'muted'}">${c.access_blocked ? 'Access blocked' : 'Portal access'}</span></label>`
                : c.access_blocked ? '<div class="small access-off">Access blocked</div>' : ''}</td>
            <td>${custom.length ? `<span class="badge b-in_progress">Custom</span><div class="muted small">${custom.map((cp) => `${esc(labelOf(cp.inbox_type))} ${money(cp.price_per_mailbox)}`).join('<br>')}</div>` : '<span class="muted small">Standard</span>'}</td>
            <td class="num">${c.active_mailboxes}</td><td class="num">${money(c.monthly)}</td>
            <td><div class="row client-actions"><button class="btn btn-sm btn-primary" data-batch="${c.id}">+ Add batch</button>${watchBtn(c.id)}${moreMenu(`
              <button type="button" class="menu-item" data-edit="${c.id}">${icon('settings')}Edit client</button>
              <button type="button" class="menu-item" data-prices="${c.id}">${icon('billing')}Edit pricing</button>
              <button type="button" class="menu-item" data-reset="${esc(c.email)}">${icon('send')}${c.password_set ? 'Send reset link' : c.invited ? 'Resend invite' : 'Send invite'}</button>
              <a class="menu-item" href="#/admin/mailboxes/${c.id}">${icon('mail')}Mailboxes${c.mailbox_count ? ` (${c.mailbox_count})` : ''}</a>
              <a class="menu-item" href="#/admin/domains/${c.id}">${icon('globe')}Domains${c.domain_count ? ` (${c.domain_count})` : ''}</a>
              ${isOwner() ? `<div class="menu-sep"></div><button type="button" class="menu-item menu-danger" data-delete-client="${c.id}">${icon('close')}Delete client</button>` : ''}`)}</div></td>
          </tr>
          <tr class="price-row" id="prices-${c.id}" data-for="${c.id}" hidden><td colspan="6">
            <form class="client-prices" data-id="${c.id}">
              <p class="muted small" style="margin:0 0 12px">Price per mailbox (per domain for types sold per domain) / month for ${esc(c.company || c.name || c.email)}. Leave a field blank to use the standard price. New orders from this client use these prices.</p>
              <div class="grid-4">${pricing.map((p) => {
                const own = custom.find((cp) => cp.inbox_type === p.inbox_type);
                return `<div class="field"><label>${esc(p.label)}</label><input type="number" step="0.01" min="0" name="${esc(p.inbox_type)}" placeholder="Standard: ${money(p.price_per_mailbox)}" value="${own ? own.price_per_mailbox : ''}"></div>`;
              }).join('')}</div>
              <div class="row"><button class="btn btn-primary btn-sm" type="submit">Save pricing</button><button class="btn btn-sm" type="button" data-close="${c.id}">Cancel</button></div>
              <div class="error"></div>
            </form>
          </td></tr>`;
          }).join('')}</tbody></table></div>` : '<div class="empty">No clients yet. Invite your first one above.</div>'}
      </div>

      <div class="card">
        <div class="card-head"><h2>Pending invites</h2></div>
        ${invites.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Email</th><th>Company</th><th>Expires</th><th></th></tr></thead>
          <tbody>${invites.map((i) => `<tr><td>${esc(i.email)}</td><td>${esc(i.company)}</td><td>${fmtDate(i.expires_at)}</td>
            <td><button class="btn btn-sm" data-revoke="${i.id}">Revoke</button></td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No pending invites.</div>'}
      </div>
    </div>`);

  wireFilterBar('clients');
  const showLink = (r, email) => {
    document.getElementById('inv-link').innerHTML = `
      <div class="note" style="margin-top:12px"><span class="note-icon">${icon('link')}</span><div style="min-width:0;flex:1">
        <strong>${r.reset ? 'Password reset' : 'Invite'} link for ${esc(email)}</strong> ${r.emailed ? '(also emailed)' : '(not emailed — share it yourself)'}
        <div class="row" style="margin-top:8px;flex-wrap:nowrap"><input readonly value="${esc(r.link)}" id="link-val"><button type="button" class="btn btn-sm" id="copy">Copy</button></div>
      </div></div>`;
    document.getElementById('copy').onclick = async () => {
      try { await navigator.clipboard.writeText(r.link); toast('Link copied'); } catch { document.getElementById('link-val').select(); }
    };
  };

  document.getElementById('add-client').onclick = async () => {
    const form = document.getElementById('inv');
    const d = formData(form);
    const err = form.querySelector('.error');
    err.textContent = '';
    try {
      const r = await api('POST', `${API()}/clients`, { ...ccBody(d), block_vpn: d.block_vpn === 'on' });
      toast(`${d.email} added. Now add their batches.`);
      state.admin = await api('GET', `${API()}/overview`);
      adminClients();
      openBatchDialog(r.id);
    } catch (ex) { err.textContent = ex.message; }
  };
  wireCcToggle(document.getElementById('inv'));
  document.querySelectorAll('[data-batch]').forEach((b) => { b.onclick = () => openBatchDialog(Number(b.dataset.batch)); });
  wireAccessToggles();
  onSubmit(document.getElementById('inv'), async (d) => {
    const r = await api('POST', `${API()}/invites`, { ...ccBody(d), block_vpn: d.block_vpn === 'on' });
    state.admin = await api('GET', `${API()}/overview`);
    adminClients();
    showLink(r, d.email);
  });
  document.querySelectorAll('[data-reset]').forEach((b) => {
    b.onclick = async () => {
      try {
        const r = await api('POST', `${API()}/invites`, { email: b.dataset.reset });
        state.admin = await api('GET', `${API()}/overview`);
        adminClients();
        showLink(r, b.dataset.reset);
        window.scrollTo(0, 0);
      } catch (ex) { toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-prices]').forEach((b) => {
    b.onclick = () => { const r = document.getElementById(`prices-${b.dataset.prices}`); r.hidden = !r.hidden; };
  });
  document.querySelectorAll('[data-close]').forEach((b) => {
    b.onclick = () => { document.getElementById(`prices-${b.dataset.close}`).hidden = true; };
  });
  document.querySelectorAll('.client-prices').forEach((form) => {
    onSubmit(form, async (d) => {
      await api('PUT', `${API()}/clients/${form.dataset.id}/pricing`, {
        prices: Object.entries(d).map(([inbox_type, v]) => ({ inbox_type, price_per_mailbox: v === '' ? null : v })),
      });
      toast('Client pricing saved');
      reloadAdmin();
    });
  });
  document.querySelectorAll('[data-edit]').forEach((b) => {
    b.onclick = () => openClientDialog(clients.find((c) => c.id === Number(b.dataset.edit)));
  });
  document.querySelectorAll('[data-delete-client]').forEach((b) => {
    b.onclick = async () => {
      const c = clients.find((x) => x.id === Number(b.dataset.deleteClient));
      const typed = prompt(`Delete ${c.company || c.name || c.email} permanently?\n\n` +
        `This deletes their account and everything in it: ${c.batch_count} batch${c.batch_count === 1 ? '' : 'es'}, ` +
        `${c.invoice_count} invoice${c.invoice_count === 1 ? '' : 's'} (paid ones too, so they drop out of Analytics), ` +
        `notifications, custom pricing and uploaded CSVs. It can't be undone.\n\nType the client's email to confirm:\n${c.email}`);
      if (typed === null) return;
      if (typed.trim().toLowerCase() !== c.email) return toast('The email didn\'t match. Nothing was deleted.');
      try {
        await api('DELETE', `${API()}/clients/${c.id}`);
        toast(`${c.email} deleted`);
        reloadAdmin();
      } catch (ex) { toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-revoke]').forEach((b) => {
    b.onclick = async () => {
      await api('DELETE', `${API()}/invites/${b.dataset.revoke}`);
      toast('Invite revoked');
      reloadAdmin();
    };
  });
}

function typeLabel(type, pricing) {
  if (type === 'other') return 'Other';
  const p = pricing.find((x) => x.inbox_type === type);
  return p ? p.label : '';
}

async function setInvoiceStatus(id, status, orderId) {
  if (status === 'void' && !confirm(`Void invoice #${id}?`)) return false;
  if (status === 'paid' && !confirm(`Mark invoice #${id} as paid?\n\nThe client gets a "Payment received, thank you for your purchase" email.`)) return false;
  const r = await api('PATCH', `${API()}/invoices/${id}`, { status });
  toast(r.thanked ? `Invoice #${id} marked paid · thank-you email sent to ${r.thanked}` : `Invoice #${id} updated`);
  // Voiding a bill doesn't end the subscription behind it; offer to do that too.
  const order = status === 'void' && orderId && state.admin.orders.find((o) => String(o.id) === String(orderId));
  if (order && order.status !== 'cancelled'
    && confirm(`Invoice #${id} is voided.\n\nAlso cancel the subscription for ${batchTitle(order)}? It will stop renewing and no longer count in the client's dashboard.`)) {
    await api('PATCH', `${API()}/orders/${order.id}`, { status: 'cancelled' });
    toast(`Invoice #${id} voided and ${batchTitle(order)} cancelled`);
  }
  return true;
}

function adminInvoices() {
  const { invoices, today } = state.admin;
  const week = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10);
  const days = (d) => Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000);
  const stOf = (i) => (i.status === 'unpaid' && i.due_date < today ? 'overdue' : i.status);
  const sum = (list) => list.reduce((n, i) => n + (Number(i.amount) || 0), 0);
  const unpaid = invoices.filter((i) => i.status === 'unpaid');
  const overdue = unpaid.filter((i) => i.due_date < today);
  const soon = unpaid.filter((i) => i.due_date >= today && i.due_date <= week);
  const month = today.slice(0, 7);
  const paidMonth = invoices.filter((i) => i.status === 'paid' && String(i.paid_at || '').slice(0, 7) === month);
  const kpi = (filter, tone, ico, label, list, sub) => `<button type="button" class="inv-kpi kpi-${tone}" data-kpi="${filter}">
      <span class="inv-kpi-ico">${icon(ico)}</span>
      <span class="inv-kpi-body"><span class="inv-kpi-label">${label}</span><span class="inv-kpi-value">${money(sum(list))}</span>
      <span class="inv-kpi-sub">${list.length} invoice${list.length === 1 ? '' : 's'}${sub ? ` · ${sub}` : ''}</span></span></button>`;
  const dueText = (i) => {
    if (i.status !== 'unpaid') return '';
    const n = days(i.due_date);
    if (n < 0) return `<div class="due-rel due-late">${-n} day${n === -1 ? '' : 's'} overdue</div>`;
    if (n === 0) return '<div class="due-rel due-soon">Due today</div>';
    return `<div class="due-rel ${n <= 7 ? 'due-soon' : ''}">in ${n} day${n === 1 ? '' : 's'}</div>`;
  };
  shell(ADMIN_TABS, '#/admin/invoices', `
    <div class="page-head">
      <div><h1>Invoices</h1><p class="muted">Renewal invoices are created automatically 7 days before each renewal. Create and edit any invoice here.</p></div>
      <a class="btn btn-primary" href="#/admin/invoice/new">+ New invoice</a>
    </div>
    <div class="stack">
    ${invoices.length ? `<div class="inv-kpis">
      ${kpi('unpaid', 'amber', 'receipt', 'Outstanding', unpaid)}
      ${kpi('overdue', 'red', 'alert', 'Overdue', overdue)}
      ${kpi('due7', 'blue', 'calendar', 'Due in 7 days', soon)}
      ${kpi('paid', 'green', 'check', 'Paid this month', paidMonth)}
    </div>` : ''}
    <div class="card">
      ${invoices.length ? filterBar('invoices', [
        { name: 'status', label: 'Status: any', options: [['unpaid', 'Unpaid (incl. overdue)'], ['overdue', 'Overdue'], ['due7', 'Due in the next 7 days'], ['paid', 'Paid'], ['void', 'Void']] },
        ...(isReseller() ? [] : [{ name: 'seller', label: 'Sold by: anyone', options: sellerOptions(invoices) }]),
        ...(seesResellerClients() && invoices.some((i) => i.reseller_id) ? [{ name: 'source', label: 'Clients: all', options: [['direct', 'Our clients'], ['reseller', 'Resellers\' clients'],
          ...[...new Set(invoices.filter((i) => i.reseller_id).map((i) => String(i.reseller_name || '')))].map((n) => [`r:${n.replace(/ /g, ' ')}`, `Reseller: ${n}`])] }] : []),
        { name: 'type', label: 'Mailbox type: any', options: (state.admin.pricing || []).filter((p) => invoices.some((i) => (i.inbox_types || []).includes(p.inbox_type))).map((p) => [p.inbox_type, p.label]) },
        { name: 'month', label: 'Issued: any month', options: [...new Set(invoices.map((i) => String(i.issue_date || i.created_at).slice(0, 7)))].sort().reverse().map((m) => [m, monthName(m)]) },
      ]) : ''}
      ${invoices.length ? `<div class="table-wrap"><table class="inv-table">
        <thead><tr><th>Invoice</th><th>Client</th><th>For</th><th>Due</th><th>Status</th><th class="num">Amount</th><th></th></tr></thead>
        <tbody>${invoices.map((i) => {
          const s = stOf(i);
          const in7 = i.status === 'unpaid' && i.due_date >= today && i.due_date <= week;
          const subs = subOrders(i);
          return `<tr class="inv-row inv-${s}" data-id="${i.id}" data-search="${searchText(`#${i.id}`, i.id, i.company, i.name, i.email, i.description, i.seller, ...(i.inbox_types || []).map((t) => ((state.admin.pricing || []).find((p) => p.inbox_type === t) || {}).label || t))}"
            data-status="${s === 'overdue' ? 'unpaid overdue' : s}${in7 ? ' due7' : ''}" data-seller="${esc(i.seller || '__none')}" data-source="${i.reseller_id ? `reseller r:${esc(String(i.reseller_name || '').replace(/ /g, ' '))}` : 'direct'}" data-amount="${Number(i.amount) || 0}" data-month="${String(i.issue_date || i.created_at).slice(0, 7)}" data-type="${esc((i.inbox_types || []).join(' '))}">
            <td><a class="inv-no" href="#/admin/invoice/${i.id}">#${i.id}</a><div class="muted small nowrap">${fmtDate(i.issue_date || i.created_at)}</div></td>
            <td>${clientCell({ company: i.company, name: i.name, email: i.email, seller: i.seller }, i.reseller_id && seesResellerClients() ? `<div class="cc-row">${icon('reseller')}<span>Reseller: <strong>${esc(i.reseller_name || '')}</strong></span></div>` : '')}${i.reseller_id && seesResellerClients() ? `<span class="inv-tag">${esc(i.reseller_name || 'Reseller')}</span>` : ''}</td>
            <td><div class="inv-desc" title="${esc(i.description)}">${esc(i.description)}</div></td>
            <td class="nowrap">${fmtDate(i.due_date)}${dueText(i)}</td>
            <td>${badge(s)}</td>
            <td class="num"><span class="inv-amt">${money(i.amount)}</span></td>
            <td><div class="row inv-actions">
              ${i.status === 'unpaid' ? `<button class="btn btn-sm btn-pay-quick" data-inv="${i.id}" data-status="paid">${icon('check')}Mark paid</button>` : ''}
              <a class="btn btn-sm" href="#/admin/invoice/${i.id}">${icon('eye')}View</a>
              ${moreMenu(`
                <a class="menu-item" href="#/admin/invoice/${i.id}/edit">${icon('settings')}Edit invoice</a>
                ${i.status === 'paid' ? `<button type="button" class="menu-item" data-inv="${i.id}" data-status="unpaid">${icon('refresh')}Mark unpaid</button>` : ''}
                ${i.status === 'void' ? `<button type="button" class="menu-item" data-inv="${i.id}" data-status="unpaid">${icon('refresh')}Restore as unpaid</button>` : ''}
                ${i.status !== 'void' ? `<div class="menu-sep"></div><button type="button" class="menu-item menu-danger" data-inv="${i.id}" data-status="void" data-order="${i.order_id || ''}">${icon('close')}Void invoice</button>` : ''}
                ${subs.length ? `<button type="button" class="menu-item menu-danger" data-cancel-inv="${i.id}">${icon('pause')}Cancel subscription</button>` : ''}`)}
            </div></td></tr>`;
        }).join('')}</tbody></table></div>` : '<div class="empty">No invoices yet. <a href="#/admin/invoice/new">Create one</a>.</div>'}
    </div>
    </div>`);

  document.querySelectorAll('[data-kpi]').forEach((b) => {
    b.onclick = () => {
      const sel = document.querySelector('[data-fb="invoices"] select[data-f="status"]');
      if (!sel) return;
      const on = sel.value === b.dataset.kpi;
      sel.value = on ? '' : b.dataset.kpi;
      document.querySelectorAll('[data-kpi]').forEach((x) => x.classList.toggle('on', !on && x === b));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    };
  });
  wireFilterBar('invoices');
  document.querySelectorAll('[data-cancel-inv]').forEach((b) => {
    b.onclick = () => {
      const inv = invoices.find((i) => String(i.id) === b.dataset.cancelInv);
      openCancelSubDialog({ orders: subOrders(inv), url: `${API()}/invoices/${inv.id}/cancel`, invoice: inv });
    };
  });
  document.querySelectorAll('[data-inv]').forEach((b) => {
    b.onclick = async () => {
      try { if (await setInvoiceStatus(b.dataset.inv, b.dataset.status, b.dataset.order)) reloadAdmin(); } catch (ex) { toast(ex.message); }
    };
  });
}

// ---- invoice editor (new + edit)

// A <select> with a search box: type to filter, arrows + Enter to pick. The
// select stays the source of truth (value + 'change' event), just hidden.
function searchSelect(sel, { placeholder = 'Choose…', search = 'Search…' } = {}) {
  sel.removeAttribute('required');
  sel.classList.add('ss-native');
  const box = document.createElement('div');
  box.className = 'ss';
  box.innerHTML = `<button type="button" class="ss-btn" aria-haspopup="listbox"><span class="ss-val"></span><span class="ss-chev">${icon('chevron')}</span></button>
    <div class="ss-pop" hidden><div class="ss-search">${icon('search')}<input type="search" placeholder="${esc(search)}" aria-label="${esc(search)}"></div><div class="ss-list" role="listbox"></div></div>`;
  sel.after(box);
  const btn = box.querySelector('.ss-btn');
  const pop = box.querySelector('.ss-pop');
  const input = box.querySelector('input');
  const list = box.querySelector('.ss-list');
  const opts = () => [...sel.options].filter((o) => o.value);
  const row = (o) => `${o.dataset.email ? personAvatar(o.dataset.name, o.dataset.email) : ''}<span class="ss-text"><span class="ss-name">${esc(o.dataset.name || o.textContent)}</span>${o.dataset.email ? `<span class="ss-sub">${esc(o.dataset.email)}</span>` : ''}</span>`;
  const show = () => {
    const o = sel.selectedOptions[0];
    box.querySelector('.ss-val').innerHTML = o && o.value ? row(o) : `<span class="ss-ph">${esc(placeholder)}</span>`;
  };
  let active = 0;
  let shown = [];
  const draw = () => {
    const words = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    shown = opts().filter((o) => {
      const hay = `${o.textContent} ${o.dataset.extra || ''}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    active = Math.max(0, Math.min(active, shown.length - 1));
    list.innerHTML = shown.length ? shown.map((o, i) => `<div class="ss-opt ${i === active ? 'on' : ''} ${o.value === sel.value ? 'picked' : ''}" role="option" data-i="${i}">${row(o)}${o.value === sel.value ? `<span class="ss-tick">${icon('check')}</span>` : ''}</div>`).join('')
      : '<div class="ss-none">No client matches that search</div>';
    const on = list.querySelector('.ss-opt.on');
    if (on) on.scrollIntoView({ block: 'nearest' });
  };
  const close = () => { pop.hidden = true; box.classList.remove('open'); };
  const open = () => {
    pop.hidden = false; box.classList.add('open');
    input.value = '';
    active = Math.max(0, opts().findIndex((o) => o.value === sel.value));
    draw(); input.focus();
  };
  const pick = (o) => {
    if (!o) return;
    sel.value = o.value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    show(); close(); btn.focus();
  };
  btn.onclick = () => (pop.hidden ? open() : close());
  input.oninput = () => { active = 0; draw(); };
  input.onkeydown = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, shown.length - 1); draw(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); draw(); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(shown[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); btn.focus(); }
  };
  list.onmousedown = (e) => { const el = e.target.closest('.ss-opt'); if (el) { e.preventDefault(); pick(shown[Number(el.dataset.i)]); } };
  const away = (e) => { if (!box.isConnected) return document.removeEventListener('mousedown', away); if (!box.contains(e.target)) close(); };
  document.addEventListener('mousedown', away);
  sel.addEventListener('change', show);
  show();
  return box;
}

function invoiceEditor(inv) {
  const { clients, orders, pricing, clientPricing, today } = state.admin;
  const isNew = !inv;
  const plus = (d, n) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
  const ed = {
    user_id: inv ? String(inv.user_id) : '',
    order_id: inv && inv.order_id ? String(inv.order_id) : '',
    issue_date: inv ? (inv.issue_date || String(inv.created_at).slice(0, 10)) : today,
    due_date: inv ? inv.due_date : plus(today, 1),
    discount: inv && inv.discount ? String(inv.discount) : '',
    notes: inv ? inv.notes || '' : '',
    status: inv && inv.status === 'paid' ? 'paid' : 'unpaid',
    paid_date: inv && inv.paid_at ? String(inv.paid_at).slice(0, 10) : today,
    items: inv ? inv.items.map((it) => ({ ...it, quantity: String(it.quantity), unit_price: String(it.unit_price) }))
      : [{ inbox_type: '', batch_name: '', description: '', quantity: '1', unit_price: '' }],
  };
  const clientOrders = () => orders.filter((o) => String(o.user_id) === ed.user_id);
  const priceFor = (type) => {
    const own = clientPricing.find((cp) => String(cp.user_id) === ed.user_id && cp.inbox_type === type);
    const std = pricing.find((p) => p.inbox_type === type);
    return own ? own.price_per_mailbox : std ? std.price_per_mailbox : '';
  };
  // A new invoice that creates batches bills mailbox lines (and "Other" lines
  // ticked Recurring) for the whole cycle: Yearly = 12 x the monthly price,
  // Custom = N x. One-off "Other" lines are charged as entered. The backend
  // divides this back to a monthly rate for the batch (createBatchesFromInvoice).
  const isCycleLine = (it) => Boolean((it.inbox_type && it.inbox_type !== 'other') || (it.inbox_type === 'other' && it.recurring === true));
  const batchMonths = () => {
    const box = isNew ? document.getElementById('e-batch-box') : null;
    const on = document.getElementById('e-batches');
    if (!box || !on || !on.checked) return 1;
    const v = (box.querySelector('[name=billing_cycle]') || {}).value || 'monthly';
    if (v === 'yearly') return 12;
    if (v === 'custom') return Math.max(1, Number(box.querySelector('[name=custom_months]').value) || 1);
    return 1;
  };
  const lineMonths = (it) => (isCycleLine(it) ? batchMonths() : 1);
  const lineTotal = (it) => (Number(it.quantity) || 0) * (Number(it.unit_price) || 0) * lineMonths(it);
  const typeOptions = (sel) => `<option value="" ${sel === '' ? 'selected' : ''}>—</option>` +
    pricing.map((p) => `<option value="${esc(p.inbox_type)}" ${sel === p.inbox_type ? 'selected' : ''}>${esc(p.label)}</option>`).join('') +
    `<option value="other" ${sel === 'other' ? 'selected' : ''}>Other</option>`;

  shell(ADMIN_TABS, '#/admin/invoices', `
    <div class="page-head">
      <div><h1>${isNew ? 'New invoice' : `Edit invoice #${inv.id}`}</h1><p class="muted">Add as many lines as you need. Every field is editable.</p></div>
      <a class="btn" href="${isNew ? '#/admin/invoices' : `#/admin/invoice/${inv.id}`}">Cancel</a>
    </div>
    <form id="inv-form" class="stack">
      <div class="card card-pad">
        <div class="grid-2">
          <div class="field"><label for="e-user">Client</label>
            <select id="e-user" required><option value="">Choose…</option>
              ${clients.filter((c) => !seesResellerClients() || !c.reseller_id || String(c.id) === ed.user_id).map((c) => `<option value="${c.id}" data-name="${esc(c.company || c.name || c.email)}" data-email="${esc(c.email)}" data-extra="${esc([c.name, c.company, c.seller].filter(Boolean).join(' '))}" ${String(c.id) === ed.user_id ? 'selected' : ''}>${esc(c.company || c.name || c.email)} (${esc(c.email)})</option>`).join('')}</select></div>
          <div class="field"><label for="e-order">Linked batch (optional)</label><select id="e-order"></select>
            <div class="hint">Choosing a batch adds a line for it. <a id="e-batch-link" href="#" hidden>Edit batch details (domains, usernames) →</a></div></div>
        </div>
        <div class="grid-2">
          <div class="field"><label for="e-issue">Issue date</label><input id="e-issue" type="date" required value="${esc(ed.issue_date)}"></div>
          <div class="field"><label for="e-due">Due date</label><input id="e-due" type="date" required value="${esc(ed.due_date)}"></div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>Invoice lines</h2><button type="button" class="btn btn-sm" id="add-line">+ Add line</button></div>
        <div class="table-wrap"><table class="lines">
          <thead><tr><th style="min-width:170px">Mailbox type</th><th style="min-width:150px">Batch name</th><th style="min-width:200px">Description</th><th class="num" style="width:90px">Qty</th><th class="num" style="width:120px">Unit price ($)</th><th class="num" style="width:110px">Amount</th><th style="width:44px"></th></tr></thead>
          <tbody id="lines"></tbody>
        </table></div>
        <datalist id="batch-names"></datalist>
        <div class="totals">
          <div><span>Subtotal</span><span id="t-sub"></span></div>
          <div><label for="e-discount">Discount ($)</label><input id="e-discount" type="number" step="0.01" min="0" value="${esc(ed.discount)}" placeholder="0.00"></div>
          <div class="grand"><span>Total</span><span id="t-total"></span></div>
          <div id="t-cycle" class="muted small" style="text-align:right"></div>
        </div>
      </div>

      <div class="card card-pad">
        <div class="field"><label for="e-notes">Notes (shown on the invoice)</label><textarea id="e-notes" style="font-family:inherit;min-height:80px" placeholder="e.g. Payment terms, bank details, thank-you note">${esc(ed.notes)}</textarea></div>
        <div class="grid-2">
          <div class="field"><label for="e-status">Payment status</label><select id="e-status">
            <option value="unpaid" ${ed.status === 'unpaid' ? 'selected' : ''}>Unpaid</option><option value="paid" ${ed.status === 'paid' ? 'selected' : ''}>Paid</option></select>
            <div class="hint">Use Paid to record an invoice that's already been collected, e.g. past billing.</div></div>
          <div class="field" id="e-paid-wrap" ${ed.status === 'paid' ? '' : 'hidden'}><label for="e-paid">Paid on</label><input id="e-paid" type="date" value="${esc(ed.paid_date)}"></div>
        </div>
        ${!isNew && inv.status !== 'paid' ? `<label class="check" id="e-thank-wrap" hidden><input type="checkbox" id="e-thank" checked> Email the client a "Payment received, thank you" note</label>` : ''}
        ${isNew ? `<div class="batch-opt" id="e-batch-box">
          <label class="check"><input type="checkbox" id="e-batches" checked> <strong>Add the mailbox lines (and Other lines ticked Recurring) to the client's dashboard as active batches</strong></label>
          <div class="hint" style="margin:4px 0 10px 24px">Use this when the invoice is for mailboxes the client doesn't have as a batch yet. They renew from the issue date. Untick for one-off charges, or link an existing batch above instead.</div>
          <div style="margin-left:24px;max-width:420px">${cycleFields(1)}</div>
        </div>` : ''}
      </div>

      <div class="row" style="justify-content:flex-end;align-items:center">
        <span class="muted small">Save keeps it in the portal only. Save &amp; send also emails the invoice to the client.</span>
        <button class="btn" type="submit" value="save">${isNew ? 'Save invoice' : 'Save changes'}</button>
        <button class="btn btn-primary" type="submit" value="send">Save &amp; send to client</button>
      </div>
      <div class="error" id="e-error"></div>
    </form>`);

  const $ = (id) => document.getElementById(id);
  const recalc = () => {
    const sub = ed.items.reduce((t, it) => t + lineTotal(it), 0);
    $('t-sub').textContent = money(sub);
    $('t-total').textContent = money(Math.max(0, sub - (Number(ed.discount) || 0)));
    document.querySelectorAll('[data-total]').forEach((td) => { td.textContent = money(lineTotal(ed.items[td.dataset.total])); });
    const m = batchMonths();
    const note = $('t-cycle');
    if (note) note.textContent = m > 1 && ed.items.some(isCycleLine)
      ? `Mailbox lines billed for the whole cycle (× ${m} months at the monthly price).` : '';
  };
  const fillBatches = () => {
    const list = clientOrders();
    $('e-order').innerHTML = '<option value="">None</option>' + list.map((o) => `<option value="${o.id}" ${String(o.id) === ed.order_id ? 'selected' : ''}>Batch #${o.id}: ${esc(o.inbox_label)} × ${o.quantity}</option>`).join('');
    $('batch-names').innerHTML = list.map((o) => `<option value="Batch #${o.id}">`).join('');
  };
  const renderLines = () => {
    $('lines').innerHTML = ed.items.map((it, i) => `<tr>
      <td><select data-i="${i}" data-k="inbox_type">${typeOptions(it.inbox_type)}</select>
        ${it.inbox_type === 'other' ? `<label class="check small recurring-tick" title="Recurring lines become their own batch on the client's dashboard and renew with it"><input type="checkbox" data-i="${i}" data-k="recurring" ${it.recurring ? 'checked' : ''}> Recurring</label>` : ''}</td>
      <td><input data-i="${i}" data-k="batch_name" list="batch-names" value="${esc(it.batch_name)}" placeholder="e.g. Batch #12"></td>
      <td><input data-i="${i}" data-k="description" value="${esc(it.description)}" placeholder="e.g. Monthly mailboxes"></td>
      <td><input data-i="${i}" data-k="quantity" type="number" step="0.01" min="0.01" required value="${esc(it.quantity)}" class="num"></td>
      <td><input data-i="${i}" data-k="unit_price" type="number" step="0.01" min="0" required value="${esc(it.unit_price)}" class="num"></td>
      <td class="num" data-total="${i}"></td>
      <td><button type="button" class="btn btn-sm btn-ghost" data-remove="${i}" ${ed.items.length === 1 ? 'disabled' : ''} aria-label="Remove line">${icon('close')}</button></td>
    </tr>`).join('');
    $('lines').querySelectorAll('[data-k]').forEach((el) => {
      const handler = () => {
        const it = ed.items[el.dataset.i];
        it[el.dataset.k] = el.type === 'checkbox' ? el.checked : el.value;
        // Picking a mailbox type fills in this client's price if none is set yet.
        if (el.dataset.k === 'inbox_type' && it.unit_price === '' && el.value && el.value !== 'other') {
          it.unit_price = String(priceFor(el.value));
          el.closest('tr').querySelector('[data-k="unit_price"]').value = it.unit_price;
        }
        // Switching to/from "Other" shows or hides its Recurring tick.
        if (el.dataset.k === 'inbox_type') { if (el.value !== 'other') it.recurring = false; renderLines(); return; }
        recalc();
      };
      el.addEventListener(el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input', handler);
    });
    $('lines').querySelectorAll('[data-remove]').forEach((b) => {
      b.onclick = () => { ed.items.splice(Number(b.dataset.remove), 1); renderLines(); };
    });
    recalc();
  };

  fillBatches();
  renderLines();
  searchSelect($('e-user'), { placeholder: 'Choose a client…', search: 'Search name, company or email…' });
  $('e-user').onchange = (e) => {
    ed.user_id = e.target.value; ed.order_id = '';
    ed.items.forEach((it) => { if (it.inbox_type && it.inbox_type !== 'other') it.unit_price = String(priceFor(it.inbox_type)); });
    fillBatches(); renderLines();
  };
  const syncBatchLink = () => {
    const a = $('e-batch-link');
    a.hidden = !ed.order_id;
    a.href = `#/admin/orders/${ed.order_id}`;
  };
  syncBatchLink();
  $('e-order').addEventListener('change', syncBatchLink);
  $('e-order').onchange = (e) => {
    ed.order_id = e.target.value;
    syncBatchLink();
    const o = orders.find((x) => String(x.id) === ed.order_id);
    if (!o) return;
    const line = { inbox_type: o.inbox_type, batch_name: `Batch #${o.id}`, description: `${o.inbox_label} mailboxes`, quantity: String(o.quantity), unit_price: String(o.price_per_mailbox) };
    const blank = ed.items.length === 1 && !ed.items[0].inbox_type && !ed.items[0].batch_name && !ed.items[0].description && !ed.items[0].unit_price;
    if (blank) ed.items[0] = line; else ed.items.push(line);
    renderLines();
  };
  $('add-line').onclick = () => {
    ed.items.push({ inbox_type: '', batch_name: '', description: '', quantity: '1', unit_price: '' });
    renderLines();
    $('lines').querySelector('tr:last-child select').focus();
  };
  // The due date defaults to 1 day after the issue date and follows it, until
  // the user sets a due date of their own.
  let dueTouched = Boolean(inv);
  $('e-issue').oninput = (e) => {
    ed.issue_date = e.target.value;
    if (!dueTouched && ed.issue_date) { ed.due_date = plus(ed.issue_date, 1); $('e-due').value = ed.due_date; }
  };
  $('e-due').oninput = (e) => { ed.due_date = e.target.value; dueTouched = true; };
  $('e-discount').oninput = (e) => { ed.discount = e.target.value; recalc(); };
  $('e-notes').oninput = (e) => { ed.notes = e.target.value; };
  $('e-status').onchange = (e) => {
    $('e-paid-wrap').hidden = e.target.value !== 'paid';
    if ($('e-thank-wrap')) $('e-thank-wrap').hidden = e.target.value !== 'paid';
  };
  if (isNew) {
    wireCycleFields($('e-batch-box'));
    const syncBatchBox = () => { $('e-batch-box').hidden = Boolean(ed.order_id); };
    $('e-order').addEventListener('change', syncBatchBox);
    $('e-user').addEventListener('change', syncBatchBox);
    syncBatchBox();
    // Changing the cycle (or whether batches are created) re-prices mailbox lines.
    const box = $('e-batch-box');
    box.querySelector('[name=billing_cycle]').addEventListener('change', recalc);
    box.querySelector('[name=custom_months]').addEventListener('input', recalc);
    $('e-batches').addEventListener('change', recalc);
    $('e-order').addEventListener('change', recalc);
    recalc();
  }

  $('inv-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    // Which button: "Save" or "Save & send to client".
    const sendIt = e.submitter && e.submitter.value === 'send';
    const btns = [...e.target.querySelectorAll('[type=submit]')];
    btns.forEach((b) => { b.disabled = true; });
    $('e-error').textContent = '';
    const body = {
      user_id: ed.user_id, order_id: ed.order_id || null, issue_date: ed.issue_date, due_date: ed.due_date,
      discount: ed.discount || 0, notes: ed.notes, notify: false,
      // Mailbox / recurring lines are sent at the whole-cycle price (× months);
      // the backend divides this back to the monthly rate for the batch.
      items: ed.items.map((it) => { const m = lineMonths(it); return m > 1 ? { ...it, unit_price: Math.round((Number(it.unit_price) || 0) * m * 100) / 100 } : it; }),
      status: $('e-status').value, paid_date: $('e-paid').value, thank: $('e-thank') ? $('e-thank').checked : false,
      ...(isNew && !ed.order_id && $('e-batches').checked ? {
        create_batches: true,
        billing_cycle: $('e-batch-box').querySelector('[name=billing_cycle]').value,
        custom_months: $('e-batch-box').querySelector('[name=custom_months]').value,
      } : {}),
    };
    try {
      const r = isNew ? await api('POST', `${API()}/invoices`, body) : await api('PUT', `${API()}/invoices/${inv.id}`, body);
      if (isNew) clearFilters('invoices');
      const id = isNew ? r.id : inv.id;
      let msg = isNew ? `Invoice #${id} created${r.batchIds && r.batchIds.length ? ` and ${r.batchIds.length} batch${r.batchIds.length === 1 ? '' : 'es'} added to the dashboard` : ''}` : `Invoice #${id} saved${r.thanked ? ` · thank-you email sent to ${r.thanked}` : ''}${(r.resized || []).map((c) => ` · batch #${c.id} updated to ${c.to} mailboxes`).join('')}`;
      if (sendIt) {
        try {
          const sent = await api('POST', `${API()}/invoices/${id}/send`);
          msg += ` · emailed to ${sent.to}`;
        } catch (ex) {
          msg += ` · but the email failed: ${ex.message}`;
        }
      }
      toast(msg);
      go(`#/admin/invoice/${id}`);
    } catch (ex) {
      $('e-error').textContent = ex.message;
      btns.forEach((b) => { b.disabled = false; });
    }
  });
}

// ---- invoice page (admin + client), printable

// The active subscriptions an invoice belongs to: its batch, plus batches
// made from its recurring lines.
const subOrders = (inv) => ((state.admin && state.admin.orders) || [])
  .filter((o) => o.status !== 'cancelled' && (o.id === inv.order_id || o.from_invoice_id === inv.id));

// Send / urgent reminder: To is the client; CC and BCC are optional and can be
// remembered for the client so they're filled in next time.
function openSendInvoice(inv, urgent) {
  const saved = Boolean(inv.invoice_cc || inv.invoice_bcc);
  const dlg = modalShell(urgent ? `Urgent reminder for invoice #${inv.id}` : `Email invoice #${inv.id}`, `
    ${urgent ? `<div class="send-alert">${icon('alert')}<span>A <strong>critical alert</strong>: invoice #${inv.id} (${money(inv.amount)}) is unpaid and the mailboxes will be deactivated in a few hours unless they pay now. It includes the invoice and Pay buttons.</span></div>`
      : `<p class="muted small" style="margin-top:0">Includes every line, the total, the due date and your notes (payment details).</p>`}
    <div class="send-to"><span class="send-k">To</span>${personAvatar(inv.company || inv.name || inv.email, inv.email)}<span class="send-who"><strong>${esc(inv.company || inv.name || inv.email)}</strong><span class="muted small">${esc(inv.email)}</span></span><span class="send-amt">${money(inv.amount)}</span></div>
    <div class="field"><label for="snd-cc">CC <span class="muted small">(optional)</span></label>
      <input id="snd-cc" name="cc" placeholder="e.g. accounts@client.com, boss@client.com" value="${esc(inv.invoice_cc || '')}" autocomplete="off"></div>
    <div class="field"><label for="snd-bcc">BCC <span class="muted small">(optional, hidden from the others)</span></label>
      <input id="snd-bcc" name="bcc" placeholder="e.g. you@mithmill.com" value="${esc(inv.invoice_bcc || '')}" autocomplete="off">
      <div class="hint">Separate several addresses with commas.</div></div>
    ${urgent ? `<div class="field"><label for="snd-hours">Mailboxes expire in (hours)</label><input id="snd-hours" name="hours" type="number" min="1" max="72" value="3" style="max-width:140px"></div>` : ''}
    <label class="check" style="margin-bottom:16px"><input type="checkbox" name="remember" ${saved ? 'checked' : ''}> Remember CC and BCC for ${esc(inv.company || inv.name || 'this client')}</label>
    <div class="row"><button type="submit" class="btn ${urgent ? 'btn-danger-solid' : 'btn-primary'}">${icon(urgent ? 'alert' : 'send')}${urgent ? 'Send urgent reminder' : inv.sent_at ? 'Send again' : 'Send invoice'}</button><button type="button" class="btn" data-close2>Cancel</button></div>`);
  dlg.classList.add('send-dlg');
  dlg.querySelector('[data-close2]').onclick = () => dlg.close();
  const f = dlg.querySelector('form');
  f.onsubmit = async (e) => {
    e.preventDefault();
    const btn = f.querySelector('button[type=submit]');
    // Ticked: save these; unticked after a save: forget them.
    const body = { cc: f.cc.value, bcc: f.bcc.value, remember: f.remember.checked, forget: saved && !f.remember.checked };
    if (urgent) {
      const hours = Number(f.hours.value);
      if (!(hours >= 1 && hours <= 72)) { f.querySelector('.error').textContent = 'Enter a number of hours between 1 and 72'; return; }
      Object.assign(body, { urgent: true, hours });
    }
    btn.disabled = true;
    try {
      const r = await api('POST', `${API()}/invoices/${inv.id}/send`, body);
      dlg.close();
      const extra = [r.cc && r.cc.length ? `CC ${r.cc.length}` : '', r.bcc && r.bcc.length ? `BCC ${r.bcc.length}` : ''].filter(Boolean).join(', ');
      toast(`${urgent ? 'Urgent reminder' : `Invoice #${inv.id}`} sent to ${r.to}${extra ? ` (${extra})` : ''}`);
      route();
    } catch (ex) { f.querySelector('.error').textContent = ex.message; btn.disabled = false; }
  };
  f.addEventListener('input', () => { f.querySelector('.error').textContent = ''; });
  setTimeout(() => dlg.querySelector('#snd-cc').focus(), 30);
}

function renderInvoiceView(inv, isAdmin) {
  const today = isAdmin ? state.admin.today : state.dash.today;
  const status = inv.status === 'unpaid' && inv.due_date < today ? 'overdue' : inv.status;
  const subtotal = inv.items.reduce((t, it) => t + it.quantity * it.unit_price, 0);
  const qty = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2));
  const back = isAdmin ? '#/admin/invoices' : '#/billing';

  shell(isAdmin ? ADMIN_TABS : CLIENT_TABS, isAdmin ? '#/admin/invoices' : '#/billing', `
    <div class="page-head no-print">
      <a class="btn" href="${back}">${icon('up').replace('class="ico"', 'class="ico" style="transform:rotate(-90deg)"')}Back</a>
      <div class="row inv-toolbar">
        ${isAdmin && inv.status === 'unpaid' ? `<button class="btn btn-pay-quick" data-set="paid">${icon('check')}Mark paid</button>` : ''}
        ${isAdmin && inv.status !== 'void' ? `<button class="btn" id="send-inv" title="${inv.sent_at ? `Last sent ${esc(fmtDate(inv.sent_at))}` : 'Not sent yet'}">${icon('send')}${inv.sent_at ? 'Send again' : 'Send invoice'}</button>` : ''}
        <button class="btn btn-primary" id="print">${icon('download')}Print / Save PDF</button>
        ${isAdmin ? moreMenu(`
          <a class="menu-item" href="#/admin/invoice/${inv.id}/edit">${icon('settings')}Edit invoice</a>
          ${inv.order_id && !(seesResellerClients() && inv.resellerName) ? `<a class="menu-item" href="#/admin/orders/${inv.order_id}">${icon('orders')}Batch #${inv.order_id}: domains &amp; details</a>` : ''}
          ${inv.status === 'unpaid' ? `<button type="button" class="menu-item" id="send-urgent" title="${inv.urgent_sent_at ? `Last sent ${esc(fmtDate(inv.urgent_sent_at))}` : 'Critical alert: mailboxes expire in a few hours'}">${icon('alert')}Urgent reminder</button>` : ''}
          ${inv.status !== 'unpaid' ? `<button type="button" class="menu-item" data-set="unpaid">${icon('refresh')}Mark unpaid</button>` : ''}
          ${inv.status !== 'void' || subOrders(inv).length ? '<div class="menu-sep"></div>' : ''}
          ${inv.status !== 'void' ? `<button type="button" class="menu-item menu-danger" data-set="void">${icon('close')}Void invoice</button>` : ''}
          ${subOrders(inv).length ? `<button type="button" class="menu-item menu-danger" id="cancel-sub">${icon('pause')}Cancel subscription</button>` : ''}`) : ''}
      </div>
    </div>
    ${isAdmin && (inv.sent_at || inv.seller || inv.urgent_sent_at || (seesResellerClients() && inv.resellerName)) ? `<p class="muted small no-print" style="margin:0 0 12px">${[seesResellerClients() && inv.resellerName ? `Reseller client of <strong>${esc(inv.resellerName)}</strong>` : '', inv.seller ? `Sold by <strong>${esc(inv.seller)}</strong> (the client's; only admins see this)` : '', inv.sent_at ? `Emailed to ${esc(inv.email)} on ${fmtDate(inv.sent_at)}` : '', inv.urgent_sent_at ? `Urgent reminder sent ${fmtDate(inv.urgent_sent_at)}` : ''].filter(Boolean).join(' · ')}.</p>` : ''}
    <article class="invoice-sheet">
      <header class="inv-top">
        ${inv.brand ? (inv.brand.logo ? `<img src="${esc(inv.brand.logo)}" alt="${esc(inv.brand.name)}" class="inv-logo">` : `<div class="inv-brand">${esc(inv.brand.name)}</div>`)
          : '<img src="logo-full.png" alt="MithMill" class="inv-logo">'}
        <div class="inv-title"><div class="inv-word">INVOICE</div><div class="inv-num">#${inv.id}</div>${badge(status)}</div>
      </header>
      <section class="inv-meta">
        <div><div class="inv-label">Billed to</div><strong>${esc(inv.company || inv.name)}</strong>${inv.company && inv.name ? `<div>${esc(inv.name)}</div>` : ''}<div>${esc(inv.email)}</div></div>
        <div><div class="inv-label">Payable to</div>${inv.brand && !inv.brand.mixxbee ? `<strong>${esc(inv.brand.name)}</strong>` : `<strong>Mixxbee LLC</strong><div>on behalf of ${esc(inv.brand ? inv.brand.name : 'Mithmill')}</div>`}</div>
        <div class="inv-dates">
          <div><span class="inv-label">Issue date</span><span>${fmtDate(inv.issue_date || inv.created_at)}</span></div>
          <div><span class="inv-label">Due date</span><span>${fmtDate(inv.due_date)}</span></div>
          ${inv.paid_at ? `<div><span class="inv-label">Paid on</span><span>${fmtDate(inv.paid_at)}</span></div>` : ''}
        </div>
      </section>
      <div class="table-wrap"><table class="inv-items">
        <thead><tr><th>Mailbox type</th><th>Batch</th><th>Description</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">Amount</th></tr></thead>
        <tbody>${inv.items.map((it) => `<tr>
          <td>${typeLabel(it.inbox_type, inv.pricing) ? typeChip(it.inbox_type, typeLabel(it.inbox_type, inv.pricing)) : '—'}</td><td>${esc(it.batch_name) || '—'}</td><td>${esc(it.description)}</td>
          <td class="num">${qty(it.quantity)}</td><td class="num">${money(it.unit_price)}</td><td class="num">${money(it.quantity * it.unit_price)}</td></tr>`).join('')}</tbody>
      </table></div>
      <div class="totals inv-totals">
        <div><span>Subtotal</span><span>${money(subtotal)}</span></div>
        ${inv.discount ? `<div><span>Discount</span><span>−${money(inv.discount)}</span></div>` : ''}
        <div class="grand"><span>Total due</span><span>${money(inv.amount)}</span></div>
      </div>
      ${isAdmin && !inv.order_id && inv.items.some((it) => (it.inbox_type && it.inbox_type !== 'other') || (it.inbox_type === 'other' && it.recurring)) ? `<div class="note no-print" id="to-batch">
        <span class="note-icon">${icon('alert')}</span>
        <div style="flex:1"><strong>These mailboxes aren't on the client's dashboard.</strong> This invoice isn't linked to a batch, so the client's active mailboxes and billing don't include it.
          <div class="row" style="margin-top:10px;align-items:flex-end">
            <div style="min-width:260px">${cycleFields(1)}</div>
            <button class="btn btn-primary" id="make-batch" style="margin-bottom:16px">Add as active batch</button>
          </div></div></div>` : ''}
      ${inv.payLinks && inv.payLinks.length ? `<section class="inv-pay no-print">${inv.payLinks.map((l) => `${l.hint ? `<div class="pay-hint">${esc(l.hint)}</div>` : ''}<a class="btn btn-primary btn-pay" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join('')}
        <div class="muted small">After paying, send us the payment screenshot by replying to the invoice email or in your WhatsApp or Slack group with us.</div></section>` : ''}
      ${inv.notes ? `<section class="inv-notes"><div class="inv-label">Notes</div><div>${linkify(esc(inv.notes))}</div></section>` : ''}
      ${inv.brand && !inv.brand.mixxbee ? (inv.paymentNote ? `<div class="note"><span class="note-icon">${icon('info')}</span><div><strong>Payment details:</strong><div>${linkify(esc(inv.paymentNote)).replace(/\n/g, '<br>')}</div></div></div>` : '')
        : `<div class="note"><span class="note-icon">${icon('info')}</span><div><strong>Payment notice:</strong> ${esc(inv.paymentNote)}</div></div>`}
      ${inv.brand && !inv.brand.mixxbee ? '' : `<div class="inv-powered"><span>Payments powered by</span><img src="mixxbee-logo.png" alt="Mixxbee"></div>`}
    </article>`);

  document.getElementById('print').onclick = () => window.print();
  const cx = document.getElementById('cancel-sub');
  if (cx) cx.onclick = () => openCancelSubDialog({ orders: subOrders(inv), url: `${API()}/invoices/${inv.id}/cancel`, invoice: inv });
  const send = document.getElementById('send-inv');
  if (send) send.onclick = () => openSendInvoice(inv, false);
  const urgentBtn = document.getElementById('send-urgent');
  if (urgentBtn) urgentBtn.onclick = () => openSendInvoice(inv, true);
  const mk = document.getElementById('make-batch');
  if (mk) {
    wireCycleFields(document.getElementById('to-batch'));
    mk.onclick = async () => {
      const box = document.getElementById('to-batch');
      mk.disabled = true;
      try {
        const r = await api('POST', `${API()}/invoices/${inv.id}/batches`, {
          billing_cycle: box.querySelector('[name=billing_cycle]').value, custom_months: box.querySelector('[name=custom_months]').value,
        });
        toast(`Added ${r.batchIds.length} active batch${r.batchIds.length === 1 ? '' : 'es'} to the client's dashboard`);
        route();
      } catch (ex) { toast(ex.message); mk.disabled = false; }
    };
  }
  document.querySelectorAll('[data-set]').forEach((b) => {
    b.onclick = async () => {
      try { if (await setInvoiceStatus(inv.id, b.dataset.set, inv.order_id)) route(); } catch (ex) { toast(ex.message); }
    };
  });
}

function renderMyWatch({ people }) {
  const roleName = { client: 'Client', reseller: 'Reseller', staff: 'Team member', affiliate: 'Affiliate' };
  shell(ADMIN_TABS, '#/admin/watch', `
    <div class="page-head"><div><h1>Portals I can view</h1><p class="muted">Open someone's portal to see it the way they do. It's <strong>view only</strong>: nothing can be changed, and the owner can see each visit in the activity log.</p></div></div>
    <div class="card">${people.length ? `<div class="table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Type</th><th></th></tr></thead><tbody>
      ${people.map((u) => `<tr><td>${esc(u.company || u.name || '—')}</td><td>${esc(u.email)}</td><td>${roleName[u.role] || esc(u.role)}</td><td style="text-align:right">${watchBtn(u.id)}</td></tr>`).join('')}
    </tbody></table></div>` : '<div class="empty">The owner hasn\'t picked any portals for you yet.</div>'}</div>`);
}

// Website leads: Christmas deal requests, affiliate applications and other forms on mithmill.com.
const LEAD_LABELS = { inbox_type: 'Inbox type', inboxes: 'Inboxes', deal_price: 'Deal price', monthly_total: 'Monthly total', regular_price: 'Regular price', exclusive_discount: 'Exclusive (500+)',
  company: 'Company', website: 'Website', country: 'Country', type: 'Type', promotion: 'How they will promote', expected_referrals: 'Referrals / month', payout_preference: 'Payout preference' };
let leadFilter = 'all';
function renderLeads({ leads, kinds, statuses }) {
  const counts = leads.reduce((m, l) => ({ ...m, [l.kind]: (m[l.kind] || 0) + 1 }), {});
  const fresh = leads.filter((l) => l.status === 'new').length;
  const shown = leads.filter((l) => leadFilter === 'all' || l.kind === leadFilter);
  const details = (d) => Object.entries(d || {}).map(([k, v]) => `<div><span class="muted small">${esc(LEAD_LABELS[k] || k.replace(/_/g, ' '))}:</span> ${esc(v)}</div>`).join('');
  const sel = (l) => `<select data-lead-status="${l.id}" aria-label="Status for ${esc(l.email)}">${statuses.map((st) => `<option value="${st}"${st === l.status ? ' selected' : ''}>${st[0].toUpperCase() + st.slice(1)}</option>`).join('')}</select>`;
  const tabs = [['all', `All (${leads.length})`], ...Object.entries(kinds).filter(([k]) => counts[k]).map(([k, v]) => [k, `${v} (${counts[k]})`])];
  shell(ADMIN_TABS, '#/admin/leads', `
    <div class="page-head"><div><h1>Website leads</h1><p class="muted">Everyone who sent a form on mithmill.com: Christmas deal requests, affiliate applications and more. ${fresh ? `<strong>${fresh} new</strong>.` : ''}</p></div>
      <div><a class="btn" href="/api/admin/leads.csv">${icon('download')}Download CSV</a></div></div>
    <div class="card">
      <div class="seg" role="tablist" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px">${tabs.map(([k, label]) => `<button type="button" class="btn btn-sm${k === leadFilter ? ' btn-primary' : ''}" data-lead-filter="${k}">${esc(label)}</button>`).join('')}</div>
      ${shown.length ? `<div class="table-wrap"><table><thead><tr><th>When</th><th>Form</th><th>Email</th><th>Details</th><th>Status</th><th></th></tr></thead><tbody>
      ${shown.map((l) => `<tr${l.status === 'new' ? ' style="font-weight:600"' : ''}>
        <td style="white-space:nowrap">${esc(fmtWhen(l.created_at))}${l.country ? `<div class="muted small">${esc(l.country)}</div>` : ''}</td>
        <td>${esc(kinds[l.kind] || l.kind)}</td>
        <td><a href="mailto:${esc(l.email)}">${esc(l.email)}</a>${l.name ? `<div class="muted small">${esc(l.name)}</div>` : ''}</td>
        <td class="small" style="font-weight:400">${details(l.data)}</td>
        <td>${sel(l)}</td>
        <td style="text-align:right;white-space:nowrap"><button type="button" class="btn btn-sm" data-lead-followup="${l.id}" aria-label="Send follow-up to ${esc(l.email)}">${icon('send')}Follow up</button>
          <button type="button" class="btn btn-sm" data-lead-del="${l.id}" aria-label="Delete lead ${esc(l.email)}">Delete</button></td>
      </tr>`).join('')}
      </tbody></table></div>` : '<div class="empty">No leads yet. They appear here as soon as someone sends a form on mithmill.com.</div>'}
    </div>`);
  const reload = async () => renderLeads(await api('GET', '/api/admin/leads'));
  document.querySelectorAll('[data-lead-filter]').forEach((b) => { b.onclick = () => { leadFilter = b.dataset.leadFilter; renderLeads({ leads, kinds, statuses }); }; });
  document.querySelectorAll('[data-lead-status]').forEach((c) => {
    c.onchange = async () => { await api('PATCH', `/api/admin/leads/${c.dataset.leadStatus}`, { status: c.value }); toast('Status saved'); await reload(); };
  });
  document.querySelectorAll('[data-lead-followup]').forEach((b) => {
    b.onclick = async () => {
      const l = leads.find((x) => String(x.id) === b.dataset.leadFollowup);
      if (!l || !confirm(`Send a follow-up email to ${l.email}?`)) return;
      b.disabled = true;
      try { await api('POST', `/api/admin/leads/${b.dataset.leadFollowup}/followup`); toast('Follow-up email sent'); await reload(); }
      catch (err) { b.disabled = false; toast(err.message || 'Could not send the email', 'error'); }
    };
  });
  document.querySelectorAll('[data-lead-del]').forEach((b) => {
    b.onclick = async () => { if (!confirm('Delete this lead?')) return; await api('DELETE', `/api/admin/leads/${b.dataset.leadDel}`); toast('Lead deleted'); await reload(); };
  });
}

function renderTeam(team) {
  const { members, invites, log, perms: PERM_LIST = {}, watchable = [] } = team;
  const permCell = (m) => `<button type="button" class="btn btn-sm" data-perms="${m.id}" aria-label="Permissions for ${esc(m.email)}">${icon('shield')}${(m.perms || []).length ? `${m.perms.length} extra` : 'Custom'}</button>`;
  const ago = (ts) => new Date(ts).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const verb = { added: 'added', edited: 'edited', deleted: 'deleted', invited: 'sent an invite:', revoked: 'revoked', cancelled: 'cancelled', sent: 'emailed', watched: 'opened the dashboard of' };
  const changeList = (changes, action) => (changes.length ? `<ul class="changes">${changes.map((c) => {
    const pre = (v) => (/\n/.test(v) || v.length > 80 ? `<pre>${esc(v)}</pre>` : `<span>${esc(v)}</span>`);
    if (action === 'added' || action === 'invited') return `<li><strong>${esc(c.field)}:</strong> ${pre(c.to)}</li>`;
    if (action === 'deleted' || action === 'revoked') return `<li><strong>${esc(c.field)}:</strong> <del>${pre(c.from)}</del></li>`;
    return `<li><strong>${esc(c.field)}:</strong> ${c.from ? `<del>${pre(c.from)}</del>` : '<span class="muted">(empty)</span>'} → ${c.to ? `<ins>${pre(c.to)}</ins>` : '<span class="muted">(empty)</span>'}</li>`;
  }).join('')}</ul>` : '<span class="muted small">No field changes</span>');

  shell(ADMIN_TABS, '#/admin/team', `
    <div class="page-head"><div><h1>Team</h1><p class="muted">Team members can add clients, send invites and manage orders, batches and invoices. Separated members only see the clients they added. Use <strong>Permissions</strong> to give one member extra access, like resellers' invoices or Analytics. Only you can manage the team.</p></div></div>
    <div class="stack">
      <form class="card card-pad" id="team-form">
        <h2 style="margin-bottom:14px">Add a team member</h2>
        <div class="grid-2">
          <div class="field"><label for="t-email">Email</label><input id="t-email" name="email" type="email" required></div>
          <div class="field"><label for="t-name">Name</label><input id="t-name" name="name" placeholder="Shown in the activity log and emails"></div>
        </div>
        <label class="sep-toggle"><span class="switch"><input type="checkbox" name="separated"><span></span></span>
          <span><strong>Separated</strong><span class="muted small">They only see the clients they add themselves, with those clients' batches and invoices. Other clients stay hidden.</span></span></label>
        ${vpnToggle()}
        <div class="row"><button class="btn btn-primary" type="submit">Send team invite</button><span class="muted small">They set their own password from the invite link.</span></div>
        <div class="error"></div>
        <div id="team-link"></div>
      </form>

      <div class="card">
        <div class="card-head"><h2>Members</h2></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th title="Separated members only see the clients they added">Separated</th><th title="Can use Active domains (they only see the domains they add)">Active domains</th><th title="Extra access for this member">Permissions</th><th>Account</th><th>Added</th><th></th></tr></thead>
          <tbody>${members.map((m) => `<tr>
            <td>${esc(m.name || '—')}</td><td>${esc(m.email)}</td>
            <td>${m.role === 'admin' ? '<span class="badge b-in_progress">Owner</span>' : 'Team member'}</td>
            <td>${m.role === 'staff' ? `<label class="switch" title="Only sees the clients they added"><input type="checkbox" data-separate="${m.id}" aria-label="Separated: ${esc(m.email)}" ${m.separated ? 'checked' : ''}><span></span></label>` : '<span class="muted small">Sees all</span>'}</td>
            <td>${m.role === 'staff' ? `<label class="switch" title="Can use Active domains (only the domains they add)"><input type="checkbox" data-domains-access="${m.id}" aria-label="Active domains: ${esc(m.email)}" ${m.domains_access ? 'checked' : ''}><span></span></label>` : '<span class="muted small">All</span>'}</td>
            <td>${m.role === 'staff' ? permCell(m) : '<span class="muted small">Everything</span>'}</td>
            <td>${m.password_set ? '<span class="badge b-active">Joined</span>' : '<span class="badge b-pending">Not joined</span>'}</td>
            <td>${fmtDate(m.created_at)}</td>
            <td>${m.role === 'staff' ? `<div class="row" style="flex-wrap:nowrap;gap:6px">${watchBtn(m.id)}<button class="btn btn-sm btn-danger" data-remove-member="${m.id}" data-email="${esc(m.email)}">Remove</button></div>` : ''}</td>
          </tr>`).join('')}
          ${invites.map((i) => `<tr><td>${esc(i.name || '—')}</td><td>${esc(i.email)}</td><td>Team member</td><td>${i.separated ? '<span class="badge b-pending">Separated</span>' : '<span class="muted small">No</span>'}</td><td><span class="muted small">After joining</span></td><td><span class="muted small">After joining</span></td><td><span class="badge b-in_progress">Invited</span></td><td>${fmtDate(i.created_at)}</td>
            <td><button class="btn btn-sm btn-ghost" data-revoke-team="${i.id}">Revoke invite</button></td></tr>`).join('')}</tbody>
        </table></div>
      </div>

      <div class="card">
        <div class="card-head"><div><h2>Activity log</h2><div class="muted small">Every change in the admin panel. Team members' changes are also emailed to you (see Settings).</div></div></div>
        ${log.length ? `<div class="table-wrap"><table class="activity">
          <thead><tr><th style="width:140px">When</th><th style="width:200px">Who</th><th>What changed</th></tr></thead>
          <tbody>${log.map((e) => `<tr>
            <td>${ago(e.created_at)}</td>
            <td>${esc(e.actor_name || e.actor_email)}<div class="muted small">${e.actor_role === 'admin' ? 'Owner' : 'Team member'}</div></td>
            <td><div><strong>${esc(verb[e.action] || e.action)}</strong> ${esc(e.title)}</div>${changeList(e.changes || [], e.action)}</td>
          </tr>`).join('')}</tbody></table></div>` : '<div class="empty">No activity yet.</div>'}
      </div>
    </div>`);

  onSubmit(document.getElementById('team-form'), async (d) => {
    const r = await api('POST', `${API()}/team`, { ...d, separated: d.separated === 'on', block_vpn: d.block_vpn === 'on' });
    renderTeam(await api('GET', `${API()}/team`));
    document.getElementById('team-link').innerHTML = `<div class="note" style="margin-top:12px"><span class="note-icon">${icon('link')}</span><div style="flex:1;min-width:0">
      <strong>Team invite for ${esc(d.email)}</strong> ${r.emailed ? '(also emailed)' : '(not emailed — share it yourself)'}
      <div class="row" style="margin-top:8px;flex-wrap:nowrap"><input readonly value="${esc(r.link)}"></div></div></div>`;
  });
  document.querySelectorAll('[data-perms]').forEach((b) => {
    b.onclick = () => {
      const m = members.find((x) => String(x.id) === b.dataset.perms);
      if (!m) return;
      const have = new Set(m.perms || []);
      const dlg = modalShell(`Permissions: ${esc(m.name || m.email)}`, `
        <p class="muted small" style="margin:-6px 0 14px">Tick what <strong>${esc(m.name || m.email)}</strong> may see and do on top of the usual team access. Changes apply the next time they open a page.</p>
        <div class="perm-list">${Object.entries(PERM_LIST).map(([k, label]) => `<label class="perm-item"><input type="checkbox" name="p_${k}" ${have.has(k) ? 'checked' : ''}><span>${esc(label)}</span></label>`).join('')}</div>
        <div class="watch-pick" id="watch-pick" ${have.has('watch') ? '' : 'hidden'}>
          <div class="watch-pick-head"><strong>Whose portal can they open?</strong><span class="muted small" id="wp-count"></span></div>
          <input type="search" id="wp-q" placeholder="Search name, company or email…" autocomplete="off">
          <div class="row" style="gap:6px;margin:8px 0"><button type="button" class="btn btn-sm" id="wp-all">Tick all shown</button><button type="button" class="btn btn-sm btn-ghost" id="wp-none">Untick all shown</button></div>
          <div class="watch-list">${watchable.filter((u) => u.id !== m.id).map((u) => `<label class="watch-row" data-q="${esc(`${u.company || ''} ${u.name || ''} ${u.email}`.toLowerCase())}"><input type="checkbox" value="${u.id}" ${(m.watch_ids || []).includes(u.id) ? 'checked' : ''}>
            <span class="watch-who"><span>${esc(u.company || u.name || u.email)}</span><span class="muted small">${esc(u.email)}</span></span><span class="watch-role">${{ client: 'Client', reseller: 'Reseller', staff: 'Team member', affiliate: 'Affiliate' }[u.role] || esc(u.role)}</span></label>`).join('')}</div>
        </div>
        <div class="row" style="margin-top:16px"><button class="btn btn-primary" type="submit">Save permissions</button><button type="button" class="btn btn-ghost" data-close-perms>Cancel</button></div>`);
      dlg.querySelector('[data-close-perms]').onclick = () => dlg.close();
      const pick = dlg.querySelector('#watch-pick');
      const boxes = [...dlg.querySelectorAll('.watch-row input')];
      const count = () => { dlg.querySelector('#wp-count').textContent = `${boxes.filter((x) => x.checked).length} picked`; };
      const wbox = dlg.querySelector('[name="p_watch"]');
      if (wbox) wbox.onchange = () => { pick.hidden = !wbox.checked; };
      dlg.querySelector('#wp-q').oninput = (e) => {
        const words = e.target.value.toLowerCase().split(/\s+/).filter(Boolean);
        dlg.querySelectorAll('.watch-row').forEach((row) => { row.hidden = !words.every((w) => row.dataset.q.includes(w)); });
      };
      const setShown = (v) => { boxes.forEach((x) => { if (!x.closest('.watch-row').hidden) x.checked = v; }); count(); };
      dlg.querySelector('#wp-all').onclick = () => setShown(true);
      dlg.querySelector('#wp-none').onclick = () => setShown(false);
      boxes.forEach((x) => { x.onchange = count; });
      count();
      onSubmit(dlg.querySelector('form'), async () => {
        const list = Object.keys(PERM_LIST).filter((k) => dlg.querySelector(`[name="p_${k}"]`).checked);
        const ids = list.includes('watch') ? boxes.filter((x) => x.checked).map((x) => Number(x.value)) : [];
        if (list.includes('watch') && !ids.length) throw new Error('Pick at least one person they can watch, or untick Watch');
        const w = await api('PATCH', `${API()}/team/${m.id}`, { watch_ids: ids });
        m.watch_ids = w.watch_ids;
        const res = await api('PATCH', `${API()}/team/${m.id}`, { perms: list });
        m.perms = res.perms;
        b.innerHTML = `${icon('shield')}${m.perms.length ? `${m.perms.length} extra` : 'Custom'}`;
        toast('Permissions saved');
        dlg.close();
      });
    };
  });
  document.querySelectorAll('[data-domains-access]').forEach((c) => {
    c.onchange = async () => {
      try {
        await api('PATCH', `${API()}/team/${c.dataset.domainsAccess}`, { domains_access: c.checked });
        toast(c.checked ? 'They can now use Active domains (only the domains they add)' : 'Active domains access removed');
      } catch (ex) { c.checked = !c.checked; toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-separate]').forEach((c) => {
    c.onchange = async () => {
      try {
        await api('PATCH', `${API()}/team/${c.dataset.separate}`, { separated: c.checked });
        toast(c.checked ? 'Separated: they now only see the clients they added' : 'They can now see all clients');
      } catch (ex) { c.checked = !c.checked; toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-remove-member]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm(`Remove ${b.dataset.email} from the team? They lose access to the admin panel immediately.`)) return;
      try { await api('DELETE', `${API()}/team/${b.dataset.removeMember}`); toast('Team member removed'); route(); } catch (ex) { toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-revoke-team]').forEach((b) => {
    b.onclick = async () => {
      try { await api('DELETE', `${API()}/invites/${b.dataset.revokeTeam}`); toast('Invite revoked'); route(); } catch (ex) { toast(ex.message); }
    };
  });
}

function adminSettings() {
  const { pricing, mailEnabled, today, settings } = state.admin;
  shell(ADMIN_TABS, '#/admin/settings', `
    <div class="page-head"><div><h1>Settings</h1></div></div>
    <div class="stack">
      <div id="cf-card"></div>
      <div id="gw-card"></div>
      <form class="card card-pad" id="settings">
        <h2 style="margin-bottom:14px">Orders &amp; clients</h2>
        <div class="field"><label for="s-emails">Send new-order notifications to</label>
          <input id="s-emails" name="order_notify_emails" required value="${esc(settings.order_notify_emails)}">
          <div class="hint">One or more emails, separated by commas.</div></div>
        <div class="field"><label for="s-activity">Send team activity (who changed what) to</label>
          <input id="s-activity" name="activity_emails" value="${esc(settings.activity_emails || settings.order_notify_emails)}">
          <div class="hint">You get an email whenever a team member adds, edits or deletes something, with the before and after.</div></div>
        <div class="field"><label for="s-overdue">Send unpaid-invoice alerts to</label>
          <input id="s-overdue" name="overdue_alert_emails" value="${esc(settings.overdue_alert_emails)}">
          <div class="hint">You get an email to cancel the subscription when a renewal is unpaid the day after its renewal date, or a new invoice is unpaid 3 days after it was issued.</div></div>
        <h3 class="section-title">Email footer</h3>
        <div class="grid-2">
          <div class="field"><label for="s-web">Website</label><input id="s-web" name="website_url" value="${esc(settings.website_url)}"></div>
          <div class="field"><label for="s-priv">Privacy policy link</label><input id="s-priv" name="privacy_url" value="${esc(settings.privacy_url)}"></div>
        </div>
        <div class="field"><label for="s-terms">Terms link</label><input id="s-terms" name="terms_url" value="${esc(settings.terms_url)}"><div class="hint">Shown in the footer of every email, with your support email (Cancellation requests go to).</div></div>
        <div class="row" style="margin:-6px 0 18px"><button type="button" class="btn btn-sm" id="test-email">Send test email to me</button><span class="muted small">Preview the email design in your inbox.</span></div>
        <h3 class="section-title">Orders</h3>
        <div class="field"><label for="s-min">Require the onboarding CSV for orders of at least</label>
          <input id="s-min" name="csv_required_min" type="number" min="0" max="10000" required value="${esc(settings.csv_required_min)}" style="max-width:160px">
          <div class="hint">Mailboxes. Set to 0 to make the CSV optional for every order.</div></div>
        <div class="field"><label for="s-support">Cancellation requests go to</label>
          <input id="s-support" name="support_email" type="email" required value="${esc(settings.support_email)}" style="max-width:360px">
          <div class="hint">Clients' Cancel button prepares an email to this address.</div></div>
        <div class="field"><label for="s-whatsapp">Support WhatsApp number</label>
          <input id="s-whatsapp" name="whatsapp" value="${esc(settings.whatsapp || '')}" placeholder="e.g. +1 555 123 4567" style="max-width:360px">
          <div class="hint">Shown in follow-up emails to website leads. Leave blank to hide it.</div></div>
        <div class="field"><label for="s-cancel">Cancellation note shown to clients</label>
          <textarea id="s-cancel" name="cancel_note" style="font-family:inherit;min-height:72px" required>${esc(settings.cancel_note)}</textarea></div>
        <button class="btn btn-primary" type="submit">Save settings</button>
        <div class="error"></div>
      </form>
      <form class="card" id="prices">
        <div class="card-head"><div><h2>Mailbox types &amp; standard prices</h2>
          <div class="muted small">Price per mailbox (or per domain, for types sold per domain) per month (USD), used for every client without custom pricing (Clients &amp; invites → Edit pricing). Existing batches keep the price they were ordered at.</div></div></div>
        <div class="table-wrap"><table class="types-table">
          <thead><tr><th style="min-width:200px">Name</th><th style="min-width:260px">Description (shown to clients when ordering)</th><th class="num" style="width:130px">Price ($)</th><th style="width:190px">Sold per</th><th style="width:130px">Offer to clients</th><th style="width:150px">Client gives domains</th><th style="width:70px"></th></tr></thead>
          <tbody>${pricing.map((p) => `<tr data-type="${esc(p.inbox_type)}">
            <td><input data-f="label" value="${esc(p.label)}" required></td>
            <td><input data-f="description" value="${esc(p.description || '')}" placeholder="Optional"></td>
            <td><input data-f="price_per_mailbox" type="number" step="0.01" min="0" required value="${p.price_per_mailbox}" class="num"></td>
            <td><div class="unit-pick"><select data-f="unit"><option value="mailbox" ${Number(p.per_domain) ? '' : 'selected'}>Mailbox</option><option value="domain" ${Number(p.per_domain) ? 'selected' : ''}>Domain, up to</option></select><input data-f="per_domain" type="number" min="1" max="10000" value="${Number(p.per_domain) || 99}" ${Number(p.per_domain) ? '' : 'hidden'} aria-label="Inboxes per domain"><span class="muted small" ${Number(p.per_domain) ? '' : 'hidden'}>inboxes</span></div></td>
            <td><label class="check"><input type="checkbox" data-f="active" ${p.active !== false ? 'checked' : ''}> ${p.active !== false ? 'Yes' : 'Hidden'}</label></td>
            <td><label class="check" title="Untick for pre-warmed mailboxes on your own domains: clients then aren't asked for domains, usernames, domain access or the CSV"><input type="checkbox" data-f="needs_domains" ${p.needs_domains !== false ? 'checked' : ''}> ${p.needs_domains !== false ? 'Yes' : 'No (pre-warmed)'}</label></td>
            <td><button type="button" class="btn btn-sm btn-ghost" data-del-type="${esc(p.inbox_type)}" title="Delete (only if never used)" aria-label="Delete">${icon('close')}</button></td>
          </tr>`).join('')}
          <tr class="add-type-row">
            <td><input id="nt-label" placeholder="New type, e.g. Zoho Mail"></td>
            <td><input id="nt-desc" placeholder="Optional description"></td>
            <td><input id="nt-price" type="number" step="0.01" min="0" placeholder="0.00" class="num"></td>
            <td colspan="4"><button type="button" class="btn btn-sm" id="add-type">+ Add mailbox type</button></td>
          </tr></tbody>
        </table></div>
        <div class="card-pad" style="padding-top:12px"><button class="btn btn-primary" type="submit">Save changes</button> <span class="muted small">Hidden types disappear from the client's New order page but existing batches keep working.</span>
          <div class="error"></div></div>
      </form>
      <div class="card card-pad">
        <h2>Renewal reminders</h2>
        <p class="muted" style="margin:6px 0 14px">Clients get an in-portal notification${mailEnabled ? ' and an email' : ''} 7, 3 and 1 day before each batch renews. The check runs every hour; today is ${fmtDate(today)} (billing timezone).
        ${mailEnabled ? '' : '<br><strong>Email is not configured</strong>: set the SMTP_* environment variables on Render to send emails.'}</p>
        <div class="row"><button class="btn" id="run">Run the check now</button><span class="muted small" id="run-out"></span></div>
      </div>
    </div>`);

  document.getElementById('test-email').onclick = async (e) => {
    e.target.disabled = true;
    try { const r = await api('POST', `${API()}/test-email`, {}); toast(`Test email sent to ${r.to}`); } catch (ex) { toast(ex.message); }
    e.target.disabled = false;
  };
  cloudflareCard();
  gwCard();
  onSubmit(document.getElementById('settings'), async (d) => {
    await api('PUT', `${API()}/settings`, d);
    toast('Settings saved');
  });
  onSubmit(document.getElementById('prices'), async () => {
    const prices = [...document.querySelectorAll('#prices tr[data-type]')].map((tr) => ({
      inbox_type: tr.dataset.type,
      label: tr.querySelector('[data-f=label]').value,
      description: tr.querySelector('[data-f=description]').value,
      price_per_mailbox: tr.querySelector('[data-f=price_per_mailbox]').value,
      active: tr.querySelector('[data-f=active]').checked,
      needs_domains: tr.querySelector('[data-f=needs_domains]').checked,
      per_domain: tr.querySelector('[data-f=unit]').value === 'domain' ? Number(tr.querySelector('[data-f=per_domain]').value) || 99 : 0,
    }));
    await api('PUT', `${API()}/pricing`, { prices });
    toast('Mailbox types saved');
    reloadAdmin();
  });
  document.getElementById('add-type').onclick = async () => {
    const label = document.getElementById('nt-label').value.trim();
    const price = document.getElementById('nt-price').value;
    if (!label || price === '') { toast('Enter a name and a price for the new type'); return; }
    try {
      await api('POST', `${API()}/pricing/types`, { label, price_per_mailbox: price, description: document.getElementById('nt-desc').value });
      toast(`${label} added`);
      reloadAdmin();
    } catch (ex) { toast(ex.message); }
  };
  document.querySelectorAll('[data-del-type]').forEach((b) => {
    b.onclick = async () => {
      const name = b.closest('tr').querySelector('[data-f=label]').value;
      if (!confirm(`Delete the mailbox type "${name}"? This only works if no batch or invoice uses it.`)) return;
      try { await api('DELETE', `${API()}/pricing/types/${encodeURIComponent(b.dataset.delType)}`); toast(`${name} deleted`); reloadAdmin(); } catch (ex) { toast(ex.message); }
    };
  });
  document.getElementById('run').onclick = async (e) => {
    e.target.disabled = true;
    try {
      const r = await api('POST', `${API()}/billing/run`, {});
      document.getElementById('run-out').textContent = `Checked ${r.checked} active batches, sent ${r.remindersSent} reminders.`;
    } catch (ex) { toast(ex.message); } finally { e.target.disabled = false; }
  };
}

route();

// ------------------------------------------------------------------ analytics (owner)

const monthName = (ym, opts = { month: 'short', year: 'numeric' }) =>
  new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-GB', { ...opts, timeZone: 'UTC' });
const compact = (n, isMoney) => {
  const v = Number(n || 0);
  const s = Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1).replace(/\.0$/, '')}K` : String(Math.round(v * 100) / 100);
  return isMoney ? `$${s}` : s;
};
const count = (n) => Number(n || 0).toLocaleString('en-US');

// "+12.5%" against the comparison value, coloured by whether up is good.
function delta(now, before, { upIsGood = true } = {}) {
  now = Number(now || 0); before = Number(before || 0);
  if (now === before) return '<span class="delta flat">No change</span>';
  if (!before) return `<span class="delta ${upIsGood ? 'up' : 'down'}">New</span>`;
  const pct = ((now - before) / before) * 100;
  const good = (pct > 0) === upIsGood;
  return `<span class="delta ${good ? 'up' : 'down'}">${icon(pct > 0 ? 'up' : 'down')}${Math.abs(pct).toFixed(Math.abs(pct) < 10 ? 1 : 0)}%</span>`;
}

let chartTip;
function showTip(evt, html) {
  if (!chartTip) { chartTip = document.createElement('div'); chartTip.className = 'chart-tip'; document.body.appendChild(chartTip); }
  chartTip.innerHTML = html;
  chartTip.style.display = 'block';
  const r = chartTip.getBoundingClientRect();
  let x = evt.clientX + 14;
  if (x + r.width > window.innerWidth - 8) x = evt.clientX - r.width - 14;
  chartTip.style.left = `${Math.max(8, x)}px`;
  chartTip.style.top = `${Math.max(8, evt.clientY - r.height - 12)}px`;
}
const hideTip = () => { if (chartTip) chartTip.style.display = 'none'; };

// One-series column or line chart in plain SVG, sized to its container.
// points: [{ label, value, tip }]; the last point is the month in progress.
function drawChart(el, points, { kind = 'bar', money: isMoney = false } = {}) {
  const W = Math.max(260, el.clientWidth), H = 200, L = 46, R = 12, T = 12, B = 26;
  const max = Math.max(...points.map((p) => Number(p.value) || 0), 0);
  const step = (() => {
    if (!max) return 1;
    const raw = max / 4, mag = 10 ** Math.floor(Math.log10(raw));
    return [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  })();
  const top = Math.max(step * Math.ceil(max / step), step);
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const band = (W - L - R) / points.length;
  const cx = (i) => L + band * i + band / 2;
  const ticks = [];
  for (let v = 0; v <= top + 1e-9; v += step) ticks.push(v);
  const every = Math.ceil(points.length / Math.floor((W - L - R) / 46));

  let marks = '';
  if (kind === 'bar') {
    const bw = Math.min(24, band - 2);
    points.forEach((p, i) => {
      const v = Number(p.value) || 0;
      if (!v) return;
      const x = cx(i) - bw / 2, yt = y(v), h = y(0) - yt, r = Math.min(4, h, bw / 2);
      marks += `<path class="mark${i === points.length - 1 ? ' current' : ''}" data-i="${i}" d="M${x},${y(0)}V${yt + r}Q${x},${yt} ${x + r},${yt}H${x + bw - r}Q${x + bw},${yt} ${x + bw},${yt + r}V${y(0)}Z"/>`;
    });
  } else {
    const pts = points.map((p, i) => `${cx(i)},${y(Number(p.value) || 0)}`);
    marks += `<path class="area" d="M${cx(0)},${y(0)}L${pts.join('L')}L${cx(points.length - 1)},${y(0)}Z"/>`;
    marks += `<path class="line" d="M${pts.join('L')}"/>`;
    const last = points.length - 1;
    marks += `<circle class="dot" cx="${cx(last)}" cy="${y(Number(points[last].value) || 0)}" r="4"/>`;
    marks += `<line class="cross" x1="0" x2="0" y1="${T}" y2="${y(0)}" style="display:none"/><circle class="hover-dot" r="4" style="display:none"/>`;
  }

  el.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img">
    ${ticks.map((v) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${compact(v, isMoney)}</text>`).join('')}
    ${points.map((p, i) => ((points.length - 1 - i) % every === 0 ? `<text class="axis" x="${cx(i)}" y="${H - 8}" text-anchor="middle">${esc(p.label)}</text>` : '')).join('')}
    ${marks}
    ${points.map((p, i) => `<rect class="hit" data-i="${i}" x="${L + band * i}" y="${T}" width="${band}" height="${H - T - B}"/>`).join('')}
  </svg>`;

  const svg = el.querySelector('svg');
  svg.querySelectorAll('.hit').forEach((hit) => {
    const i = Number(hit.dataset.i);
    hit.addEventListener('mousemove', (e) => {
      showTip(e, points[i].tip);
      if (kind === 'bar') {
        svg.querySelectorAll('.mark').forEach((m) => m.classList.toggle('dim', m.dataset.i !== String(i)));
      } else {
        const cross = svg.querySelector('.cross'), dot = svg.querySelector('.hover-dot');
        cross.setAttribute('x1', cx(i)); cross.setAttribute('x2', cx(i)); cross.style.display = '';
        dot.setAttribute('cx', cx(i)); dot.setAttribute('cy', y(Number(points[i].value) || 0)); dot.style.display = '';
      }
    });
    hit.addEventListener('mouseleave', () => {
      hideTip();
      svg.querySelectorAll('.mark').forEach((m) => m.classList.remove('dim'));
      svg.querySelectorAll('.cross,.hover-dot').forEach((m) => { m.style.display = 'none'; });
    });
  });
}

// The chosen Analytics period: a preset, or a month / custom dates.
const analyticsPeriod = { preset: 'this_month', month: '', from: '', to: '', seller: '' };
const isoDay = (d) => d.toISOString().slice(0, 10);
// [from, to] for a preset, from the business "today" (YYYY-MM-DD).
function presetRange(preset, today, p = analyticsPeriod) {
  const [y, m] = today.split('-').map(Number);
  const first = (yy, mm) => isoDay(new Date(Date.UTC(yy, mm - 1, 1)));
  const lastDay = (yy, mm) => isoDay(new Date(Date.UTC(yy, mm, 0)));
  switch (preset) {
    case 'last_month': return [first(y, m - 1), lastDay(y, m - 1)];
    case 'last_3': return [first(y, m - 2), today];
    case 'last_6': return [first(y, m - 5), today];
    case 'last_12': return [first(y, m - 11), today];
    case 'this_year': return [`${y}-01-01`, today];
    case 'last_year': return [`${y - 1}-01-01`, `${y - 1}-12-31`];
    case 'month': { const [yy, mm] = (p.month || today.slice(0, 7)).split('-').map(Number); const end = lastDay(yy, mm); return [first(yy, mm), end > today ? today : end]; }
    case 'custom': return [p.from || first(y, m), p.to || today];
    default: return [first(y, m), today];
  }
}
const PRESETS = [['this_month', 'This month'], ['last_month', 'Last month'], ['month', 'Choose a month…'], ['last_3', 'Last 3 months'], ['last_6', 'Last 6 months'],
  ['last_12', 'Last 12 months'], ['this_year', 'This year'], ['last_year', 'Last year'], ['custom', 'Custom dates…']];
const prettyDay = (d, year = true) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC' });
const rangeText = (a, b) => (a === b ? prettyDay(a) : a.slice(0, 4) === b.slice(0, 4) ? `${prettyDay(a, false)} – ${prettyDay(b)}` : `${prettyDay(a)} – ${prettyDay(b)}`);

async function loadAnalytics() {
  const today = (state.admin && state.admin.today) || isoDay(new Date());
  const [from, to] = presetRange(analyticsPeriod.preset, today);
  const seller = analyticsPeriod.seller ? `&seller=${encodeURIComponent(analyticsPeriod.seller)}` : '';
  return api('GET', `${API()}/analytics?from=${from}&to=${to}${seller}`);
}

function renderAnalytics(data) {
  const { period: cur, prev, outstanding, byType, topClients, recentPayments, bySeller = [], series, bucket, from, to, prevFrom, prevTo, today,
    sellers = [], seller = null, sellerSeries = [] } = data;
  const sellerName = (v) => (v ? v : 'Not set');
  const vs = `<span class="muted">vs ${rangeText(prevFrom, prevTo)}</span>`;
  const endVs = `<span class="muted">vs ${prettyDay(prevTo)}</span>`;
  const tile = (label, value, d, sub, cls = '') => `<div class="card kpi ${cls}">
    <div class="kpi-label">${label}</div>
    <div class="kpi-value">${value}</div>
    <div class="kpi-delta">${d}</div>
    <div class="kpi-sub">${sub}</div>
  </div>`;
  const plural = (n, w) => `${count(n)} ${w}${Number(n) === 1 ? '' : 's'}`;
  const kpis = [
    tile('Mailboxes sold', count(cur.mailboxes_sold), `${delta(cur.mailboxes_sold, prev.mailboxes_sold)} ${vs}`,
      `${money(cur.sold_value)}/month in new batches · before: ${count(prev.mailboxes_sold)}`, 'kpi-hero'),
    tile('Payments received', money(cur.payments), `${delta(cur.payments, prev.payments)} ${vs}`,
      `${plural(cur.payment_count, 'payment')} · before: ${money(prev.payments)}`),
    tile('Invoiced', money(cur.invoiced), `${delta(cur.invoiced, prev.invoiced)} ${vs}`, `Before: ${money(prev.invoiced)}`),
    tile('New clients', count(cur.new_clients), `${delta(cur.new_clients, prev.new_clients)} ${vs}`, `Before: ${count(prev.new_clients)}`),
    tile('New batches', count(cur.new_batches), `${delta(cur.new_batches, prev.new_batches)} ${vs}`, `Before: ${count(prev.new_batches)}`),
    tile('Cancelled', plural(cur.cancellations, 'batch').replace('batchs', 'batches'), `${delta(cur.cancellations, prev.cancellations, { upIsGood: false })} ${vs}`,
      `${count(cur.mailboxes_cancelled)} mailboxes · before: ${count(prev.cancellations)}`),
    tile('Active mailboxes', count(cur.mailboxes), `${delta(cur.mailboxes, prev.mailboxes)} ${endVs}`, `On ${prettyDay(to)} · before: ${count(prev.mailboxes)}`),
    tile('Active clients', count(cur.active_clients), `${delta(cur.active_clients, prev.active_clients)} ${endVs}`, `On ${prettyDay(to)} · before: ${count(prev.active_clients)}`),
    tile('Monthly recurring revenue', money(cur.mrr), `${delta(cur.mrr, prev.mrr)} ${endVs}`, `On ${prettyDay(to)} · before: ${money(prev.mrr)}`),
  ].join('');

  const label = (k) => (bucket === 'day' ? prettyDay(k, false) : monthName(k, { month: 'short' }));
  const longLabel = (k) => (bucket === 'day' ? new Date(`${k}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : monthName(k, { month: 'long', year: 'numeric' }));
  const rowLabel = (k) => (bucket === 'day' ? new Date(`${k}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }) : monthName(k, { month: 'short', year: 'numeric' }));
  const CHARTS = [
    ['mailboxes_sold', 'Mailboxes sold', 'bar', false, (m) => count(m.mailboxes_sold), (m) => `${money(m.sold_value)}/month · ${plural(m.new_batches, 'batch').replace('batchs', 'batches')}`],
    ['payments', 'Payments received', 'bar', true, (m) => money(m.payments), (m) => plural(m.payment_count, 'payment')],
    ['mailboxes', 'Active mailboxes', 'line', false, (m) => count(m.mailboxes), (m) => `${count(m.mailboxes_cancelled)} cancelled`],
    ['mrr', 'Monthly recurring revenue', 'line', true, (m) => money(m.mrr), (m) => `${plural(m.active_clients, 'active client')}`],
    ['new_clients', 'New clients', 'bar', false, (m) => count(m.new_clients), () => ''],
    ['invoiced', 'Invoiced', 'bar', true, (m) => money(m.invoiced), () => ''],
  ];
  const maxSold = Math.max(...byType.map((t) => Number(t.sold)), 0) || 1;
  const p = analyticsPeriod;
  // Team member × day/month: mailboxes sold and payments (shown when not filtered to one person).
  function sellerMatrix() {
    if (seller !== null || !sellerSeries.length) return '';
    const totals = {};
    sellerSeries.forEach((r) => { const t = (totals[r.seller] = totals[r.seller] || { sold: 0, payments: 0 }); t.sold += r.sold; t.payments += Number(r.payments); });
    const cols = Object.keys(totals).filter((k) => totals[k].sold || totals[k].payments).sort((a, b) => totals[b].sold - totals[a].sold || totals[b].payments - totals[a].payments);
    if (!cols.length) return '';
    const cell = (k, c) => sellerSeries.find((r) => r.key === k && r.seller === c) || { sold: 0, payments: 0 };
    const val = (v) => (v.sold || Number(v.payments) ? `<strong>${count(v.sold)}</strong> <span class="muted small">mb</span><div class="muted small">${money(v.payments)}</div>` : '<span class="muted">—</span>');
    const keys = [...new Set(sellerSeries.map((r) => r.key))].reverse();
    return `<div class="card"><div class="card-head"><div><h2>Team members ${bucket === 'day' ? 'day by day' : 'month by month'}</h2><div class="muted small">Mailboxes sold (mb) and payments received, per Sold by. Pick a name in <strong>Sold by</strong> above to see only theirs.</div></div></div>
      <div class="table-wrap"><table><thead><tr><th>${bucket === 'day' ? 'Date' : 'Month'}</th>${cols.map((c) => `<th class="num">${esc(sellerName(c))}</th>`).join('')}</tr></thead><tbody>
        ${keys.filter((k) => cols.some((c) => { const v = cell(k, c); return v.sold || Number(v.payments); })).map((k) => `<tr><td class="nowrap">${esc(rowLabel(k))}</td>${cols.map((c) => `<td class="num">${val(cell(k, c))}</td>`).join('')}</tr>`).join('')}
        <tr class="an-total"><td><strong>Total</strong></td>${cols.map((c) => `<td class="num">${val(totals[c])}</td>`).join('')}</tr>
      </tbody></table></div></div>`;
  }
  const [pf, pt] = presetRange(p.preset, today);

  shell(ADMIN_TABS, '#/admin/analytics', `
    <div class="page-head"><div><h1>Analytics</h1><div class="muted small"><strong>${rangeText(from, to)}</strong> compared with ${rangeText(prevFrom, prevTo)}${seller !== null ? ` · <strong>Sold by ${esc(sellerName(seller))}</strong> only` : ''}</div></div></div>
    <div class="stack">
      <form class="card an-filter" id="an-filter">
        <div class="field"><label for="an-preset">Period</label><select id="an-preset" name="preset">${PRESETS.map(([v, l]) => `<option value="${v}" ${v === p.preset ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field"><label for="an-seller">Sold by</label><select id="an-seller" name="seller"><option value="">Everyone</option>
          ${sellers.map((v) => `<option value="${esc(v || '__none')}" ${(v || '__none') === p.seller ? 'selected' : ''}>${esc(sellerName(v))}</option>`).join('')}</select></div>
        <div class="field an-month" ${p.preset === 'month' ? '' : 'hidden'}><label for="an-month">Month</label><input id="an-month" name="month" type="month" max="${today.slice(0, 7)}" value="${esc(p.month || today.slice(0, 7))}"></div>
        <div class="field an-custom" ${p.preset === 'custom' ? '' : 'hidden'}><label for="an-from">From</label><input id="an-from" name="from" type="date" max="${today}" value="${esc(p.preset === 'custom' ? pf : from)}"></div>
        <div class="field an-custom" ${p.preset === 'custom' ? '' : 'hidden'}><label for="an-to">To</label><input id="an-to" name="to" type="date" max="${today}" value="${esc(p.preset === 'custom' ? pt : to)}"></div>
        <button class="btn btn-primary an-custom" type="submit" ${p.preset === 'custom' ? '' : 'hidden'}>Apply</button>
        <div class="muted small an-note">${bucket === 'day' ? 'Day by day' : 'Month by month'} below. Totals compare with the period just before; "active" figures are on the last day.</div>
      </form>
      <div class="kpis">${kpis}</div>
      <div class="note note-info"><span><strong>Outstanding now:</strong> ${money(outstanding.unpaid)} across ${plural(outstanding.unpaid_count, 'unpaid invoice')}${outstanding.overdue_count ? `, of which <strong>${money(outstanding.overdue)}</strong> (${count(outstanding.overdue_count)}) is past due` : ''}. <a href="#/admin/invoices">View invoices</a></span></div>
      <div class="charts">${CHARTS.map(([key, title]) => `<div class="card chart-card"><div class="chart-head"><h2>${title}</h2><div class="chart-now" id="now-${key}"></div></div><div class="chart" id="chart-${key}"></div></div>`).join('')}</div>
      <div class="charts">
        <div class="card"><div class="card-head"><div><h2>Mailboxes sold by type</h2><div class="muted small">${rangeText(from, to)} · active on ${prettyDay(to)}</div></div></div>
          ${byType.length ? `<div class="table-wrap"><table><thead><tr><th>Type</th><th class="num">Sold</th><th class="num">Before</th><th class="num">Active</th><th class="num">MRR</th></tr></thead><tbody>
            ${byType.map((t) => `<tr><td><strong>${typeChip(t.inbox_type, t.label)}</strong><div class="hbar-track" style="margin-top:6px"><div class="hbar-fill" style="width:${(Number(t.sold) / maxSold) * 100}%"></div></div></td>
              <td class="num"><strong>${count(t.sold)}</strong><div class="muted small">${money(t.sold_value)}/mo</div></td><td class="num">${count(t.prev_sold)}</td><td class="num">${count(t.active)}</td><td class="num">${money(t.mrr)}</td></tr>`).join('')}
            <tr class="an-total"><td><strong>Total</strong></td><td class="num"><strong>${count(cur.mailboxes_sold)}</strong></td><td class="num">${count(prev.mailboxes_sold)}</td><td class="num">${count(cur.mailboxes)}</td><td class="num">${money(cur.mrr)}</td></tr>
          </tbody></table></div>` : '<div class="card-pad muted">No mailboxes in this period.</div>'}</div>
        <div class="card"><div class="card-head"><div><h2>Top clients by payments</h2><div class="muted small">${rangeText(from, to)} vs before</div></div></div>
          ${topClients.length ? `<div class="table-wrap"><table><thead><tr><th>Client</th><th class="num">This period</th><th class="num">Before</th></tr></thead><tbody>
            ${topClients.map((c) => `<tr><td><strong>${esc(c.company || c.name || c.email)}</strong><div class="muted small">${esc(c.email)}</div></td><td class="num">${money(c.this_period)}</td><td class="num">${money(c.prev_period)}</td></tr>`).join('')}
          </tbody></table></div>` : '<div class="card-pad muted">No payments in this period.</div>'}</div>
      </div>
      <div class="card"><div class="card-head"><div><h2>Sales by team member</h2><div class="muted small">Mailboxes sold and payments received, by Sold by on the client</div></div></div>
        ${bySeller.length ? `<div class="table-wrap"><table><thead><tr><th>Sold by</th><th class="num">Mailboxes sold</th><th class="num">Before</th><th class="num">Payments</th><th class="num">Before</th></tr></thead><tbody>
          ${bySeller.map((r) => `<tr><td>${r.seller ? `<strong>${esc(r.seller)}</strong>` : '<span class="muted">Not set</span>'}</td>
            <td class="num"><strong>${count(r.sold)}</strong></td><td class="num">${count(r.prev_sold)}</td>
            <td class="num">${money(r.this_period)}<div class="muted small">${plural(r.this_count, 'payment')}</div></td>
            <td class="num">${money(r.prev_period)}<div class="muted small">${plural(r.prev_count, 'payment')}</div></td></tr>`).join('')}
        </tbody></table></div>` : '<div class="card-pad muted">No sales in this period.</div>'}</div>
      ${sellerMatrix()}
      <div class="card"><div class="card-head"><div><h2>${bucket === 'day' ? 'Day by day' : 'Month by month'}</h2><div class="muted small">${rangeText(from, to)}</div></div></div>
        <div class="table-wrap"><table><thead><tr><th>${bucket === 'day' ? 'Date' : 'Month'}</th><th class="num">Mailboxes sold</th><th class="num">New batches</th><th class="num">Payments</th><th class="num">Invoiced</th><th class="num">New clients</th><th class="num">Cancelled</th><th class="num">Active mailboxes</th><th class="num">MRR</th></tr></thead><tbody>
          ${[...series].reverse().map((m) => `<tr${Number(m.mailboxes_sold) || Number(m.payments) ? '' : ' class="an-quiet"'}><td class="nowrap">${esc(rowLabel(m.key))}</td>
            <td class="num"><strong>${count(m.mailboxes_sold)}</strong></td><td class="num">${count(m.new_batches)}</td><td class="num">${money(m.payments)}</td><td class="num">${money(m.invoiced)}</td>
            <td class="num">${count(m.new_clients)}</td><td class="num">${count(m.cancellations)}${Number(m.mailboxes_cancelled) ? `<div class="muted small">${count(m.mailboxes_cancelled)} mb</div>` : ''}</td>
            <td class="num">${count(m.mailboxes)}</td><td class="num">${money(m.mrr)}</td></tr>`).join('')}
          <tr class="an-total"><td><strong>Total</strong></td><td class="num"><strong>${count(cur.mailboxes_sold)}</strong></td><td class="num">${count(cur.new_batches)}</td><td class="num">${money(cur.payments)}</td><td class="num">${money(cur.invoiced)}</td><td class="num">${count(cur.new_clients)}</td><td class="num">${count(cur.cancellations)}</td><td class="num">${count(cur.mailboxes)}</td><td class="num">${money(cur.mrr)}</td></tr>
        </tbody></table></div></div>
      <div class="card"><div class="card-head"><div><h2>Payments in this period</h2><div class="muted small">Latest 15</div></div></div>
        ${recentPayments.length ? `<div class="table-wrap"><table><thead><tr><th>Paid</th><th>Client</th><th>Invoice</th><th class="num">Amount</th></tr></thead><tbody>
          ${recentPayments.map((r) => `<tr><td>${fmtDate(r.paid_at)}</td><td>${esc(r.company || r.email)}</td><td><a href="#/admin/invoice/${r.id}">#${r.id}</a> <span class="muted small">${esc(r.description)}</span></td><td class="num">${money(r.amount)}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="card-pad muted">No payments in this period.</div>'}</div>
    </div>`);

  const draw = () => {
    CHARTS.forEach(([key, , kind, isMoney, fmtV, extra]) => {
      const el = document.getElementById(`chart-${key}`);
      if (!el) return;
      document.getElementById(`now-${key}`).innerHTML = `<span class="chart-value">${fmtV(cur)}</span> ${delta(cur[key], prev[key], { upIsGood: true })}`;
      drawChart(el, series.map((m) => ({
        label: label(m.key),
        value: m[key],
        tip: `<div class="tip-title">${esc(longLabel(m.key))}</div><div class="tip-value">${fmtV(m)}</div>${extra(m) ? `<div class="tip-sub">${extra(m)}</div>` : ''}`,
      })), { kind, money: isMoney });
    });
  };
  draw();

  const form = document.getElementById('an-filter');
  const reload = async () => {
    try { renderAnalytics(await loadAnalytics()); } catch (ex) { toast(ex.message); }
  };
  form.preset.onchange = () => {
    p.preset = form.preset.value;
    form.querySelectorAll('.an-month').forEach((x) => { x.hidden = p.preset !== 'month'; });
    form.querySelectorAll('.an-custom').forEach((x) => { x.hidden = p.preset !== 'custom'; });
    if (p.preset === 'custom') { p.from = form.from.value; p.to = form.to.value; return; } // wait for Apply
    if (p.preset === 'month') p.month = form.month.value;
    reload();
  };
  form.month.onchange = () => { if (form.month.value) { p.month = form.month.value; reload(); } };
  form.seller.onchange = () => {
    p.seller = form.seller.value;
    if (p.preset === 'custom') { p.from = form.from.value; p.to = form.to.value; }
    reload();
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    if (!form.from.value || !form.to.value) { toast('Choose both dates'); return; }
    p.from = form.from.value; p.to = form.to.value;
    reload();
  };
  let t;
  window.onresize = () => {
    clearTimeout(t);
    t = setTimeout(() => { if (location.hash.startsWith('#/admin/analytics')) draw(); else window.onresize = null; }, 150);
  };
}

// ------------------------------------------------------------------ reseller portal

// A reseller's clients: added here, never invited (they don't log in), and
// billed by email.
function resellerClients() {
  const { clients, whiteLabel } = state.admin;
  const loginLink = state.admin.clientLoginUrl || `${location.origin}/${whiteLabel ? `?b=${state.me.id}` : ''}#/login`;
  shell(ADMIN_TABS, '#/admin/clients', `
    <div class="page-head"><div><h1>Clients</h1><p class="muted">Your clients get their invoices and renewal reminders by email${whiteLabel ? ', under your brand' : ''}. Invite them to the client portal to see their mailboxes, domains and invoices${whiteLabel ? ' (with your logo and name)' : ''}.</p></div></div>
    <div class="stack">
      <div class="card card-pad login-link-card">
        <div><h2>Your clients' login link</h2><div class="muted small" style="margin-top:4px">${whiteLabel ? 'Opens the client portal with your logo and name. It\'s also in every invite email.' : 'The client portal login (under the MithMill brand while white-label is off).'}</div></div>
        <div class="row" style="flex-wrap:nowrap;margin-top:10px"><input readonly class="mono" value="${esc(loginLink)}" id="rc-login-link"><button class="btn" type="button" id="rc-copy-link">Copy</button></div>
      </div>
      <form class="card card-pad" id="add-client-form">
        <h2 style="margin-bottom:14px">Add a client</h2>
        <div class="grid-2">
          <div class="field"><label for="rc-email">Email</label><input id="rc-email" name="email" type="email" required></div>
          <div class="field"><label for="rc-name">Name</label><input id="rc-name" name="name"></div>
        </div>
        <div class="field"><label for="rc-company">Company</label><input id="rc-company" name="company"></div>
        ${ccToggle()}
        <div class="row"><button class="btn btn-primary" type="submit">Add client</button><span class="muted small">Then add their batches and billing.</span></div>
        <div class="error"></div>
      </form>
      <div class="card">
        <div class="card-head"><h2>Your clients</h2><span class="muted small">${clients.length} total</span></div>
        ${clients.length ? filterBar('rclients', [{ name: 'active', label: 'Mailboxes: any', options: [['yes', 'Has active mailboxes'], ['no', 'No active mailboxes']] }]) : ''}
        ${clients.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Client</th><th>Portal</th><th class="num">Active mailboxes</th><th class="num">Monthly</th><th>Added</th><th></th></tr></thead>
          <tbody>${clients.map((c) => `<tr data-id="${c.id}" data-search="${searchText(c.company, c.name, c.email)}" data-active="${c.active_mailboxes > 0 ? 'yes' : 'no'}">
            <td>${esc(c.company || c.name || c.email)}<div class="muted small">${c.name && c.company ? `${esc(c.name)} · ` : ''}${esc(c.email)}</div></td>
            <td>${c.password_set ? '<span class="badge b-active">Joined</span>' : c.invited ? '<span class="badge b-in_progress">Invited</span>' : '<span class="badge b-pending">Not invited</span>'}
              <div><button class="btn btn-sm btn-ghost" data-rc-invite="${c.id}" data-email="${esc(c.email)}">${c.password_set ? 'Send reset link' : c.invited ? 'Resend invite' : 'Send invite'}</button></div></td>
            <td class="num">${c.active_mailboxes}</td><td class="num">${money(c.monthly)}</td>
            <td><div class="row client-actions"><button class="btn btn-sm btn-primary" data-batch="${c.id}">+ Add batch</button><button class="btn btn-sm" data-edit="${c.id}">Edit</button><button class="btn btn-sm btn-danger" data-delete-client="${c.id}">Delete</button></div></td>
          </tr>`).join('')}</tbody></table></div>` : '<div class="empty">No clients yet. Add your first one above.</div>'}
      </div>
    </div>`);

  wireFilterBar('rclients');
  wireClientInvites();
  document.getElementById('rc-copy-link').onclick = async () => {
    try { await navigator.clipboard.writeText(loginLink); toast('Login link copied'); } catch { document.getElementById('rc-login-link').select(); }
  };
  wireCcToggle(document.getElementById('add-client-form'));
  onSubmit(document.getElementById('add-client-form'), async (d) => {
    const r = await api('POST', `${API()}/clients`, ccBody(d));
    toast(`${d.email} added. Now add their batches.`);
    state.admin = await api('GET', `${API()}/overview`);
    resellerClients();
    openBatchDialog(r.id);
  });
  document.querySelectorAll('[data-batch]').forEach((b) => { b.onclick = () => openBatchDialog(Number(b.dataset.batch)); });
  document.querySelectorAll('[data-edit]').forEach((b) => {
    b.onclick = () => openClientDialog(clients.find((c) => c.id === Number(b.dataset.edit)));
  });
  document.querySelectorAll('[data-delete-client]').forEach((b) => {
    b.onclick = async () => {
      const c = clients.find((x) => x.id === Number(b.dataset.deleteClient));
      const typed = prompt(`Delete ${c.company || c.name || c.email} permanently?\n\nThis deletes the client with all their batches and invoices. ` +
        `It can't be undone.\n\nType the client's email to confirm:\n${c.email}`);
      if (typed === null) return;
      if (typed.trim().toLowerCase() !== c.email) return toast('The email didn\'t match. Nothing was deleted.');
      try {
        await api('DELETE', `${API()}/clients/${c.id}`);
        toast(`${c.email} deleted`);
        reloadAdmin();
      } catch (ex) { toast(ex.message); }
    };
  });
}

function resellerSettings(st) {
  shell(ADMIN_TABS, '#/admin/settings', `
    <div class="page-head"><div><h1>Settings</h1><p class="muted">How your clients' emails and invoices look.</p></div></div>
    <div class="stack">
      <div class="card card-pad">
        <div class="row" style="justify-content:space-between;align-items:center">
          <div><h2>White-label</h2><div class="muted small" style="margin-top:4px">${st.white_label
            ? 'On: your clients\' invoices and reminder emails carry your brand, sender name and payment details.'
            : 'Off: your clients\' emails and invoices are sent under the MithMill brand. Contact MithMill to turn on white-label.'}</div></div>
          <span class="badge ${st.white_label ? 'b-active' : 'b-pending'}">${st.white_label ? 'On' : 'Off'}</span>
        </div>
        ${st.white_label ? `<div class="brand-preview">
          ${st.logo ? `<img src="${esc(st.logo)}" alt="">` : ''}<div><strong>${esc(st.brand_name)}</strong>${st.website ? `<div class="muted small">${esc(st.website)}</div>` : ''}
          <div class="muted small">Brand name, logo${st.sender_email ? ' and sending address' : ''} are set up by MithMill.</div></div></div>` : ''}
      </div>
      <div class="card card-pad agree-status"><div><h2>Reseller Agreement</h2><div class="muted small" style="margin-top:4px">You signed the Mithmill Reseller Agreement & Payment Policy.</div></div>
        <a class="btn btn-sm" href="/api/reseller/agreement.pdf">${icon('download')} Download signed PDF</a></div>
      ${st.white_label ? `<form class="card card-pad" id="rs-form">
        <h2 style="margin-bottom:14px">Your clients' emails</h2>
        <div class="grid-2">
          <div class="field"><label>Sender name</label><input name="sender_name" value="${esc(st.sender_name)}" placeholder="${esc(st.brand_name)}"><div class="hint">Shown as who the email is from.</div></div>
          <div class="field"><label>Reply-to email</label><input name="reply_to" type="email" value="${esc(st.reply_to)}" placeholder="billing@yourcompany.com"><div class="hint">Where your clients' replies (and payment screenshots) go.</div></div>
        </div>
        ${st.sender_email ? `<p class="muted small" style="margin:-4px 0 14px">Emails are sent from <strong>${esc(st.sender_email)}</strong>.</p>` : ''}
        <div class="field"><label>Support email (in the email footer)</label><input name="support_email" type="email" value="${esc(st.support_email)}"></div>
        ${st.use_mixxbee ? `<div class="note note-info" style="margin:0 0 14px"><span>Your clients pay through <strong>Mixxbee LLC</strong> (Mithmill's payment processor). Invoices and emails show your brand with "Payments powered by Mixxbee". Payment links go in each invoice's notes, where they become Pay buttons.</span></div>
          <input type="hidden" name="payment_note" value="${esc(st.payment_note)}">`
        : `<div class="field"><label>Payment details</label><textarea name="payment_note" style="min-height:110px" placeholder="e.g. bank details, or a payment link such as https://buy.stripe.com/...">${esc(st.payment_note)}</textarea>
          <div class="hint">Shown on every invoice and reminder email. Per-invoice payment links go in the invoice's notes, where they become Pay buttons.</div></div>`}
        <button class="btn btn-primary" type="submit">Save</button>
        <div class="error"></div>
      </form>` : ''}
    </div>`);
  const f = document.getElementById('rs-form');
  if (f) onSubmit(f, async (d) => { await api('PUT', '/api/reseller/settings', d); toast('Settings saved'); route(); });
}

// ------------------------------------------------------------------ resellers (owner)

function renderResellers({ resellers, mailEnabled }) {
  shell(ADMIN_TABS, '#/admin/resellers', `
    <div class="page-head"><div><h1>Resellers</h1><p class="muted">Partners who manage their own clients' billing. Only you see this page.</p></div></div>
    <div class="stack">
      <form class="card card-pad" id="rs-invite">
        <h2 style="margin-bottom:14px">Invite a reseller</h2>
        <div class="grid-2">
          <div class="field"><label>Email</label><input name="email" type="email" required></div>
          <div class="field"><label>Name</label><input name="name"></div>
        </div>
        <div class="field"><label>Company (their brand name)</label><input name="company"></div>
        <div class="row"><button class="btn btn-primary" type="submit">Invite reseller</button><span class="muted small">${mailEnabled ? 'They get an email to set their password; you also get the link.' : 'Email isn\'t set up: copy the link and send it yourself.'}</span></div>
        <div class="error"></div>
        <div id="rs-link"></div>
      </form>
      <div class="card">
        <div class="card-head"><h2>Resellers</h2><span class="muted small">${resellers.length} total</span></div>
        ${resellers.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Reseller</th><th>Access</th><th>White-label</th><th class="num">Clients</th><th class="num">Mailboxes</th><th class="num">Monthly</th><th class="num">Unpaid</th><th></th></tr></thead>
          <tbody>${resellers.map((r) => `<tr>
            <td><a href="#/admin/resellers/${r.id}"><strong>${esc(r.brand_name || r.company || r.email)}</strong></a><div class="muted small">${esc(r.name ? `${r.name} · ` : '')}${esc(r.email)}</div></td>
            <td>${r.password_set ? '<span class="badge b-active">Joined</span>' : '<span class="badge b-in_progress">Invited</span>'}
              <label class="access-toggle" title="Turn off to block this reseller from the portal for now"><span class="switch switch-sm"><input type="checkbox" data-access="${r.id}" aria-label="Portal access for ${esc(r.email)}" ${r.active ? 'checked' : ''}><span></span></span><span class="small ${r.active ? 'muted' : 'access-off'}">${r.active ? 'Portal access' : 'Access blocked'}</span></label></td>
            <td><label class="switch"><input type="checkbox" data-wl="${r.id}" ${r.white_label ? 'checked' : ''}><span></span></label></td>
            <td class="num">${r.clients}</td><td class="num">${r.mailboxes}</td><td class="num">${money(r.monthly)}</td><td class="num">${money(r.unpaid)}</td>
            <td><div class="row" style="flex-wrap:nowrap;gap:6px"><a class="btn btn-sm" href="#/admin/resellers/${r.id}">Open</a>${watchBtn(r.id)}</div></td>
          </tr>`).join('')}</tbody></table></div>` : '<div class="empty">No resellers yet.</div>'}
      </div>
    </div>`);
  onSubmit(document.getElementById('rs-invite'), async (d) => {
    const r = await api('POST', '/api/admin/resellers', d);
    toast(`${d.email} invited`);
    location.hash = `#/admin/resellers/${r.id}`;
    setTimeout(() => showResellerLink(r, d.email), 600);
  });
  wireAccessToggles();
  document.querySelectorAll('[data-wl]').forEach((cb) => {
    cb.onchange = async () => {
      try {
        await api('PUT', `/api/admin/resellers/${cb.dataset.wl}`, { white_label: cb.checked });
        toast(`White-label ${cb.checked ? 'on' : 'off'}`);
      } catch (ex) { toast(ex.message); cb.checked = !cb.checked; }
    };
  });
}

function showResellerLink(r, email) {
  const box = document.getElementById('rs-link');
  if (!box) return;
  box.innerHTML = `<div class="note" style="margin-top:12px"><span class="note-icon">${icon('link')}</span><div style="min-width:0;flex:1">
    <strong>${r.reset ? 'Password reset' : 'Invite'} link for ${esc(email)}</strong> ${r.emailed ? '(also emailed)' : '(not emailed — share it yourself)'}
    <div class="row" style="margin-top:8px;flex-wrap:nowrap"><input readonly value="${esc(r.link)}" id="rs-link-val"><button type="button" class="btn btn-sm" id="rs-copy">Copy</button></div></div></div>`;
  document.getElementById('rs-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(r.link); toast('Link copied'); } catch { document.getElementById('rs-link-val').select(); }
  };
}

function renderResellerDetail({ reseller: r, clients, orders, invoices, today, mailAccount, pay, agreement, agreementVersion }) {
  const active = orders.filter((o) => o.status === 'active');
  const unpaid = invoices.filter((i) => i.status === 'unpaid');
  shell(ADMIN_TABS, '#/admin/resellers', `
    <div class="page-head"><div><a class="muted small" href="#/admin/resellers">← Resellers</a><h1>${esc(r.brand_name || r.company || r.email)}</h1>
      <p class="muted">${esc(r.name ? `${r.name} · ` : '')}${esc(r.email)} · ${!r.active ? 'access turned off' : r.password_set ? 'joined' : 'invited, not joined yet'}</p></div>
      <div class="row"><button class="btn btn-sm" id="rs-resend">${r.password_set ? 'Password reset link' : 'Resend invite'}</button></div></div>
    <div class="stack">
      <div id="rs-link"></div>
      ${welcome('Their business', [
        [clients.length, 'Clients'], [active.reduce((n, o) => n + (o.inbox_type === 'other' ? 0 : o.quantity), 0), 'Active mailboxes'],
        [money(active.reduce((n, o) => n + o.quantity * o.price_per_mailbox, 0)), 'Monthly billing'],
        [money(unpaid.reduce((n, i) => n + i.amount, 0)), `Unpaid · ${unpaid.length}`],
      ], 'Reseller')}

      <div class="card card-pad agree-status">
        <div><h2>Reseller Agreement</h2>
          <div class="muted small" style="margin-top:4px">${agreement
            ? `Signed by <strong>${esc(agreement.signer_name)}</strong>${agreement.signer_title ? ` (${esc(agreement.signer_title)})` : ''} on ${fmtDate(agreement.signed_at)} · version ${esc(agreement.version)}${agreement.version !== agreementVersion ? ` · <strong>they'll be asked to sign the new version ${esc(agreementVersion)}</strong>` : ''}`
            : `Not signed yet. They'll be asked to read and sign version ${esc(agreementVersion)} when they next log in, before they can use their dashboard.`}</div></div>
        ${agreement ? `<a class="btn btn-sm" href="/api/admin/resellers/${r.id}/agreement.pdf">${icon('download')} Signed PDF</a>` : `<span class="badge b-pending">Not signed</span>`}
      </div>

      <form class="card card-pad" id="rs-brand">
        <div class="row" style="justify-content:space-between;align-items:flex-start;margin-bottom:14px">
          <div><h2>White-label</h2><div class="muted small" style="margin-top:4px">On: their clients' emails and invoices use the branding below. Off: they go out under MithMill's brand.</div></div>
          <label class="switch switch-lg"><input type="checkbox" name="white_label" ${r.white_label ? 'checked' : ''}><span></span></label>
        </div>
        <div class="row mixxbee-row" style="justify-content:space-between;align-items:flex-start;margin:-4px 0 16px;padding:12px 14px;border:1px solid var(--border);border-radius:10px">
          <div><strong>Use our payment processing (Mixxbee)</strong><div class="muted small" style="margin-top:4px">On: their clients pay through Mixxbee LLC, like Mithmill's clients (this also turns White-label on). Invoices and emails keep their brand and logo, and show "Payments powered by Mixxbee" and "Mixxbee LLC on behalf of ${esc(r.brand_name || 'their brand')}". Their own payment details below aren't used. Payment links go in each invoice's notes, as for your own invoices.</div></div>
          <label class="switch switch-lg"><input type="checkbox" name="use_mixxbee" ${r.use_mixxbee ? 'checked' : ''}><span></span></label>
        </div>
        <div class="field"><label>Their own portal domain <span class="muted small">(optional)</span></label>
          <div class="row" style="flex-wrap:nowrap"><input name="custom_domain" class="mono" value="${esc(r.custom_domain || '')}" placeholder="portal.theirbrand.com">${r.custom_domain ? '<button type="button" class="btn" id="rs-domain-check">Check</button>' : ''}</div>
          <div class="hint">Their clients use this address for the portal, with their brand, instead of client.mithmill.com. Set it up in 2 steps:
            1) at their DNS host, add a <strong>CNAME</strong> record for that name pointing to <span class="mono">${esc(r.portal_host || 'mithmill-client-portal.onrender.com')}</span>;
            2) in Render → mithmill-client-portal → Settings → Custom Domains → <strong>Add</strong> the same domain (Render issues the HTTPS certificate). Then click Check.</div>
          <div id="rs-domain-result"></div></div>
        <div class="grid-2">
          <div class="field"><label>Brand name</label><input name="brand_name" required value="${esc(r.brand_name)}"></div>
          <div class="field"><label>Website</label><input name="website" value="${esc(r.website)}" placeholder="https://"></div>
        </div>
        <div class="field" style="max-width:320px"><label>Monthly order commitment (inboxes)</label><input name="monthly_commitment" type="number" min="0" step="1" value="${r.monthly_commitment ?? ''}" placeholder="e.g. 1000">
          <div class="hint">Shown in their Reseller Agreement (section 5).</div></div>
        <div class="field"><label>Logo</label>
          <div class="row" style="align-items:center">
            <div class="logo-box">${r.has_logo ? `<img src="/brand/${r.id}/logo?v=${r.logo_version}" alt="">` : '<span class="muted small">No logo</span>'}</div>
            <label class="btn btn-sm">Upload logo<input type="file" id="rs-logo" accept="image/png,image/jpeg,image/gif,image/webp" hidden></label>
            ${r.has_logo ? '<button type="button" class="btn btn-sm btn-ghost" id="rs-logo-remove">Remove</button>' : ''}
          </div><div class="hint">PNG or JPG, up to 300 KB. A wide logo on a white or transparent background works best.</div></div>
        <div class="grid-2">
          <div class="field"><label>Sender name</label><input name="sender_name" value="${esc(r.sender_name)}" placeholder="${esc(r.brand_name)}"></div>
          <div class="field"><label>Sending email (From)</label><input name="sender_email" type="email" value="${esc(r.sender_email)}" placeholder="e.g. billing@theirbrand.com"></div>
        </div>
        <div class="hint" style="margin:-8px 0 14px">The address their clients' emails come from. To send from it through MithMill's mail account, add it once in Gmail for ${esc(mailAccount || 'the portal\'s mail account')}: <strong>Settings → Accounts → Send mail as → Add another email address</strong>, and confirm the code sent to it. Until then, Gmail shows your own address instead. Or enter their own mail server below.</div>
        <div class="grid-2">
          <div class="field"><label>Reply-to email</label><input name="reply_to" type="email" value="${esc(r.reply_to)}"><div class="hint">Where their clients' replies go.</div></div>
          <div class="field"><label>Support email (email footer)</label><input name="support_email" type="email" value="${esc(r.support_email)}"></div>
        </div>
        <div class="field"><label>Payment details</label><textarea name="payment_note" style="min-height:90px" placeholder="Their payment method: bank details, or a payment link">${esc(r.payment_note)}</textarea>
          <div class="hint">Replaces the Mixxbee LLC notice on their clients' invoices and emails while white-label is on (not used when "Use our payment processing" is on). The reseller can also edit this, the sender name and the reply-to.</div></div>
        <details class="smtp-box" ${r.smtp_host ? 'open' : ''}><summary><strong>Send from their own email address</strong> <span class="muted small">(optional: their mail server)</span></summary>
          <p class="muted small">Sends through their own mail account instead of MithMill's, so no Gmail "Send mail as" step is needed. For Google Workspace: smtp.gmail.com, port 465, the sending email as the username, and an app password.</p>
          <div class="grid-2">
            <div class="field"><label>SMTP server</label><input name="smtp_host" value="${esc(r.smtp_host)}" placeholder="smtp.gmail.com"></div>
            <div class="field"><label>Port</label><input name="smtp_port" type="number" value="${esc(r.smtp_port)}"></div>
          </div>
          <div class="grid-2">
            <div class="field"><label>Username</label><input name="smtp_user" value="${esc(r.smtp_user)}" autocomplete="off"></div>
            <div class="field"><label>Password ${r.has_smtp_pass ? '<span class="muted small">(saved; leave blank to keep)</span>' : ''}</label><input name="smtp_pass" type="password" autocomplete="new-password"></div>
          </div>
        </details>
        <div class="row" style="justify-content:space-between;margin-top:8px">
          <div class="row"><button class="btn btn-primary" type="submit">Save</button><button type="button" class="btn" id="rs-test">Send me a test email</button></div>
          <label class="check"><input type="checkbox" name="active" ${r.active ? 'checked' : ''}> Reseller can log in</label>
        </div>
        <div class="error"></div>
      </form>

      <form class="card" id="rs-prices">
        <div class="card-head"><div><h2>Their prices</h2><div class="muted small">What this reseller pays you per mailbox per month. Their payout on each invoice is the invoice total minus these prices. Leave blank for your standard price.</div></div></div>
        <div class="table-wrap"><table><thead><tr><th>Mailbox type</th><th class="num">Standard price</th><th class="num" style="width:180px">Their price ($)</th></tr></thead><tbody>
          ${pay.prices.map((p) => `<tr><td>${esc(p.label)}</td><td class="num">${money(p.standard)}</td>
            <td class="num"><input type="number" step="0.01" min="0" class="num" data-type="${esc(p.inbox_type)}" value="${p.price === null ? '' : p.price}" placeholder="${money(p.standard)}"></td></tr>`).join('')}
        </tbody></table></div>
        <div class="card-pad" style="padding-top:12px"><button class="btn btn-primary" type="submit">Save prices</button> <span class="muted small">Unpaid invoices are recalculated; paid ones keep the price they were paid at.</span><div class="error"></div></div>
      </form>

      <div class="card">
        <div class="card-head"><div><h2>Payouts</h2><div class="muted small">Their payout = invoice total − their cost. Earned counts paid invoices.</div></div></div>
        <div class="card-pad">
          ${payoutTiles(pay.earnings)}
          <form class="row" id="rs-payout" style="margin-top:16px;align-items:flex-end">
            <div class="field" style="margin:0;width:140px"><label>Amount ($)</label><input name="amount" type="number" step="0.01" min="0.01" required value="${pay.earnings.balance > 0 ? pay.earnings.balance : ''}"></div>
            <div class="field" style="margin:0;width:170px"><label>Paid on</label><input name="paid_on" type="date" value="${esc(today)}"></div>
            <div class="field" style="margin:0;flex:1;min-width:180px"><label>Note (optional)</label><input name="note" placeholder="e.g. Wise transfer, October"></div>
            <button class="btn btn-primary" type="submit">Record payout</button>
          </form>
          <div class="error" id="rs-payout-err"></div>
        </div>
        ${pay.payouts.length ? `<div class="table-wrap"><table><thead><tr><th>Paid on</th><th>Note</th><th class="num">Amount</th><th></th></tr></thead><tbody>
          ${pay.payouts.map((p) => `<tr><td>${fmtDate(p.paid_on)}</td><td>${esc(p.note) || '<span class="muted">—</span>'}</td><td class="num">${money(p.amount)}</td>
            <td><button class="btn btn-sm btn-ghost" data-del-payout="${p.id}">Delete</button></td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">No payouts recorded yet.</div>'}
      </div>

      <div class="card">
        <div class="card-head"><div><h2>Their clients</h2><div class="muted small">The reseller doesn't see that you can see these.${r.white_label || r.use_mixxbee ? ` Clients' login link: <span class="mono">${esc(location.origin)}/?b=${r.id}#/login</span>` : ''}</div></div><span class="muted small">${clients.length}</span></div>
        ${clients.length ? `<div class="table-wrap"><table><thead><tr><th>Client</th><th>Portal</th><th class="num">Active mailboxes</th><th class="num">Monthly</th><th class="num">Batches</th><th>Added</th></tr></thead><tbody>
          ${clients.map((c) => `<tr><td><strong>${esc(c.company || c.name || c.email)}</strong><div class="muted small">${c.name && c.company ? `${esc(c.name)} · ` : ''}<a href="mailto:${esc(c.email)}">${esc(c.email)}</a></div></td>
            <td>${c.password_set ? '<span class="badge b-active">Joined</span>' : c.invited ? '<span class="badge b-in_progress">Invited</span>' : '<span class="badge b-pending">Not invited</span>'}
              <div><button class="btn btn-sm btn-ghost" data-rc-invite="${c.id}" data-email="${esc(c.email)}">${c.password_set ? 'Send reset link' : c.invited ? 'Resend invite' : 'Send invite'}</button>${watchBtn(c.id)}</div></td>
            <td class="num">${c.active_mailboxes}</td><td class="num">${money(c.monthly)}</td><td class="num">${c.batch_count}</td><td>${fmtDate(c.created_at)}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">No clients yet.</div>'}
      </div>

      <div class="card">
        <div class="card-head"><h2>Their batches</h2><span class="muted small">${active.length} active</span></div>
        ${orders.length ? `<div class="table-wrap"><table><thead><tr><th>Batch</th><th>Client</th><th class="num">Mailboxes</th><th class="num">Price</th><th>Renews</th><th>Status</th></tr></thead><tbody>
          ${orders.map((o) => `<tr><td>${esc(batchTitle(o))}<div class="muted small">${typeChip(o.inbox_type, o.inbox_label)}${o.domains ? ` · ${esc(o.domains.split('\n').filter(Boolean).length)} domain(s)` : ''}</div></td>
            <td>${esc(o.company || o.name || o.email)}<div class="muted small">${esc(o.email)}</div></td>
            <td class="num">${o.quantity}</td><td class="num">${money(o.price_per_mailbox)}<div class="muted small">${cycleName(cycleOf(o))}</div></td>
            <td>${o.status === 'active' && o.next_billing_date ? fmtDate(o.next_billing_date) : '—'}</td><td>${badge(o.status)}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">No batches yet.</div>'}
      </div>

      <div class="card">
        <div class="card-head"><h2>Their invoices</h2><span class="muted small">${unpaid.length} unpaid</span></div>
        ${invoices.length ? `<div class="table-wrap"><table><thead><tr><th>#</th><th>Client</th><th>Description</th><th>Due</th><th>Status</th><th class="num">Amount</th></tr></thead><tbody>
          ${invoices.map((i) => {
            const st = i.status === 'unpaid' && i.due_date < today ? 'overdue' : i.status;
            return `<tr><td><a href="#/admin/invoice/${i.id}">${i.id}</a></td><td>${esc(i.company || i.email)}<div class="muted small">${esc(i.email)}</div></td>
              <td>${esc(i.description)}</td><td>${fmtDate(i.due_date)}</td><td>${badge(st)}</td><td class="num">${money(i.amount)}</td></tr>`;
          }).join('')}
        </tbody></table></div>` : '<div class="empty">No invoices yet.</div>'}
      </div>
    </div>`);

  wireClientInvites();
  const dc = document.getElementById('rs-domain-check');
  if (dc) {
    dc.onclick = async () => {
      dc.disabled = true; dc.textContent = 'Checking…';
      const box = document.getElementById('rs-domain-result');
      try {
        const c = await api('POST', `/api/admin/resellers/${r.id}/domain-check`);
        const line = (ok, label, detail) => `<div class="small" style="margin-top:4px"><span class="${ok ? 'ok-ico' : 'bad-ico'}">${icon(ok ? 'check' : 'x')}</span> <strong>${label}</strong> ${esc(detail)}</div>`;
        box.innerHTML = line(c.dns.ok, 'DNS:', c.dns.ok ? `points to ${c.target}` : `${c.domain} should be a CNAME to ${c.target} (found: ${c.dns.found || 'nothing'})`)
          + line(c.https.ok, 'HTTPS:', c.https.ok ? `https://${c.domain} is live with their brand` : c.https.error)
          + (c.dns.ok && c.https.ok ? `<div class="small" style="margin-top:6px">All set. Their clients' links now use <a href="https://${esc(c.domain)}/#/login" target="_blank" rel="noopener">https://${esc(c.domain)}</a>.</div>` : '');
      } catch (ex) { box.textContent = ex.message; }
      dc.disabled = false; dc.textContent = 'Check';
    };
  }
  const f = document.getElementById('rs-brand');
  // Mixxbee processing is white-label paid through us: switching it on switches white-label on too.
  f.use_mixxbee.addEventListener('change', () => { if (f.use_mixxbee.checked) f.white_label.checked = true; });
  f.white_label.addEventListener('change', () => { if (!f.white_label.checked) f.use_mixxbee.checked = false; });
  onSubmit(f, async (d) => {
    await api('PUT', `/api/admin/resellers/${r.id}`, {
      ...d, white_label: f.white_label.checked, use_mixxbee: f.use_mixxbee.checked, active: f.active.checked, smtp_port: Number(d.smtp_port) || 465,
    });
    toast('Reseller saved');
    route();
  });
  f.white_label.onchange = async () => {
    try {
      await api('PUT', `/api/admin/resellers/${r.id}`, { white_label: f.white_label.checked });
      toast(`White-label ${f.white_label.checked ? 'on' : 'off'}`);
    } catch (ex) { toast(ex.message); f.white_label.checked = !f.white_label.checked; }
  };
  document.getElementById('rs-test').onclick = async (e) => {
    e.target.disabled = true;
    try { const t = await api('POST', `/api/admin/resellers/${r.id}/test-email`, {}); toast(`Test email sent to ${t.to} via ${t.via}`); } catch (ex) { toast(ex.message); }
    e.target.disabled = false;
  };
  document.getElementById('rs-resend').onclick = async () => {
    try { showResellerLink(await api('POST', `/api/admin/resellers/${r.id}/invite`, {}), r.email); } catch (ex) { toast(ex.message); }
  };
  document.getElementById('rs-logo').onchange = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (file.size > 300 * 1024) return toast('The logo must be 300 KB or smaller');
    const reader = new FileReader();
    reader.onload = async () => {
      try { await api('PUT', `/api/admin/resellers/${r.id}/logo`, { data_url: reader.result }); toast('Logo uploaded'); route(); } catch (ex) { toast(ex.message); }
    };
    reader.readAsDataURL(file);
  };
  onSubmit(document.getElementById('rs-prices'), async () => {
    const prices = [...document.querySelectorAll('#rs-prices input[data-type]')].map((i) => ({ inbox_type: i.dataset.type, price: i.value }));
    const res = await api('PUT', `/api/admin/resellers/${r.id}/pricing`, { prices });
    toast(`Prices saved${res.recalculated ? ` · ${res.recalculated} unpaid invoice${res.recalculated === 1 ? '' : 's'} recalculated` : ''}`);
    route();
  });
  const pf = document.getElementById('rs-payout');
  pf.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('POST', `/api/admin/resellers/${r.id}/payouts`, formData(pf));
      toast('Payout recorded');
      route();
    } catch (ex) { document.getElementById('rs-payout-err').textContent = ex.message; }
  };
  document.querySelectorAll('[data-del-payout]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('Delete this payout record?')) return;
      try { await api('DELETE', `/api/admin/resellers/${r.id}/payouts/${b.dataset.delPayout}`); toast('Payout deleted'); route(); } catch (ex) { toast(ex.message); }
    };
  });
  const rm = document.getElementById('rs-logo-remove');
  if (rm) rm.onclick = async () => { await api('PUT', `/api/admin/resellers/${r.id}/logo`, { data_url: null }); toast('Logo removed'); route(); };
}

// Earned / pending / paid out / balance tiles, for both the reseller and the owner.
function payoutTiles(e) {
  const tile = (label, value, sub, strong) => `<div class="pay-tile${strong ? ' strong' : ''}"><div class="kpi-label">${label}</div><div class="kpi-value">${money(value)}</div><div class="kpi-sub">${sub}</div></div>`;
  return `<div class="pay-tiles">
    ${tile('Total payout earned', e.earned, `From paid invoices (${money(e.sales)} sales − ${money(e.cost)} cost)`)}
    ${tile('Pending', e.pending, 'From unpaid invoices, once they\'re paid')}
    ${tile('Paid out', e.paid_out, 'Payouts made so far')}
    ${tile('Balance due', e.balance, e.balance > 0 ? 'Earned but not paid out yet' : 'Nothing owed right now', true)}
  </div>`;
}

// Reseller: what they earn. Payout on an invoice = its total − their cost (their prices).
function resellerPayouts({ earnings, prices, invoices, payouts }) {
  shell(ADMIN_TABS, '#/admin/payouts', `
    <div class="page-head"><div><h1>Payouts</h1><p class="muted">Your payout on each invoice is what you charge your client minus your price from MithMill.</p></div></div>
    <div class="stack">
      <div class="card card-pad">${payoutTiles(earnings)}</div>
      <div class="charts">
        <div class="card"><div class="card-head"><div><h2>Your prices</h2><div class="muted small">Per mailbox per month</div></div></div>
          <div class="table-wrap"><table><thead><tr><th>Mailbox type</th><th class="num">Your price</th></tr></thead><tbody>
            ${prices.map((p) => `<tr><td>${esc(p.label)}</td><td class="num">${money(p.price === null ? p.standard : p.price)}</td></tr>`).join('')}
          </tbody></table></div></div>
        <div class="card"><div class="card-head"><h2>Payouts received</h2></div>
          ${payouts.length ? `<div class="table-wrap"><table><thead><tr><th>Paid on</th><th>Note</th><th class="num">Amount</th></tr></thead><tbody>
            ${payouts.map((p) => `<tr><td>${fmtDate(p.paid_on)}</td><td>${esc(p.note) || '<span class="muted">—</span>'}</td><td class="num">${money(p.amount)}</td></tr>`).join('')}
          </tbody></table></div>` : '<div class="empty">No payouts yet.</div>'}</div>
      </div>
      <div class="card"><div class="card-head"><h2>Payout per invoice</h2><span class="muted small">${invoices.length} invoice${invoices.length === 1 ? '' : 's'}</span></div>
        ${invoices.length ? `<div class="table-wrap"><table><thead><tr><th>#</th><th>Client</th><th>Date</th><th>Status</th><th class="num">Invoice total</th><th class="num">Your cost</th><th class="num">Your payout</th></tr></thead><tbody>
          ${invoices.map((i) => {
            const payout = i.amount - (i.reseller_cost || 0);
            return `<tr><td><a href="#/admin/invoice/${i.id}">${i.id}</a></td><td>${esc(i.company || i.name || i.email)}<div class="muted small">${esc(i.description)}</div></td>
              <td>${fmtDate(i.issue_date || i.created_at)}</td><td>${badge(i.status)}</td><td class="num">${money(i.amount)}</td>
              <td class="num">${money(i.reseller_cost || 0)}</td><td class="num"><strong class="${payout < 0 ? 'neg' : ''}">${money(payout)}</strong></td></tr>`;
          }).join('')}
        </tbody></table></div>` : '<div class="empty">No invoices yet.</div>'}
      </div>
    </div>`);
}

// ------------------------------------------------------------------ reseller agreement

// Shown to a reseller until they sign the current Reseller Agreement: the full
// text, their details and rates, their name and a signature (drawn or uploaded).
function renderAgreement(ag) {
  const para = (b) => (b.type === 'h2' ? `<h2>${esc(b.text)}</h2>` : b.type === 'h3' ? `<h3>${esc(b.text)}</h3>`
    : b.type === 'li' ? `<li>${esc(b.text)}</li>` : `<p>${esc(b.text)}</p>`);
  // Group consecutive bullets into lists.
  let body = '';
  let inList = false;
  for (const b of ag.blocks) {
    if (b.type === 'li' && !inList) { body += '<ul>'; inList = true; }
    if (b.type !== 'li' && inList) { body += '</ul>'; inList = false; }
    body += para(b);
  }
  if (inList) body += '</ul>';
  const r = ag.reseller;
  $app.innerHTML = `<div class="agree-page"><div class="card agree-card">
    <div class="agree-head"><img src="logo-full.png" alt="MithMill"><div class="muted small">Version ${esc(ag.version)}</div></div>
    <h1>${esc(ag.title)}</h1>
    <p class="muted">Before using your reseller dashboard, please read the agreement below and sign it. A signed PDF copy will be emailed to you and to Mithmill.</p>
    <div class="agree-details">
      <div><span class="muted small">Business</span><strong>${esc(r.brand || '—')}</strong></div>
      <div><span class="muted small">Email</span><strong>${esc(r.email)}</strong></div>
      <div><span class="muted small">Monthly commitment</span><strong>${r.commitment ? `${Number(r.commitment).toLocaleString('en-US')} inboxes` : 'As agreed with Mithmill'}</strong></div>
      ${ag.prices.length ? `<div class="agree-rates"><span class="muted small">Your wholesale rates (per mailbox / month)</span>${ag.prices.map((p) => `<span>${esc(p.label)}: <strong>${money(p.price)}</strong></span>`).join('')}</div>` : ''}
    </div>
    <div class="agree-text" id="agree-text" tabindex="0">${body}</div>
    <form id="agree-form">
      <div class="grid-2">
        <div class="field"><label for="ag-name">Your full name</label><input id="ag-name" name="signer_name" required value="${esc(r.name || '')}" autocomplete="name"></div>
        <div class="field"><label for="ag-title">Title / role (optional)</label><input id="ag-title" name="signer_title" placeholder="e.g. Founder"></div>
      </div>
      <div class="field"><label>Signature</label>
        <div class="seg sig-tabs" role="group"><button type="button" class="on" data-sig="draw">Draw</button><button type="button" data-sig="upload">Upload image</button></div>
        <div class="sig-draw"><canvas id="sig-pad" width="600" height="180" aria-label="Draw your signature"></canvas>
          <div class="row" style="justify-content:space-between"><span class="muted small">Sign with your mouse or finger.</span><button type="button" class="btn btn-sm btn-ghost" id="sig-clear">Clear</button></div></div>
        <div class="sig-upload" hidden><input type="file" id="sig-file" accept="image/png,image/jpeg"><div class="hint">A photo or scan of your signature, PNG or JPG, up to 1 MB.</div>
          <img id="sig-preview" alt="" hidden></div>
      </div>
      <label class="check" style="margin-bottom:14px"><input type="checkbox" id="ag-agree"> I have read and agree to the ${esc(ag.title)} (version ${esc(ag.version)}).</label>
      <div class="error"></div>
      <div class="row" style="justify-content:space-between"><button type="button" class="btn btn-ghost" id="ag-logout">Log out</button><button class="btn btn-primary" type="submit">Sign and continue</button></div>
    </form>
  </div></div>`;

  // Drawing pad.
  const pad = document.getElementById('sig-pad');
  const ctx = pad.getContext('2d');
  ctx.lineWidth = 2.5; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#111827';
  let drawing = false; let drawn = false;
  const pos = (e) => { const b = pad.getBoundingClientRect(); return [(e.clientX - b.left) * (pad.width / b.width), (e.clientY - b.top) * (pad.height / b.height)]; };
  pad.addEventListener('pointerdown', (e) => { drawing = true; pad.setPointerCapture(e.pointerId); ctx.beginPath(); ctx.moveTo(...pos(e)); });
  pad.addEventListener('pointermove', (e) => { if (!drawing) return; ctx.lineTo(...pos(e)); ctx.stroke(); drawn = true; });
  ['pointerup', 'pointercancel'].forEach((t) => pad.addEventListener(t, () => { drawing = false; }));
  document.getElementById('sig-clear').onclick = () => { ctx.clearRect(0, 0, pad.width, pad.height); drawn = false; };

  let mode = 'draw'; let uploaded = null;
  document.querySelectorAll('[data-sig]').forEach((b) => {
    b.onclick = () => {
      mode = b.dataset.sig;
      document.querySelectorAll('[data-sig]').forEach((x) => x.classList.toggle('on', x === b));
      document.querySelector('.sig-draw').hidden = mode !== 'draw';
      document.querySelector('.sig-upload').hidden = mode !== 'upload';
    };
  });
  document.getElementById('sig-file').onchange = (e) => {
    const file = e.target.files[0];
    uploaded = null;
    if (!file) return;
    if (file.size > 1024 * 1024) { toast('The image must be 1 MB or smaller'); e.target.value = ''; return; }
    const reader = new FileReader();
    reader.onload = () => { uploaded = reader.result; const img = document.getElementById('sig-preview'); img.src = uploaded; img.hidden = false; };
    reader.readAsDataURL(file);
  };
  document.getElementById('ag-logout').onclick = async () => {
    await api('POST', '/api/auth/logout');
    Object.assign(state, { me: null, agreementOk: false });
    go('#/login');
  };
  onSubmit(document.getElementById('agree-form'), async (d) => {
    if (!document.getElementById('ag-agree').checked) throw new Error('Tick the box to confirm you agree');
    let signature = null;
    if (mode === 'draw') {
      if (!drawn) throw new Error('Draw your signature in the box, or upload an image');
      // White background so the signature shows on any PDF viewer.
      const c = document.createElement('canvas'); c.width = pad.width; c.height = pad.height;
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(pad, 0, 0);
      signature = c.toDataURL('image/png');
    } else {
      if (!uploaded) throw new Error('Choose an image of your signature');
      signature = uploaded;
    }
    await api('POST', '/api/reseller/agreement', { signer_name: d.signer_name, signer_title: d.signer_title, signature, agree: true });
    state.agreementOk = true;
    toast('Thank you! Your signed agreement has been emailed to you.');
    go('#/admin/orders');
    route();
  });
}

// ------------------------------------------------------------------ locations (owner)

const flag = (cc) => (/^[A-Z]{2}$/.test(cc || '') ? String.fromCodePoint(...[...cc].map((c) => 127397 + c.charCodeAt(0))) : '');
const KIND_LABEL = { invite: 'Accepted invite', login: 'Logged in', reset: 'Reset password', vpn_blocked: 'Blocked: VPN on' };

// Owner's "Portal access" switches (Locations and Clients): off blocks them from the portal until turned back on.
function wireAccessToggles() {
  document.querySelectorAll('input[data-access]').forEach((c) => {
    c.onchange = async () => {
      const who = c.getAttribute('aria-label').replace('Portal access for ', '');
      if (!c.checked && !confirm(`Block ${who} from the portal? They're logged out right away and can't log in until you turn access back on. Emails (invoices, reminders) still go out.`)) { c.checked = true; return; }
      try {
        await api('PATCH', `/api/admin/access/${c.dataset.access}`, { blocked: !c.checked });
        const row = c.closest('tr');
        if (row && row.dataset.access) row.dataset.access = c.checked ? 'on' : 'blocked';
        const label = c.closest('.access-toggle');
        if (label) { const t = label.lastElementChild; t.textContent = c.checked ? 'Portal access' : 'Access blocked'; t.className = `small ${c.checked ? 'muted' : 'access-off'}`; }
        const cl = (state.admin && state.admin.clients || []).find((x) => String(x.id) === c.dataset.access);
        if (cl) cl.access_blocked = !c.checked;
        toast(c.checked ? 'Portal access turned back on' : 'Portal access blocked');
      } catch (ex) { c.checked = !c.checked; toast(ex.message); }
    };
  });
}

// Owner-only "Block VPN" switch for invite forms.
// "CC & BCC on invoice emails" switch; turned on, it shows the two address fields.
const ccToggle = (cc = '', bcc = '') => {
  const on = Boolean(cc || bcc);
  return `<div class="cc-box ${on ? 'on' : ''}"><label class="sep-toggle"><span class="switch"><input type="checkbox" name="cc_on" ${on ? 'checked' : ''}><span></span></span>
    <span><strong>CC &amp; BCC on invoice emails</strong><span class="muted small">Invoices, renewal reminders and payment receipts also go to these addresses.</span></span></label>
    <div class="cc-fields grid-2" ${on ? '' : 'hidden'}>
      <div class="field"><label>CC <span class="muted small">(seen by everyone)</span></label><input name="invoice_cc" value="${esc(cc)}" placeholder="accounts@client.com, boss@client.com" autocomplete="off"></div>
      <div class="field"><label>BCC <span class="muted small">(hidden copy)</span></label><input name="invoice_bcc" value="${esc(bcc)}" placeholder="you@mithmill.com" autocomplete="off"></div>
    </div></div>`;
};
function wireCcToggle(root) {
  root.querySelectorAll('.cc-box').forEach((box) => {
    const sw = box.querySelector('[name=cc_on]');
    sw.onchange = () => {
      box.classList.toggle('on', sw.checked);
      box.querySelector('.cc-fields').hidden = !sw.checked;
      if (sw.checked) box.querySelector('[name=invoice_cc]').focus();
    };
  });
}
const ccBody = (d) => ({ ...d, cc_on: d.cc_on === 'on' });
const vpnToggle = () => `<label class="sep-toggle"><span class="switch"><input type="checkbox" name="block_vpn"><span></span></span>
  <span><strong>Block VPN</strong><span class="muted small">They can't accept the invite or log in while a VPN or proxy is on, so you see where they really are (Locations).</span></span></label>`;

// Where each client, reseller and team member accepted their invite and logs
// in from, with the owner's per-person "Block VPN" switch.
function renderLocations({ people }) {
  const byCountry = {};
  people.filter((p) => p.country).forEach((p) => { byCountry[p.country] = (byCountry[p.country] || { n: 0, cc: p.country_code }); byCountry[p.country].n += 1; });
  const countries = Object.entries(byCountry).sort((a, b) => b[1].n - a[1].n);
  const type = (p) => (p.role === 'reseller' ? 'reseller' : p.role === 'staff' ? 'team' : 'client');
  const typeLabel = { client: 'Client', reseller: 'Reseller', team: 'Team member' };
  const typeBadge = { client: 'b-active', reseller: 'b-in_progress', team: 'b-pending' };
  shell(ADMIN_TABS, '#/admin/locations', `
    <div class="page-head"><div><h1>Client / reseller locations</h1><p class="muted">Approximate city and country from where each client, reseller and team member accepted their invite and logs in. Turn on <strong>Block VPN</strong> for anyone who must connect without a VPN, so their real location shows. Only you can see this page.</p></div></div>
    <div class="stack">
      ${countries.length ? `<div class="card card-pad"><div class="country-chips">${countries.map(([c, v]) => `<span class="chip">${flag(v.cc)} ${esc(c)} <strong>${v.n}</strong></span>`).join('')}</div></div>` : ''}
      <div class="card">
        ${people.length ? filterBar('locations', [
          { name: 'type', label: 'Type: all', options: [['client', 'Clients'], ['reseller', 'Resellers'], ['team', 'Team members']] },
          { name: 'access', label: 'Access: any', options: [['on', 'Access on'], ['blocked', 'Access blocked']] },
          { name: 'vpn', label: 'Block VPN: any', options: [['on', 'Block VPN on'], ['off', 'Block VPN off']] },
          { name: 'country', label: 'Country: any', options: [...countries.map(([c]) => [c, c]), ['__none', 'Unknown']] },
        ]) : ''}
        ${people.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Profile</th><th>Type</th><th title="Turn off to block them from the portal for now">Portal access</th><th title="Can't accept the invite, log in or use the portal over a VPN or proxy">Block VPN</th><th>City</th><th>Country</th><th>Last IP</th><th>Joined</th><th>Last login</th><th class="num">Logins</th><th></th></tr></thead>
          <tbody>${people.map((p) => `<tr data-id="${p.id}" data-search="${searchText(p.name, p.company, p.email, p.city, p.country, p.reseller_name)}"
              data-type="${type(p)}" data-access="${p.access_blocked ? 'blocked' : 'on'}" data-vpn="${p.block_vpn ? 'on' : 'off'}" data-country="${esc(p.country || '__none')}">
            <td>${p.role === 'staff' ? `<strong>${esc(p.name || p.email)}</strong><div class="muted small">${esc(p.email)}</div>`
              : `<strong>${esc(p.company || p.name || p.email)}</strong><div class="muted small">${p.company && p.name ? `${esc(p.name)} · ` : ''}${esc(p.email)}</div>`}
              ${p.reseller_name ? `<div class="muted small">via reseller ${esc(p.reseller_name)}</div>` : ''}</td>
            <td><span class="badge ${typeBadge[type(p)]}">${typeLabel[type(p)]}</span>${p.password_set ? '' : '<div class="muted small">Not joined yet</div>'}</td>
            <td><label class="switch" title="Portal access"><input type="checkbox" data-access="${p.id}" aria-label="Portal access for ${esc(p.email)}" ${p.access_blocked ? '' : 'checked'}><span></span></label>
              ${p.access_blocked ? '<div class="access-off small">Blocked</div>' : ''}</td>
            <td><label class="switch" title="Block VPN"><input type="checkbox" data-block-vpn="${p.id}" aria-label="Block VPN for ${esc(p.email)}" ${p.block_vpn ? 'checked' : ''}><span></span></label>
              ${p.vpn_blocked ? `<div class="vpn-hits small">${p.vpn_blocked} blocked</div>` : ''}</td>
            <td>${esc(p.city) || '<span class="muted">—</span>'}${p.region && p.region !== p.city ? `<div class="muted small">${esc(p.region)}</div>` : ''}</td>
            <td>${p.country ? `${flag(p.country_code)} ${esc(p.country)}` : '<span class="muted">Unknown</span>'}${p.countries > 1 ? `<div class="muted small">${p.countries} countries seen</div>` : ''}</td>
            <td class="small">${esc(p.last_ip || '—')}</td>
            <td>${p.joined_at ? fmtDate(p.joined_at) : '<span class="muted">—</span>'}</td>
            <td>${p.last_seen ? fmtWhen(p.last_seen) : '<span class="muted">Not since tracking began</span>'}</td>
            <td class="num">${p.logins}</td>
            <td><div class="row" style="flex-wrap:nowrap;gap:6px"><button class="btn btn-sm" data-history="${p.id}">History</button>${watchBtn(p.id)}</div></td>
          </tr>
          <tr data-for="${p.id}" class="loc-history" hidden><td colspan="11"><div class="muted small">Loading…</div></td></tr>`).join('')}</tbody></table></div>`
          : '<div class="empty">No clients, resellers or team members yet.</div>'}
      </div>
      <p class="muted small">Locations are looked up from IP addresses, so they're approximate: VPNs, mobile networks and company proxies can show a nearby city or another country. Recording started when this page was added; earlier logins aren't included.</p>
    </div>`);
  wireFilterBar('locations');
  wireAccessToggles();
  document.querySelectorAll('[data-block-vpn]').forEach((c) => {
    c.onchange = async () => {
      try {
        await api('PATCH', `/api/admin/locations/${c.dataset.blockVpn}`, { block_vpn: c.checked });
        c.closest('tr').dataset.vpn = c.checked ? 'on' : 'off';
        toast(c.checked ? 'Block VPN on: they must turn off their VPN to connect' : 'Block VPN off');
      } catch (ex) { c.checked = !c.checked; toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-history]').forEach((b) => {
    b.onclick = async () => {
      const row = document.querySelector(`tr[data-for="${b.dataset.history}"]`);
      row.hidden = !row.hidden;
      if (row.hidden || row.dataset.loaded) return;
      try {
        const { events } = await api('GET', `/api/admin/locations/${b.dataset.history}`);
        row.dataset.loaded = '1';
        row.firstElementChild.innerHTML = events.length ? `<table class="sub-table"><thead><tr><th>When</th><th>What</th><th>Location</th><th>IP</th><th>Device</th></tr></thead><tbody>
          ${events.map((e) => `<tr${e.kind === 'vpn_blocked' ? ' class="vpn-row"' : ''}><td>${fmtWhen(e.created_at)}</td><td>${KIND_LABEL[e.kind] || esc(e.kind)}${e.vpn === false ? ' <span class="muted small">· no VPN</span>' : ''}</td>
            <td>${e.country ? `${flag(e.country_code)} ${esc([e.city, e.region, e.country].filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(', '))}` : '<span class="muted">Unknown</span>'}</td>
            <td class="small">${esc(e.ip)}</td><td class="small muted">${esc(deviceOf(e.user_agent))}</td></tr>`).join('')}</tbody></table>`
          : '<div class="muted small">No activity recorded yet.</div>';
      } catch (ex) { row.firstElementChild.textContent = ex.message; }
    };
  });
}

// "Chrome on Windows" from a user-agent string.
function deviceOf(ua) {
  const s = String(ua || '');
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Chrome\//.test(s) ? 'Chrome' : /Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : '';
  const os = /Windows/.test(s) ? 'Windows' : /iPhone|iPad/.test(s) ? 'iOS' : /Android/.test(s) ? 'Android' : /Mac OS X/.test(s) ? 'macOS' : /Linux/.test(s) ? 'Linux' : '';
  return [browser, os].filter(Boolean).join(' on ') || '—';
}

// ------------------------------------------------------------------ mailboxes

// Mailbox logins with the password hidden until Show. pwUrl(id) fetches one
// password; admin adds the batch column and Delete / admin switch.
const CONN_LABEL = { queued: 'Queued', running: 'Connecting…', connected: 'Connected', failed: 'Failed', authorize: 'Needs approval', desk: 'At the desk' };
const CONN_ICON = { queued: 'clock', running: 'refresh', connected: 'check', failed: 'x', authorize: 'lock', desk: 'team' };
// authorize: consent-based sequencers (PlusVibe). The client opens the link,
// signs in as this mailbox and clicks Allow; the server confirms it.
const connChips = (m, { client = false } = {}) => (m.connections || []).map((c) => `<span class="conn-chip conn-${c.status}" title="${esc(c.error || '')}"><img class="conn-logo" src="/brand-logo/${encodeURIComponent(c.provider || 'other')}" alt=""><span>${esc(c.label)}</span><span class="conn-st">${icon(CONN_ICON[c.status] || 'clock')}${c.status !== 'connected' ? (CONN_LABEL[c.status] || c.status) : ''}</span></span>${c.status === 'failed' && c.error ? `<details class="conn-why"><summary>Why it failed</summary><div class="small conn-err">${esc(c.error)}</div></details>` : ''}${c.status === 'authorize' && client ? `<div class="conn-auth"><a class="btn btn-sm btn-primary" href="/api/sequencers/${encodeURIComponent(c.sequencer_id)}/authorize/${encodeURIComponent(m.id)}" target="_blank" rel="noopener noreferrer" title="Sign in as ${esc(m.email)} and click Allow">${icon('lock')} Authorize${/Approve with (Google|Microsoft)/.test(c.error || '') ? ` with ${esc(c.error.match(/Approve with (Google|Microsoft)/)[1])}` : ` ${esc(m.email.split('@')[0])}`}</a>${c.error ? `<div class="small muted">${esc(c.error)}</div>` : ''}</div>` : ''}`).join('');

// Where a mailbox lives: the domain's DNS check, else its type (Azure is Microsoft).
// The mailbox's own type decides; the domain's MX only fills in when the type is unknown
// (a domain can list both Outlook and Google MX records).
function mailKind(m) {
  const b = brandOf(m.inbox_type, m.inbox_label).brand;
  const own = b === 'azure' ? 'microsoft' : b === 'google' || b === 'microsoft' ? b : '';
  return own || (['google', 'microsoft'].includes(m.mx_detected) ? m.mx_detected : '');
}

// The 2FA cell: the mailbox's live authenticator code, fetched on click.
function otpCell(m, admin) {
  const set = admin ? `<button class="pw-btn" data-otp-set="${m.id}" data-email="${esc(m.email)}" data-has="${m.has_2fa ? 1 : ''}" title="${m.has_2fa ? 'Change or remove the 2FA key' : 'Add the 2FA key'}" aria-label="${m.has_2fa ? 'Change' : 'Add'} 2FA key for ${esc(m.email)}">${icon(m.has_2fa ? 'edit' : 'plus')}</button>` : '';
  if (!m.has_2fa) return admin ? `<div class="otp otp-none"><span class="muted small">Not set</span>${set}</div>` : '<span class="muted small">—</span>';
  if (!admin && m.batch_cancelled) return '<span class="muted small" title="This mailbox\'s batch is cancelled">—</span>';
  return `<div class="otp" data-otp="${m.id}">
    <button type="button" class="otp-show" data-otp-show="${m.id}" title="Show the current 2FA code" aria-label="Show 2FA code for ${esc(m.email)}">${icon('key')}<span>Get code</span></button>
    <span class="otp-live" hidden><span class="otp-code mono" aria-live="polite"></span><span class="otp-ring" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><circle class="otp-arc" cx="12" cy="12" r="10" pathLength="100"/></svg><span class="otp-sec"></span></span></span>
    <button class="pw-btn" data-otp-copy="${m.id}" title="Copy the 2FA code" aria-label="Copy 2FA code for ${esc(m.email)}">${icon('copy')}</button>${set}</div>`;
}

// App password cell (beta clients): masked with show/copy once made; progress or the reason it failed.
function appPwCell(m) {
  if (['queued', 'running'].includes(m.app_pw_status)) return `<span class="pill pill-run"><span class="spin"></span>${m.app_pw_status === 'running' ? 'Creating…' : 'Queued'}</span>`;
  const fail = m.app_pw_status === 'failed' ? `<span class="pill pill-bad" title="${esc(m.app_pw_error || '')}">Failed</span><div class="muted small mb-apw-err">${esc(m.app_pw_error || '')}</div>` : '';
  const can = m.has_2fa && mailKind(m) !== 'microsoft';
  const mk = can ? `<button type="button" class="btn btn-sm" data-make-apw="${m.id}" title="Sign in and create an app password for ${esc(m.email)}">${icon('key')}${m.has_app_pw || fail ? 'New' : 'Create'}</button>` : '';
  if (!m.has_app_pw) return (fail + mk) || '<span class="muted small" title="Needs the mailbox\'s 2FA key">—</span>';
  return `<div class="mb-pw"><span class="mono mb-pw-val">••••••••••</span>
    <button class="pw-btn" data-show-apw="${m.id}" title="Show app password" aria-label="Show app password for ${esc(m.email)}">${icon('eye')}</button>
    <button class="pw-btn" data-copy-apw="${m.id}" title="Copy app password" aria-label="Copy app password for ${esc(m.email)}">${icon('copy')}</button></div>${fail}${mk}`;
}

function mailboxTable(rows, { pwUrl, admin = false, types = [], select = false, conns = false, tagById = null, appPw = false, manage = false }) {
  const twofa = !manage && (admin || rows.some((m) => m.has_2fa && !m.batch_cancelled));
  if (manage) appPw = false;
  const chips = (m) => (tagById && (m.tag_ids || []).length ? `<div class="dtags mb-tags">${m.tag_ids.map((id) => tagById.get(id)).filter(Boolean).map((t) => `<span class="dtag dtag-${esc(t.color)}" data-mb-tagfilter="${t.id}" title="Show only ${esc(t.name)}">${esc(t.name)}</span>`).join('')}</div>` : '');
  if (!rows.length) return '';
  const typeCell = (m) => (admin
    ? `<select class="dom-type" data-mb-type="${m.id}" aria-label="Mailbox type for ${esc(m.email)}"><option value="">Not set</option>${types.map((t) => `<option value="${esc(t.inbox_type)}" ${t.inbox_type === m.inbox_type ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</select>`
    : typeChip(m.inbox_type, m.inbox_label));
  return `<div class="table-wrap mb-wrap"><table class="mb-table">
    <thead><tr>${select ? '<th class="mb-chk"><input type="checkbox" id="mb-all" aria-label="Select all"></th>' : ''}<th>Mailbox</th><th>Role</th>${manage ? '' : '<th>Password</th>'}${twofa ? '<th>2FA code</th>' : ''}${appPw ? '<th>App password</th>' : ''}<th>Type</th><th class="mb-created">Created</th>${conns ? '<th>Sequencers</th>' : ''}${admin ? '<th>Batch</th><th>Admin</th><th></th>' : ''}${manage ? '<th class="mb-manage-h" aria-label="Manage"></th>' : ''}</tr></thead>
    <tbody>${rows.map((m) => `<tr data-mb="${m.id}"  data-kind="${mailKind(m)}" data-type="${esc(m.inbox_type || '')}" data-tags="${(m.tag_ids || []).join(' ')}" data-search="${searchText(m.email, m.batch_name)}" data-seqs="${(m.connections || []).filter((c) => c.status === 'connected').map((c) => c.sequencer_id).join(' ')}" class="${m.is_admin ? 'mb-is-admin' : ''}">
      ${select ? `<td class="mb-chk"><input type="checkbox" class="mb-sel" value="${m.id}" aria-label="Select ${esc(m.email)}"></td>` : ''}
      <td class="mb-main"><div class="mb-email">${mailboxAvatar(m.email, m.inbox_type, m.inbox_label)}
        <span class="mb-addr" title="${esc(m.email)}"><span class="mb-local">${esc(m.email.split('@')[0])}</span><span class="mb-dom">@${esc(m.email.split('@').slice(1).join('@'))}</span></span>
        <button class="icon-btn icon-btn-sm mb-copy" data-copy-text="${esc(m.email)}" title="Copy email" aria-label="Copy ${esc(m.email)}">${icon('copy')}</button></div>${chips(m)}</td>
      <td class="mb-role">${m.is_admin ? `<span class="role-pill role-admin">${icon('shield')}Admin</span>` : '<span class="role-pill">User</span>'}</td>
      ${manage ? '' : `<td><div class="mb-pw"><span class="mono mb-pw-val">••••••••••</span>
        <button class="pw-btn" data-show-pw="${m.id}" title="Show password" aria-label="Show password for ${esc(m.email)}">${icon('eye')}</button>
        <button class="pw-btn" data-copy-pw="${m.id}" title="Copy password" aria-label="Copy password for ${esc(m.email)}">${icon('copy')}</button></div></td>`}
      ${twofa ? `<td class="mb-otp">${otpCell(m, admin)}</td>` : ''}
      ${appPw ? `<td class="mb-apw">${appPwCell(m)}</td>` : ''}
      <td class="mb-type">${typeCell(m)}</td>
      <td class="small mb-created">${m.created_on ? fmtDate(String(m.created_on).slice(0, 10)) : '<span class="muted">—</span>'}</td>
      ${conns ? `<td class="mb-conns">${connChips(m, { client: !admin }) || '<span class="muted small">—</span>'}</td>` : ''}
      ${admin ? `<td class="small">${m.order_id ? esc(m.batch_name || `#${m.order_id}`) : '<span class="muted">—</span>'}</td>
        <td><label class="switch switch-sm" title="Admin mailbox"><input type="checkbox" data-mb-admin="${m.id}" aria-label="Admin: ${esc(m.email)}" ${m.is_admin ? 'checked' : ''}><span></span></label></td>
        <td><button class="btn btn-sm btn-ghost" data-mb-del="${m.id}" data-email="${esc(m.email)}">Delete</button></td>` : ''}
      ${manage ? `<td class="mb-manage"><button type="button" class="btn btn-sm" data-mb-manage="${m.id}" aria-label="Manage ${esc(m.email)}">${icon('settings')}Manage${['queued', 'running'].includes(m.app_pw_status) || ['queued', 'running'].includes(m.pw_status) ? '<span class="spin"></span>' : ''}</button></td>` : ''}
    </tr>`).join('')}</tbody></table></div>`;
}

function wireMailboxTable(pwUrl) {
  const cache = {};
  const getPw = async (id) => (cache[id] = cache[id] || (await api('GET', pwUrl(id))).password);
  const copy = async (text, what) => {
    try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { toast(`Couldn't copy. Select it and copy it yourself.`); }
  };
  document.querySelectorAll('[data-show-pw]').forEach((b) => {
    b.onclick = async () => {
      const val = b.parentElement.querySelector('.mb-pw-val');
      const box = b.parentElement;
      if (b.dataset.shown) { val.textContent = '••••••••••'; b.innerHTML = icon('eye'); b.title = 'Show password'; box.classList.remove('shown'); delete b.dataset.shown; return; }
      try { val.textContent = await getPw(b.dataset.showPw); b.innerHTML = icon('eyeOff'); b.title = 'Hide password'; box.classList.add('shown'); b.dataset.shown = '1'; } catch (ex) { toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-copy-pw]').forEach((b) => {
    b.onclick = async () => { try { await copy(await getPw(b.dataset.copyPw), 'Password'); } catch (ex) { toast(ex.message); } };
  });
  document.querySelectorAll('[data-copy-text]').forEach((b) => { b.onclick = () => copy(b.dataset.copyText, 'Email'); });
  const apwCache = {};
  const getApw = async (id) => (apwCache[id] = apwCache[id] || (await api('GET', pwUrl(id).replace(/\/password$/, '/app-password'))).password);
  document.querySelectorAll('[data-show-apw]').forEach((b) => {
    b.onclick = async () => {
      const val = b.parentElement.querySelector('.mb-pw-val');
      if (b.dataset.shown) { val.textContent = '••••••••••'; b.innerHTML = icon('eye'); delete b.dataset.shown; return; }
      try { val.textContent = await getApw(b.dataset.showApw); b.innerHTML = icon('eyeOff'); b.dataset.shown = '1'; } catch (ex) { toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-copy-apw]').forEach((b) => {
    b.onclick = async () => { try { await copy(await getApw(b.dataset.copyApw), 'App password'); } catch (ex) { toast(ex.message); } };
  });
  wireOtp((id) => pwUrl(id).replace(/\/password$/, '/code'), copy);
  const search = document.getElementById('mb-search');
  if (search) {
    search.oninput = () => {
      const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
      document.querySelectorAll('tr[data-mb]').forEach((tr) => { tr.hidden = !words.every((w) => tr.dataset.search.includes(w)); });
    };
  }
}

// Client: the Manage drawer for one mailbox (slides in from the right).
// Overview / Credentials (password, live 2FA code, app password) / Password
// (change it in Google; the client confirms their portal password first).
function genPassword(n = 14) {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!@#$%&*?'];
  const all = sets.join('');
  const pick = (str) => str[crypto.getRandomValues(new Uint32Array(1))[0] % str.length];
  const out = sets.map(pick);
  while (out.length < n) out.push(pick(all));
  for (let i = out.length - 1; i > 0; i -= 1) { const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1); [out[i], out[j]] = [out[j], out[i]]; }
  return out.join('');
}
function openMailboxDrawer(m0, { onClose } = {}) {
  let m = m0;
  let tab = 'overview';
  let verified = '';
  let poll = null;
  let pwCache = null;
  let apwCache = null;
  const busyOf = (x) => ['queued', 'running'].includes(x.app_pw_status) || ['queued', 'running'].includes(x.pw_status);
  const google = () => mailKind(m) !== 'microsoft';
  const canChange = () => Boolean(state.appPw && google() && m.has_2fa && !m.batch_cancelled);
  const dlg = document.createElement('dialog');
  dlg.className = 'mbd';
  dlg.setAttribute('aria-label', `Manage ${m.email}`);
  document.body.appendChild(dlg);
  const copy = async (text, what) => {
    try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { toast('Couldn\'t copy. Select it and copy it yourself.'); }
  };
  const row = (label, val) => `<div class="mbd-row"><div class="mbd-label">${label}</div><div class="mbd-val">${val}</div></div>`;
  const secret = (kind, label) => `<div class="mb-pw mbd-secret"><span class="mono mb-pw-val" data-val="${kind}">••••••••••</span>
    <button type="button" class="pw-btn" data-mbd-show="${kind}" title="Show ${label}" aria-label="Show ${label}">${icon('eye')}</button>
    <button type="button" class="pw-btn" data-mbd-copy="${kind}" title="Copy ${label}" aria-label="Copy ${label}">${icon('copy')}</button></div>`;
  const pwState = () => {
    if (m.pw_status === 'queued') return `<div class="mbd-note mbd-run"><span class="spin"></span>Password change queued. We sign in to Google as this mailbox and change it (about a minute).</div>`;
    if (m.pw_status === 'running') return `<div class="mbd-note mbd-run"><span class="spin"></span>Changing the password in Google…</div>`;
    if (m.pw_status === 'failed') return `<div class="mbd-note mbd-bad">${icon('alert')}<div><strong>The last change didn't go through.</strong> The old password still works.<div class="small">${esc(m.pw_error || '')}</div></div></div>`;
    if (m.pw_status === 'done' && m.pw_at) return `<div class="mbd-note mbd-ok">${icon('check')}Password changed ${esc(fmtDate(String(m.pw_at).slice(0, 10)))}. The Credentials tab shows the new one.</div>`;
    return '';
  };
  const panels = {
    overview: () => `
      ${row('Email', `<span class="mono">${esc(m.email)}</span> <button type="button" class="icon-btn icon-btn-sm" data-mbd-copytext="${esc(m.email)}" aria-label="Copy email">${icon('copy')}</button>`)}
      ${row('Role', m.is_admin ? `<span class="role-pill role-admin">${icon('shield')}Admin</span>` : '<span class="role-pill">User</span>')}
      ${row('Type', typeChip(m.inbox_type, m.inbox_label))}
      ${row('Created', m.created_on ? esc(fmtDate(String(m.created_on).slice(0, 10))) : '<span class="muted">—</span>')}
      ${m.batch_name || m.order_id ? row('Batch', esc(m.batch_name || `#${m.order_id}`)) : ''}
      ${row('2FA', m.has_2fa ? `<span class="pill pill-ok">${icon('check')}On</span>` : '<span class="muted">Not set</span>')}
      ${state.appPw && google() ? row('App password', m.has_app_pw ? `<span class="pill pill-ok">${icon('check')}Created</span>` : ['queued', 'running'].includes(m.app_pw_status) ? '<span class="pill pill-run"><span class="spin"></span>Creating…</span>' : '<span class="muted">None yet</span>') : ''}
      ${row('Sequencers', connChips(m, { client: true }) || '<span class="muted">Not connected</span>')}`,
    credentials: () => `
      <div class="mbd-sec"><h3>Password</h3>${secret('pw', 'password')}</div>
      <div class="mbd-sec"><h3>2FA code</h3>${m.has_2fa && !m.batch_cancelled ? `${otpCell(m, false)}<p class="muted small">The live code from the mailbox's authenticator. It refreshes every 30 seconds.</p>` : '<p class="muted small">This mailbox has no 2FA key with us.</p>'}</div>
      ${state.appPw && google() ? `<div class="mbd-sec"><h3>App password</h3>
        ${m.has_app_pw ? secret('apw', 'app password') : ''}
        ${['queued', 'running'].includes(m.app_pw_status) ? `<div class="mbd-note mbd-run"><span class="spin"></span>${m.app_pw_status === 'running' ? 'Creating the app password in Google…' : m.app_pw_error ? esc(m.app_pw_error) : 'Queued. We sign in and create it (about a minute).'}</div>`
          : `${m.app_pw_status === 'failed' ? `<div class="mbd-note mbd-bad">${icon('alert')}<div><strong>Couldn't create it.</strong><div class="small">${esc(m.app_pw_error || '')}</div></div></div>` : ''}
            ${m.has_2fa ? `<button type="button" class="btn btn-sm" data-mbd-apw>${icon('key')}${m.has_app_pw ? 'Create a new app password' : 'Create app password'}</button>` : '<p class="muted small">Needs the mailbox\'s 2FA key.</p>'}`}
        <p class="muted small">For sequencers and apps that sign in with SMTP/IMAP. ${m.app_pw_at ? `Last created ${esc(fmtDate(String(m.app_pw_at).slice(0, 10)))}.` : ''}</p></div>` : ''}`,
    password: () => {
      if (!canChange()) return `<p class="muted">${!google() ? 'Password changes here are for Google mailboxes for now.' : !m.has_2fa ? 'This mailbox needs its 2FA key before we can change its password.' : 'Password changes aren\'t available for this mailbox.'}</p>`;
      const st = pwState();
      if (['queued', 'running'].includes(m.pw_status)) return st;
      if (!verified) {
        return `${st}<form class="mbd-form" id="mbd-verify">
          <div class="mbd-lock">${icon('lock')}<div><strong>Confirm it's you</strong><div class="muted small">Enter your Mithmill portal login password to change this mailbox's password.</div></div></div>
          <div class="field"><label for="mbd-portal">Your portal password</label><input id="mbd-portal" name="password" type="password" autocomplete="current-password" required></div>
          <div class="row"><button class="btn btn-primary" type="submit">Continue</button></div><div class="error"></div></form>`;
      }
      return `${st}<form class="mbd-form" id="mbd-chpw">
        <p class="muted small" style="margin-top:0">We sign in to Google as <strong>${esc(m.email)}</strong> and set this password. Anything signed in with the old one (sequencers, apps) will need the new one.</p>
        <div class="field"><label for="mbd-new">New password</label>
          <div class="mbd-newpw"><input id="mbd-new" name="new_password" type="password" minlength="8" maxlength="100" autocomplete="new-password" required>
          <button type="button" class="pw-btn" id="mbd-eye" title="Show" aria-label="Show the new password">${icon('eye')}</button>
          <button type="button" class="btn btn-sm" id="mbd-gen">${icon('refresh')}Generate</button></div>
          <div class="muted small">At least 8 characters, no spaces. Mix letters, numbers and symbols.</div></div>
        <div class="field"><label for="mbd-new2">Type it again</label><input id="mbd-new2" name="confirm" type="password" minlength="8" maxlength="100" autocomplete="new-password" required></div>
        <div class="row"><button class="btn btn-primary" type="submit">${icon('key')}Change password</button></div><div class="error"></div></form>`;
    },
  };
  const tabs = [['overview', 'Overview'], ['credentials', 'Credentials'], ...(state.appPw && google() ? [['password', 'Change password']] : [])];
  const paint = () => {
    dlg.innerHTML = `<div class="mbd-head">
        <div class="mbd-id">${mailboxAvatar(m.email, m.inbox_type, m.inbox_label)}<div class="mbd-title"><div class="mbd-email" title="${esc(m.email)}">${esc(m.email)}</div>
          <div class="mbd-sub">${typeChip(m.inbox_type, m.inbox_label)}${m.is_admin ? `<span class="role-pill role-admin">${icon('shield')}Admin</span>` : ''}</div></div></div>
        <button type="button" class="icon-btn" data-mbd-close aria-label="Close">${icon('close')}</button></div>
      <div class="mbd-tabs" role="tablist">${tabs.map(([k, l]) => `<button type="button" role="tab" class="mbd-tab${k === tab ? ' on' : ''}" aria-selected="${k === tab}" data-mbd-tab="${k}">${l}</button>`).join('')}</div>
      <div class="mbd-body" role="tabpanel">${panels[tab]()}</div>`;
    wire();
  };
  const refresh = async () => {
    const { mailboxes } = await api('GET', '/api/mailboxes');
    const fresh = (mailboxes || []).find((x) => x.id === m.id);
    if (fresh) { const pwChanged = fresh.pw_status !== m.pw_status; m = fresh; if (pwChanged) pwCache = null; apwCache = fresh.has_app_pw ? apwCache : null; }
  };
  const schedule = () => {
    clearTimeout(poll);
    if (!busyOf(m)) return;
    poll = setTimeout(async () => {
      if (!dlg.open) return;
      const before = `${m.app_pw_status}|${m.pw_status}`;
      try { await refresh(); } catch { /* try again next time */ }
      if (`${m.app_pw_status}|${m.pw_status}` !== before) { if (m.app_pw_status === 'done') apwCache = null; paint(); } else schedule();
    }, 6000);
  };
  function wire() {
    dlg.querySelector('[data-mbd-close]').onclick = () => dlg.close();
    dlg.querySelectorAll('[data-mbd-tab]').forEach((b) => { b.onclick = () => { tab = b.dataset.mbdTab; paint(); }; });
    dlg.querySelectorAll('[data-mbd-copytext]').forEach((b) => { b.onclick = () => copy(b.dataset.mbdCopytext, 'Email'); });
    const get = async (kind) => {
      if (kind === 'pw') return (pwCache = pwCache || (await api('GET', `/api/mailboxes/${m.id}/password`)).password);
      return (apwCache = apwCache || (await api('GET', `/api/mailboxes/${m.id}/app-password`)).password);
    };
    dlg.querySelectorAll('[data-mbd-show]').forEach((b) => {
      b.onclick = async () => {
        const val = b.parentElement.querySelector('.mb-pw-val');
        if (b.dataset.shown) { val.textContent = '••••••••••'; b.innerHTML = icon('eye'); b.parentElement.classList.remove('shown'); delete b.dataset.shown; return; }
        try { val.textContent = await get(b.dataset.mbdShow); b.innerHTML = icon('eyeOff'); b.parentElement.classList.add('shown'); b.dataset.shown = '1'; } catch (ex) { toast(ex.message); }
      };
    });
    dlg.querySelectorAll('[data-mbd-copy]').forEach((b) => {
      b.onclick = async () => { try { await copy(await get(b.dataset.mbdCopy), b.dataset.mbdCopy === 'pw' ? 'Password' : 'App password'); } catch (ex) { toast(ex.message); } };
    });
    if (dlg.querySelector('[data-otp]')) wireOtp((id) => `/api/mailboxes/${id}/code`, copy);
    const apw = dlg.querySelector('[data-mbd-apw]');
    if (apw) apw.onclick = async () => {
      apw.disabled = true;
      try {
        const r = await api('POST', '/api/mailboxes/app-passwords', { ids: [m.id] });
        toast(r.queued ? 'Creating the app password in the background (about a minute)' : 'This one is already in progress');
        await refresh(); paint();
      } catch (ex) { toast(ex.message); apw.disabled = false; }
    };
    const vf = dlg.querySelector('#mbd-verify');
    if (vf) {
      setTimeout(() => vf.querySelector('input').focus(), 50);
      onSubmit(vf, async (d) => {
        await api('POST', '/api/auth/verify-password', { password: d.password });
        verified = d.password;
        paint();
      });
    }
    const cf = dlg.querySelector('#mbd-chpw');
    if (cf) {
      const a = cf.querySelector('#mbd-new');
      const b2 = cf.querySelector('#mbd-new2');
      setTimeout(() => a.focus(), 50);
      cf.querySelector('#mbd-eye').onclick = () => { const t = a.type === 'password' ? 'text' : 'password'; a.type = t; b2.type = t; cf.querySelector('#mbd-eye').innerHTML = icon(t === 'text' ? 'eyeOff' : 'eye'); };
      cf.querySelector('#mbd-gen').onclick = () => { const g = genPassword(); a.value = g; b2.value = g; a.type = 'text'; b2.type = 'text'; cf.querySelector('#mbd-eye').innerHTML = icon('eyeOff'); };
      onSubmit(cf, async (d) => {
        if (d.new_password !== d.confirm) throw new Error('The two passwords don\'t match');
        if (/\s/.test(d.new_password)) throw new Error('The password can\'t contain spaces');
        try {
          await api('POST', `/api/mailboxes/${m.id}/change-password`, { portal_password: verified, new_password: d.new_password });
        } catch (ex) {
          if (/portal password/i.test(ex.message)) { verified = ''; paint(); toast(ex.message); return; }
          throw ex;
        }
        toast('Changing the password in Google (about a minute)');
        await refresh(); paint();
      });
    }
    schedule();
  }
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener('close', () => { clearTimeout(poll); verified = ''; dlg.remove(); if (onClose) onClose(); });
  paint();
  dlg.showModal();
  return dlg;
}

// Live 2FA codes: a click fetches the current code (only the server knows the
// key), then it counts down and switches to the next code by itself. Codes
// stay on screen for 5 minutes, then hide again.
const otpTimers = new Map();
const fmtOtp = (c) => (c.length === 6 ? `${c.slice(0, 3)} ${c.slice(3)}` : c);
function wireOtp(codeUrl, copy) {
  otpTimers.forEach((t) => clearInterval(t));
  otpTimers.clear();
  const hide = (box) => {
    clearInterval(otpTimers.get(box.dataset.otp));
    otpTimers.delete(box.dataset.otp);
    box.classList.remove('shown');
    box.querySelector('.otp-live').hidden = true;
    box.querySelector('.otp-show').hidden = false;
  };
  const show = async (box) => {
    const id = box.dataset.otp;
    let r = await api('GET', codeUrl(id));
    const until = Date.now() + 5 * 60000;
    let ends = Date.now() + r.remaining * 1000;
    let cur = r.code;
    const codeEl = box.querySelector('.otp-code');
    const paint = () => {
      const left = Math.max(0, Math.ceil((ends - Date.now()) / 1000));
      codeEl.textContent = fmtOtp(cur);
      box.dataset.code = cur;
      box.querySelector('.otp-sec').textContent = left;
      box.querySelector('.otp-arc').style.strokeDasharray = `${(left / r.period) * 100} 100`;
      box.classList.toggle('otp-low', left <= 5);
    };
    clearInterval(otpTimers.get(id));
    box.querySelector('.otp-show').hidden = true;
    box.querySelector('.otp-live').hidden = false;
    box.classList.add('shown');
    paint();
    otpTimers.set(id, setInterval(async () => {
      if (!document.body.contains(box) || Date.now() > until) { hide(box); return; }
      if (Date.now() >= ends) {
        cur = r.next; // switch at once, then sync with the server
        ends += r.period * 1000;
        paint();
        try { r = await api('GET', codeUrl(id)); cur = r.code; ends = Date.now() + r.remaining * 1000; } catch { /* keep the local next code */ }
      }
      paint();
    }, 1000));
    return box;
  };
  document.querySelectorAll('[data-otp-show]').forEach((b) => {
    b.onclick = async () => { try { await show(b.closest('[data-otp]')); } catch (ex) { toast(ex.message); } };
  });
  document.querySelectorAll('[data-otp-copy]').forEach((b) => {
    b.onclick = async () => {
      const box = b.closest('[data-otp]');
      try {
        if (!box.classList.contains('shown')) await show(box);
        await copy(box.dataset.code, '2FA code');
      } catch (ex) { toast(ex.message); }
    };
  });
}

// ---- Domain hosts and sequencers: logos, a tile picker and account cards.
const provLogo = (key, cls = '') => `<span class="prov-logo ${cls}"><img src="/brand-logo/${encodeURIComponent(key)}" alt="" loading="lazy" decoding="async"></span>`;
// "Smartlead (beta)" -> { name: 'Smartlead', tag: 'beta' }
const provName = (p) => { const m = String(p.name || p.key || '').match(/^(.*?)\s*\(([^)]+)\)$/); return m ? { name: m[1], tag: m[2] } : { name: p.name || p.key, tag: '' }; };
function providerPicker(providers, id) {
  return `<input type="hidden" name="provider" id="${id}">
    <div class="prov-grid" data-picker="${id}">${providers.map((p, i) => {
      const { name, tag } = provName(p);
      const soon = Boolean(p.comingSoon);
      return `<button type="button" class="prov-tile${soon ? ' prov-soon' : ''}" data-prov="${esc(p.key)}" style="--i:${i}" aria-pressed="false" ${soon ? 'disabled aria-disabled="true" title="Coming soon"' : ''}>
        ${provLogo(p.key)}<span class="prov-name">${esc(name)}</span>${soon ? '<span class="prov-tag" aria-label="Coming soon">Soon</span>' : tag ? `<span class="prov-tag">${esc(tag)}</span>` : ''}
        <span class="prov-check" aria-hidden="true">${icon('check')}</span></button>`;
    }).join('')}</div>`;
}
// Clicking a tile picks it and fills the form's fields; the rest of the form
// stays folded away until then.
function wirePicker(id, onPick) {
  const input = document.getElementById(id);
  const grid = document.querySelector(`[data-picker="${id}"]`);
  if (!input || !grid) return;
  const form = input.form;
  grid.querySelectorAll('.prov-tile').forEach((t) => {
    t.onclick = () => {
      grid.querySelectorAll('.prov-tile').forEach((x) => { x.classList.toggle('sel', x === t); x.setAttribute('aria-pressed', String(x === t)); });
      input.value = t.dataset.prov;
      form.classList.add('picked');
      onPick(t.dataset.prov);
      const first = form.querySelector('.prov-body input:not([type=hidden])');
      if (first) setTimeout(() => first.focus({ preventScroll: true }), 250);
    };
  });
}
// One connected account: logo, name, details, stats, actions.
const acctCard = ({ key, title, meta, stats = '', actions = '', error = '' }) => `<div class="acct">
  ${provLogo(key, 'prov-logo-lg')}
  <div class="acct-main"><div class="acct-title">${title}<span class="acct-live" title="Connected"></span></div><div class="acct-meta">${meta}</div>${error}</div>
  ${stats ? `<div class="acct-stats">${stats}</div>` : ''}
  <div class="acct-actions">${actions}</div></div>`;

// Client: their mailbox logins, and their sequencers (Instantly, …) to
// connect the mailboxes to in the background with one click.
let mbRefresh = null;
// view 'sequencers': the same sequencer card and mailbox table on its own
// sidebar page, "Sequencer Connect".
function renderMyMailboxes(rows, seqData = {}, view = 'mailboxes', mbTags = []) {
  const tagById = new Map((mbTags || []).map((t) => [t.id, t]));
  const typeOpts = [...new Map(rows.filter((m) => m.inbox_type).map((m) => [m.inbox_type, m.inbox_label || m.inbox_type])).entries()];
  const seqPage = view === 'sequencers';
  const { sequencers: seqs = [], providers = [] } = seqData;
  const admins = rows.filter((m) => m.is_admin).length;
  const prov = (k) => providers.find((p) => p.key === k) || {};
  const pending = seqs.some((s) => s.pending || s.awaiting) || rows.some((m) => ['queued', 'running'].includes(m.app_pw_status) || ['queued', 'running'].includes(m.pw_status));
  shell(CLIENT_TABS, seqPage ? '#/sequencers' : '#/mailboxes', `
    <div class="page-head"><div>${seqPage
      ? '<h1>Sequencers</h1><p class="muted">Add your sequencer with its API key. Then go to Mailboxes, select <strong>Microsoft</strong> mailboxes and click Connect to sequencer: we sign each one in for you in the background. (Automatic connection is for Microsoft mailboxes only.)</p>'
      : '<h1>Mailboxes</h1><p class="muted">Your mailbox logins. Select <strong>Microsoft</strong> mailboxes and click <strong>Connect to sequencer</strong> to add them to one of your sequencers automatically.</p>'}</div>
      ${!seqPage && rows.length ? `<div class="row"><a class="btn" href="/api/mailboxes.csv">${icon('download')} Download CSV</a></div>` : ''}</div>
    <div class="stack">
      ${seqPage ? `<div class="card">
        <div class="card-head"><div class="head-ico"><span class="head-badge">${icon('send')}</span><div><h2>Sequencers</h2><div class="muted small">Connect your sequencer once, then add your mailboxes to it with one click. We sign each mailbox in to Google / Microsoft for you in the background.</div></div></div></div>
        ${seqs.length ? `<div class="acct-list">${seqs.map((s) => acctCard({
          key: s.provider,
          title: esc(s.label),
          meta: `${esc(provName(prov(s.provider)).name || s.provider)}${s.hint ? ` · key <span class="mono">${esc(s.hint)}</span>` : ''}${prov(s.provider).comingSoon ? '<br><span class="small">Coming soon for your account.</span>' : ''}`,
          stats: prov(s.provider).csvOnly ? '<span class="pill">Import with the CSV</span>' : `<span class="pill pill-ok"><strong>${s.connected}</strong> connected</span>${s.pending ? `<span class="pill pill-run"><span class="spin"></span>${s.pending} in progress</span>` : ''}${s.awaiting ? `<span class="pill pill-run" title="Click Authorize next to each of these mailboxes">${s.awaiting} need approval</span>` : ''}${s.failed ? `<span class="pill pill-bad">${s.failed} failed</span>` : ''}`,
          actions: `${prov(s.provider).csvOnly ? `<a class="btn btn-sm btn-primary" href="/api/sequencers/${s.id}/export.csv">${icon('download')} CSV for ${esc(s.label)}</a>` : `
              <a class="btn btn-sm btn-primary" href="#/mailboxes" data-goto-seq="${s.id}">${icon('mail')}Connect mailboxes</a>
              ${s.failed ? `<button class="btn btn-sm" data-seq-retry="${s.id}">Retry failed</button>` : ''}`}
            <button class="btn btn-sm btn-ghost" data-seq-del="${s.id}" data-name="${esc(s.label)}">Remove</button>`,
        })).join('')}</div>` : ''}
        <form class="card-pad prov-form" id="seq-form">
          <div class="prov-head"><h3>${seqs.length ? 'Add another sequencer' : 'Connect your sequencer'}</h3><span class="muted small">Pick one. You'll paste its API key next.</span></div>
          ${providerPicker(providers, 'seq-provider')}
          <div class="prov-body">
            <div id="seq-fields"></div>
            <div class="row"><button class="btn btn-primary" type="submit">Test &amp; connect</button><span class="muted small secure-note">${icon('lock')} Keys are checked first, then stored encrypted.</span></div>
            <div class="error"></div>
          </div>
        </form>
      </div>` : ''}
      ${seqPage ? '' : rows.length ? `<div class="card">
        <div class="card-head"><div><h2>${rows.length} mailbox${rows.length === 1 ? '' : 'es'}</h2>${admins ? `<div class="muted small">${admins === 1 ? 'The admin mailbox is' : 'Admin mailboxes are'} marked <strong>Admin</strong>.${seqs.length ? ' Tick mailboxes to connect only those.' : ''} Click <strong>Manage</strong> on a mailbox for its password and 2FA code${state.appPw ? ', app password and password change. To create app passwords for several at once, tick them and click <strong>Create app password</strong>.' : '.'}</div>` : ''}</div>
        </div>
        <div class="filter-bar">
          <input id="mbf-q" class="fb-q" type="search" placeholder="Search email…">
          ${seqs.length ? `<select id="mbf-seq" aria-label="Filter by sequencer"><option value="">Sequencer: any</option>${seqs.filter((x) => !prov(x.provider).csvOnly).map((x) => `<option value="${x.id}" ${String(state.mbSeqFilter || '') === String(x.id) ? 'selected' : ''}>Connected to ${esc(x.label)}</option>`).join('')}<option value="none" ${state.mbSeqFilter === 'none' ? 'selected' : ''}>Not connected to any</option></select>` : ''}
          ${typeOpts.length > 1 ? `<select id="mbf-type" aria-label="Filter by mailbox type"><option value="">Type: any</option>${typeOpts.map(([v, l]) => `<option value="${esc(v)}" ${state.mbTypeFilter === v ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>` : ''}
          <select id="mbf-tag" aria-label="Filter by tag"><option value="">Tag: any</option>${(mbTags || []).map((t) => `<option value="${t.id}" ${String(state.mbTagFilter || '') === String(t.id) ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}<option value="none" ${state.mbTagFilter === 'none' ? 'selected' : ''}>No tag</option></select>
          <button type="button" class="btn btn-sm" id="mb-tags">${icon('settings')}Tags</button>
          <select id="mbf-kind" aria-label="Filter by provider"><option value="">Provider: any</option><option value="microsoft">Microsoft only</option><option value="google">Google only</option></select>
          <span class="muted small" id="mbf-count"></span>
        </div>
        <div class="pw-bulk" id="mb-bulk" hidden><span id="mb-count"></span>
          <button class="btn btn-sm btn-primary" id="mb-connect">${icon('send')}Connect to sequencer</button>
          ${state.appPw ? `<button class="btn btn-sm" id="mb-apppw" title="Google mailboxes with their 2FA key: we sign in and create an app password">${icon('key')}Create app password</button>` : ''}
          <span class="mb-google-note" id="mb-gnote" hidden></span>
          <details class="menu tag-menu"><summary class="btn btn-sm">${icon('link')}Tag</summary><div class="menu-pop">
            ${(mbTags || []).length ? `<div class="menu-label">Add or remove</div>${mbTags.map((t) => `<button type="button" class="menu-item" data-mbtag="${t.id}"><span class="dtag dtag-${esc(t.color)}">${esc(t.name)}</span></button>`).join('')}<div class="menu-sep"></div>` : ''}
            <form class="tag-new" id="mb-tagnew"><input name="name" maxlength="40" placeholder="New tag name…" autocomplete="off"><button class="btn btn-sm btn-primary" type="submit">Add</button></form>
          </div></details>
          <button class="btn btn-sm btn-ghost" id="mb-clear">Clear</button></div>
        ${mailboxTable(rows, { pwUrl: (id) => `/api/mailboxes/${id}/password`, select: true, conns: seqs.length > 0, tagById, manage: true })}
      </div>` : '<div class="card"><div class="empty">Your mailboxes will appear here once they\'re set up. We\'ll let you know when they\'re ready.</div></div>'}
    </div>`);
  wireMailboxTable((id) => `/api/mailboxes/${id}/password`);
  document.querySelectorAll('[data-mb-manage]').forEach((b) => {
    b.onclick = () => {
      const m = rows.find((x) => String(x.id) === b.dataset.mbManage);
      if (m) openMailboxDrawer(m, { onClose: () => reload().catch(() => {}) });
    };
  });
  const reload = async () => {
    if (!location.hash.startsWith(`#/${view}`)) return;
    const [{ mailboxes: r, tags: t, app_pw: ap }, sq] = await Promise.all([api('GET', '/api/mailboxes'), api('GET', '/api/sequencers')]);
    state.appPw = Boolean(ap);
    renderMyMailboxes(r, sq, view, t);
  };
  // While connections are running or waiting for approval, refresh every 8 seconds.
  clearTimeout(mbRefresh);
  // It waits while the client is using the page (adding a sequencer, typing, mailboxes ticked,
  // a dialog open), so the refresh never wipes what they're doing.
  const busy = () => {
    const f = document.getElementById('seq-form');
    const a = document.activeElement;
    return Boolean((f && f.classList.contains('picked'))
      || (a && a.matches && a.matches('input, textarea, select'))
      || document.querySelector('.mb-sel:checked, dialog[open]'));
  };
  const tick = () => { if (!location.hash.startsWith(seqPage ? '#/sequencers' : '#/mailboxes')) return; if (busy()) { mbRefresh = setTimeout(tick, 8000); return; } reload().catch(() => {}); };
  if (pending) mbRefresh = setTimeout(tick, 8000);

  const all = document.getElementById('mb-all');
  if (all) all.onchange = () => document.querySelectorAll('.mb-sel').forEach((c) => { if (!c.closest('tr').hidden) c.checked = all.checked; });
  wirePicker('seq-provider', (key) => {
    const p = prov(key);
    document.getElementById('seq-fields').innerHTML = !p.key ? '' : `
      <p class="muted small" style="margin:0 0 10px">${esc(p.help)}</p>
      <div class="grid-2">${p.fields.map((f) => f.type === 'plusvibe_workspace' ? `<div class="field"><label for="sf-${f.key}">${esc(f.label)}</label>
        <div class="row"><select id="sf-${f.key}" name="cred_${f.key}" required><option value="">Paste the API key, then load</option></select>
        <button type="button" class="btn btn-sm" id="pv-load">Load workspaces</button></div><div class="small muted pv-ws-note" id="pv-ws-note" role="status" aria-live="polite">Paste your PlusVibe API key above; your workspaces load automatically.</div></div>` : `<div class="field"><label for="sf-${f.key}">${esc(f.label)}</label>
        <input id="sf-${f.key}" name="cred_${f.key}" ${f.secret ? 'type="password"' : ''} autocomplete="off" required></div>`).join('')}
        <div class="field"><label for="sf-label">Name it <span class="muted small">(optional)</span></label><input id="sf-label" name="label" placeholder="e.g. ${esc(provName(p).name)} main workspace"></div></div>`;
    const load = document.getElementById('pv-load');
    if (load) {
      const keyEl = document.getElementById('sf-api_key');
      const sel = document.getElementById('sf-workspace_id');
      const note = document.getElementById('pv-ws-note');
      const say = (text, bad = false) => { note.textContent = text; note.classList.toggle('pv-bad', bad); };
      let lastKey = '';
      let timer = null;
      const fetchWs = async (force = false) => {
        const key = keyEl.value.trim();
        if (!key) { say('Paste your PlusVibe API key above.'); return; }
        if (key === lastKey && !force) return;
        lastKey = key;
        load.disabled = true;
        say('Loading your PlusVibe workspaces…');
        try {
          const { workspaces } = await api('POST', '/api/sequencers/plusvibe/workspaces', { api_key: key });
          sel.innerHTML = workspaces.length
            ? `<option value="">Choose a workspace</option>${workspaces.map((w) => `<option value="${esc(w.id)}">${esc(w.name)}${w.status && w.status !== 'ACTIVE' ? ` (${esc(w.status)})` : ''}</option>`).join('')}`
            : '<option value="">No workspaces on this key</option>';
          if (workspaces.length === 1) sel.value = workspaces[0].id;
          say(workspaces.length ? `${workspaces.length} workspace${workspaces.length === 1 ? '' : 's'} found.` : 'This API key has no workspaces.', !workspaces.length);
        } catch (ex) {
          lastKey = '';
          sel.innerHTML = '<option value="">Couldn\'t load workspaces</option>';
          say(ex.message, true);
        } finally { load.disabled = false; }
      };
      load.onclick = () => fetchWs(true);
      keyEl.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => fetchWs(), 700); });
      keyEl.addEventListener('change', () => fetchWs());
    }
  });
  if (document.getElementById('seq-form')) onSubmit(document.getElementById('seq-form'), async (d) => {
    const creds = Object.fromEntries(Object.entries(d).filter(([k]) => k.startsWith('cred_')).map(([k, v]) => [k.slice(5), v]));
    await api('POST', '/api/sequencers', { provider: d.provider, label: d.label, creds });
    toast('Sequencer connected');
    await reload();
  });
  const start = async (id, body, b) => {
    b.disabled = true;
    try {
      const r = await api('POST', `/api/sequencers/${id}/connect`, body);
      const consent = prov((seqs.find((x) => String(x.id) === String(id)) || {}).provider).consent;
      toast(!r.queued ? 'Those mailboxes are already connected or in progress'
        : consent ? `Creating sign-in links for ${r.queued} mailbox${r.queued === 1 ? '' : 'es'}. Click Authorize next to each one when it appears.`
          : `Connecting ${r.queued} mailbox${r.queued === 1 ? '' : 'es'} in the background (about a minute each). You can leave this page.`);
    } catch (ex) { toast(ex.message); }
    await reload();
  };
  document.querySelectorAll('[data-goto-seq]').forEach((b) => { b.onclick = () => { state.mbConnectTo = b.dataset.gotoSeq; }; });
  document.querySelectorAll('[data-seq-retry]').forEach((b) => { b.onclick = () => start(b.dataset.seqRetry, { mailbox_ids: rows.filter((m) => (m.connections || []).some((c) => String(c.sequencer_id) === b.dataset.seqRetry && c.status === 'failed')).map((m) => m.id), retry: true }, b); });
  // Mailboxes page: filter by search and sequencer; select; Connect to sequencer.
  const q = document.getElementById('mbf-q');
  if (q) {
    const seqSel = document.getElementById('mbf-seq');
    const trs = [...document.querySelectorAll('.mb-table tbody tr[data-mb]')];
    const applyFilter = () => {
      const words = q.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const f = seqSel ? seqSel.value : '';
      const kindF = document.getElementById('mbf-kind').value;
      const typeEl = document.getElementById('mbf-type');
      const typeF = typeEl ? typeEl.value : '';
      const tagF = document.getElementById('mbf-tag').value;
      state.mbTypeFilter = typeF;
      state.mbTagFilter = tagF;
      state.mbSeqFilter = f;
      let shown = 0;
      trs.forEach((tr) => {
        const ids = (tr.dataset.seqs || '').split(' ').filter(Boolean);
        const ok = words.every((w) => tr.dataset.search.includes(w)) && (!f || (f === 'none' ? !ids.length : ids.includes(f))) && (!kindF || tr.dataset.kind === kindF)
          && (!typeF || tr.dataset.type === typeF)
          && (!tagF || (tagF === 'none' ? !tr.dataset.tags : tr.dataset.tags.split(' ').includes(tagF)));
        tr.hidden = !ok;
        if (ok) shown += 1;
      });
      document.getElementById('mbf-count').textContent = shown === trs.length ? '' : `${shown} of ${trs.length}`;
      syncSel();
    };
    const syncSel = () => {
      const checked = [...document.querySelectorAll('.mb-sel:checked')];
      const n = checked.length;
      const selSet = new Set(checked.map((c) => Number(c.value)));
      const chosenMb = rows.filter((m) => selSet.has(m.id));
      document.querySelectorAll('[data-mbtag]').forEach((b) => { const id = Number(b.dataset.mbtag); b.classList.toggle('on', chosenMb.length > 0 && chosenMb.every((m) => (m.tag_ids || []).includes(id))); });
      const google = checked.filter((c) => c.closest('tr').dataset.kind !== 'microsoft').length;
      document.getElementById('mb-bulk').hidden = !n;
      document.getElementById('mb-count').innerHTML = `<strong>${n}</strong> selected`;
      // Automatic sequencer connection is for Microsoft mailboxes only.
      const btn = document.getElementById('mb-connect');
      btn.hidden = google > 0;
      const note = document.getElementById('mb-gnote');
      note.hidden = !google;
      note.innerHTML = google ? `${icon('info')}Sequencer connection is for Microsoft mailboxes only. ${google} selected ${google === 1 ? 'isn\'t' : 'aren\'t'} Microsoft. <button type="button" class="link-btn" id="mb-only-ms">Select only Microsoft</button>` : '';
      const only = document.getElementById('mb-only-ms');
      if (only) only.onclick = () => { checked.forEach((c) => { if (c.closest('tr').dataset.kind !== 'microsoft') c.checked = false; }); syncSel(); };
    };
    q.oninput = applyFilter;
    if (seqSel) seqSel.onchange = applyFilter;
    document.getElementById('mbf-kind').onchange = applyFilter;
    document.getElementById('mbf-tag').onchange = applyFilter;
    if (document.getElementById('mbf-type')) document.getElementById('mbf-type').onchange = applyFilter;
    document.querySelectorAll('[data-mb-tagfilter]').forEach((b) => { b.onclick = () => { document.getElementById('mbf-tag').value = b.dataset.mbTagfilter; applyFilter(); }; });
    const selectedIds = () => [...document.querySelectorAll('.mb-sel:checked')].filter((c) => !c.closest('tr').hidden).map((c) => Number(c.value));
    const applyTag = async (body) => {
      try {
        const r = await api('POST', '/api/mailbox-tags/apply', { ids: selectedIds(), ...body });
        toast(body.remove ? `Tag removed from ${r.changed}` : `Tagged ${r.changed} mailbox${r.changed === 1 ? '' : 'es'}`);
        await reload();
      } catch (ex) { toast(ex.message); }
    };
    document.querySelectorAll('[data-mbtag]').forEach((b) => {
      b.onclick = () => {
        const id = Number(b.dataset.mbtag);
        const sel = new Set(selectedIds());
        const chosen = rows.filter((m) => sel.has(m.id));
        applyTag({ tag_id: id, remove: chosen.length > 0 && chosen.every((m) => (m.tag_ids || []).includes(id)) });
      };
    });
    document.getElementById('mb-tagnew').onsubmit = (e) => { e.preventDefault(); const n = e.target.name.value.trim(); if (n) applyTag({ name: n }); };
    document.getElementById('mb-tags').onclick = () => openMailboxTags(mbTags || [], reload);
    document.querySelectorAll('.mb-sel').forEach((c) => { c.addEventListener('change', syncSel); });
    if (all) all.addEventListener('change', syncSel);
    document.getElementById('mb-clear').onclick = () => { document.querySelectorAll('.mb-sel').forEach((c) => { c.checked = false; }); if (all) all.checked = false; syncSel(); };
    document.getElementById('mb-connect').onclick = () => {
      const ids = [...document.querySelectorAll('.mb-sel:checked')].filter((c) => !c.closest('tr').hidden && c.closest('tr').dataset.kind === 'microsoft').map((c) => Number(c.value));
      if (!ids.length) { toast('Select the mailboxes to connect first'); return; }
      openConnectDialog(ids, seqs.filter((x) => !prov(x.provider).csvOnly), providers, async (seqId) => {
        const r = await api('POST', `/api/sequencers/${seqId}/connect`, { mailbox_ids: ids, retry: true });
        toast(r.queued ? `Connecting ${r.queued} mailbox${r.queued === 1 ? '' : 'es'} in the background (about a minute each). You can leave this page.` : 'Those mailboxes are already connected or in progress');
        await reload();
      });
    };
    document.querySelectorAll('[data-make-apw]').forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        try {
          const r = await api('POST', '/api/mailboxes/app-passwords', { ids: [Number(b.dataset.makeApw)] });
          toast(r.queued ? 'Creating the app password in the background (about a minute)' : 'This one is already in progress');
          await reload();
        } catch (ex) { toast(ex.message); b.disabled = false; }
      };
    });
    const apwBtn = document.getElementById('mb-apppw');
    if (apwBtn) apwBtn.onclick = async () => {
      const ids = [...document.querySelectorAll('.mb-sel:checked')].filter((c) => !c.closest('tr').hidden && c.closest('tr').dataset.kind !== 'microsoft').map((c) => Number(c.value));
      if (!ids.length) { toast('Select the Google mailboxes first'); return; }
      apwBtn.disabled = true;
      try {
        const r = await api('POST', '/api/mailboxes/app-passwords', { ids });
        toast(r.queued ? `Creating ${r.queued} app password${r.queued === 1 ? '' : 's'} in the background (about a minute each).${r.skipped ? ` ${r.skipped} skipped (no 2FA key, Microsoft, or already in progress).` : ''}` : 'None of those can get an app password: they need their 2FA key (or one is already in progress)');
        document.querySelectorAll('.mb-sel').forEach((c) => { c.checked = false; });
        await reload();
      } catch (ex) { toast(ex.message); apwBtn.disabled = false; }
    };
    applyFilter();
    // Arrived from "Connect mailboxes" on the Sequencers page: open the picker.
    if (state.mbConnectTo) {
      const pre = state.mbConnectTo;
      state.mbConnectTo = null;
      toast('Select the mailboxes, then click Connect to sequencer');
      state.mbPreSeq = pre;
    }
  }
  document.querySelectorAll('[data-seq-del]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm(`Remove ${b.dataset.name}? Its keys are deleted here (mailboxes already added stay in the sequencer).`)) return;
      try { await api('DELETE', `/api/sequencers/${b.dataset.seqDel}`); await reload(); } catch (ex) { toast(ex.message); }
    };
  });
}

// Client's own mailbox tags: create, rename, recolour, delete.
function openMailboxTags(tags, done) {
  const COLORS = ['indigo', 'emerald', 'amber', 'rose', 'sky', 'violet', 'orange', 'teal', 'slate', 'pink'];
  const dlg = modalShell('Mailbox tags', `
    <p class="muted small" style="margin:-6px 0 12px">Group your mailboxes your way (a client, a campaign, a warm-up batch). Select mailboxes and use <strong>Tag</strong> to add them. Only you see your tags.</p>
    <div class="tag-list">${tags.length ? tags.map((t) => `<div class="tag-row" data-tag="${t.id}">
      <span class="dtag dtag-${esc(t.color)}">${esc(t.name)}</span>
      <input data-f="name" value="${esc(t.name)}" maxlength="40" aria-label="Tag name">
      <div class="tag-colors">${COLORS.map((c) => `<button type="button" class="tag-dot dtag-${c} ${c === t.color ? 'on' : ''}" data-color="${c}" aria-label="${c}"></button>`).join('')}</div>
      <button type="button" class="btn btn-sm" data-save>Save</button><button type="button" class="btn btn-sm btn-ghost menu-danger" data-del>Delete</button></div>`).join('') : '<div class="muted small">No tags yet.</div>'}</div>
    <div class="tag-new" style="margin-top:14px"><input name="newname" maxlength="40" placeholder="New tag name…"><button class="btn btn-primary btn-sm" type="submit">${icon('order')}Create tag</button></div>`);
  dlg.querySelectorAll('.tag-row').forEach((row) => {
    let color = null;
    row.querySelectorAll('[data-color]').forEach((b) => { b.onclick = () => { color = b.dataset.color; row.querySelectorAll('[data-color]').forEach((x) => x.classList.toggle('on', x === b)); row.querySelector('.dtag').className = `dtag dtag-${color}`; }; });
    row.querySelector('[data-save]').onclick = async () => {
      try { await api('PATCH', `/api/mailbox-tags/${row.dataset.tag}`, { name: row.querySelector('[data-f=name]').value, ...(color ? { color } : {}) }); toast('Tag saved'); dlg.close(); await done(); } catch (ex) { toast(ex.message); }
    };
    row.querySelector('[data-del]').onclick = async () => {
      if (!confirm('Delete this tag? The mailboxes stay; only the tag is removed from them.')) return;
      try { await api('DELETE', `/api/mailbox-tags/${row.dataset.tag}`); toast('Tag deleted'); dlg.close(); await done(); } catch (ex) { toast(ex.message); }
    };
  });
  onSubmit(dlg.querySelector('form'), async (d) => {
    if (!d.newname.trim()) throw new Error('Name the tag');
    await api('POST', '/api/mailbox-tags', { name: d.newname });
    toast('Tag created');
    dlg.close();
    await done();
  });
}

// Mailboxes → Connect to sequencer: pick one of the client's sequencers.
function openConnectDialog(ids, seqs, providers, go) {
  const prov = (k) => providers.find((p) => p.key === k) || {};
  const dlg = modalShell(`Connect ${ids.length} mailbox${ids.length === 1 ? '' : 'es'}`, seqs.length ? `
    <p class="muted small" style="margin:-6px 0 12px">Choose the sequencer. We sign each mailbox in to Google / Microsoft in the background and mark it Connected once the sequencer confirms it.</p>
    <div class="seq-choices">${seqs.map((x, i) => `<label class="seq-choice"><input type="radio" name="seq" value="${x.id}" ${String(state.mbPreSeq || '') === String(x.id) || (!state.mbPreSeq && i === 0) ? 'checked' : ''}>
      ${provLogo(x.provider)}<span><strong>${esc(x.label)}</strong><span class="muted small">${esc(provName(prov(x.provider)).name || x.provider)} · ${x.connected} connected</span></span></label>`).join('')}</div>
    <div class="row" style="margin-top:14px"><button class="btn btn-primary" type="submit">${icon('send')}Connect</button><a class="btn btn-ghost" href="#/sequencers">Add another sequencer</a></div>`
    : `<div class="empty" style="padding:24px">You haven't added a sequencer yet.</div><div class="row"><a class="btn btn-primary" href="#/sequencers">Add a sequencer</a></div>`);
  state.mbPreSeq = null;
  dlg.querySelectorAll('a[href="#/sequencers"]').forEach((a) => { a.addEventListener('click', () => dlg.close()); });
  onSubmit(dlg.querySelector('form'), async (d) => {
    if (!d.seq) throw new Error('Choose a sequencer');
    await go(d.seq);
    dlg.close();
  });
}

// Admin: clients and how many mailbox logins each has.
function adminMailboxes() {
  const clients = state.admin.clients;
  shell(ADMIN_TABS, '#/admin/mailboxes', `
    <div class="page-head"><div><h1>Mailboxes</h1><p class="muted">Upload each client's mailbox logins as a CSV. Clients see them on their Mailboxes page, with the password hidden until they click Show.</p></div>
      <div class="row"><a class="btn" href="/api/mailboxes-template.csv">${icon('download')} Sample CSV</a></div></div>
    <div class="stack">
    ${uploadGuide('mailboxes', !clients.some((c) => c.mailbox_count))}
    ${clients.some((c) => c.mailbox_count) ? otpImportCard({}) : ''}
    <div class="card">
      ${clients.length ? `${filterBar('mbclients', [
          { name: 'seller', label: 'Sold by: anyone', options: sellerOptions(clients) },
          { name: 'logins', label: 'Logins: any', options: [['missing', 'Missing logins'], ['uploaded', 'Uploaded'], ['none', 'None yet']] },
        ])}
      <div class="table-wrap"><table>
        <thead><tr><th>Client</th><th class="num">Mailboxes bought</th><th class="num">Logins uploaded</th><th></th></tr></thead>
        <tbody>${clients.map((c) => `<tr data-id="${c.id}" data-search="${searchText(c.name, c.company, c.email, c.seller)}" data-seller="${esc(c.seller || '__none')}" data-logins="${!c.mailbox_count ? 'none' : c.active_mailboxes && c.mailbox_count < c.active_mailboxes ? 'missing uploaded' : 'uploaded'}">
          <td>${clientCell(c)}</td>
          <td class="num">${c.active_mailboxes || '<span class="muted">0</span>'}</td>
          <td class="num">${c.mailbox_count ? `<strong>${c.mailbox_count}</strong>` : '<span class="muted">0</span>'}${c.active_mailboxes && c.mailbox_count < c.active_mailboxes ? '<div class="small access-off">Missing logins</div>' : ''}</td>
          <td><a class="btn btn-sm ${c.mailbox_count ? '' : 'btn-primary'}" href="#/admin/mailboxes/${c.id}">${c.mailbox_count ? 'Manage' : 'Upload logins'}</a></td>
        </tr>`).join('')}</tbody></table></div>` : '<div class="empty">No clients yet.</div>'}
    </div>
    </div>`);
  wireFilterBar('mbclients');
  wireOtpAdmin(null);
}

// Admin: one client's mailbox logins, with the CSV upload.
function adminMailboxClient({ client, mailboxes: rows, batches, types }) {
  const who = client.company || client.name || client.email;
  const pwUrl = (id) => `${API()}/mailboxes/${id}/password`;
  shell(ADMIN_TABS, '#/admin/mailboxes', `
    <div class="page-head"><div><p class="muted small" style="margin:0 0 4px"><a href="#/admin/mailboxes">← Mailboxes</a></p><h1>${esc(who)}</h1><p class="muted">${esc(client.email)} · ${rows.length} mailbox login${rows.length === 1 ? '' : 's'}</p></div>
      <div class="row">${rows.length ? `<a class="btn" href="${API()}/clients/${client.id}/mailboxes.csv">${icon('download')} Download CSV</a>` : ''}${watchBtn(client.id)}</div></div>
    <div class="stack">
      <form class="card card-pad" id="mb-upload">
        <h2 style="margin-bottom:4px">Upload mailbox logins</h2>
        <p class="muted small" style="margin:0 0 14px">CSV columns: <span class="mono">email</span>, <span class="mono">password</span>, <span class="mono">admin</span> (<strong>yes</strong> for the admin mailbox), <span class="mono">type</span> (mailbox type, e.g. Google Workspace), <span class="mono">created</span> (creation date, e.g. 2026-11-01) and <span class="mono">2fa</span> (optional: the mailbox's authenticator setup key, so ${esc(who)} sees its live 2FA code; leave it empty for mailboxes without 2-Step Verification). The mailboxes' domains are added to <a href="#/admin/domains/${client.id}">Domains</a> with their type, and DNS is checked. <a href="/api/mailboxes-template.csv">Download the sample</a>.</p>
        <div class="grid-2">
          <div class="field"><label for="mb-file">CSV file</label><input id="mb-file" type="file" accept=".csv,text/csv" required></div>
          <div class="field"><label for="mb-type">Mailbox type</label><select id="mb-type" name="inbox_type"><option value="csv">From the CSV's type column (or the batch's)</option>${types.map((t) => `<option value="${esc(t.inbox_type)}">${esc(t.label)} (rows without a type)</option>`).join('')}</select></div>
        </div>
        <div class="grid-2">
          <div class="field"><label for="mb-batch">Batch (optional)</label><select id="mb-batch" name="order_id"><option value="">Not linked to a batch</option>
            ${batches.map((o) => `<option value="${o.id}">${esc(o.batch_name || `Batch #${o.id}`)} · ${o.quantity} × ${esc(o.label)}${o.status === 'cancelled' ? ' (cancelled)' : ''}</option>`).join('')}</select></div>
        </div>
        <label class="check"><input type="checkbox" name="notify" checked> Email ${esc(who)} that their mailboxes are ready${client.password_set ? '' : ' <span class="muted small">(they haven\'t joined yet, so it waits in their notifications)</span>'}</label>
        <label class="check"><input type="checkbox" name="replace"> Replace: remove this client's logins that aren't in the file${batches.length ? ' (only the chosen batch\'s, if one is chosen)' : ''}</label>
        <div class="row" style="margin-top:12px"><button class="btn btn-primary" type="submit">Upload</button><a class="btn" href="/api/mailboxes-template.csv">${icon('download')} Sample CSV</a><span class="muted small">Logins already here with the same email are updated.</span></div>
        <div class="error"></div>
      </form>
      ${uploadGuide('mailboxes', !rows.length)}
      ${rows.length ? otpImportCard({ who: esc(who), set: rows.filter((m) => m.has_2fa).length, total: rows.length }) : ''}
      <div class="card">
        <div class="card-head"><h2>Mailbox logins</h2>${rows.length ? `<div class="row">${rows.length > 8 ? '<input id="mb-search" class="mb-search" type="search" placeholder="Search email…">' : ''}<button class="btn btn-sm btn-danger" id="mb-del-all">Delete all</button></div>` : ''}</div>
        ${rows.length ? mailboxTable(rows, { pwUrl, admin: true, types, conns: rows.some((m) => (m.connections || []).length) }) : '<div class="empty">No logins uploaded yet.</div>'}
      </div>
      ${isOwner() ? '<div id="conn-log"></div>' : ''}
    </div>`);
  wireMailboxTable(pwUrl);
  connectionLog(client.id);
  wireOtpAdmin(client.id);
  onSubmit(document.getElementById('mb-upload'), async (d) => {
    const file = document.getElementById('mb-file').files[0];
    if (!file) throw new Error('Choose the CSV file');
    if (file.size > 2 * 1024 * 1024) throw new Error('The file is too big (2 MB max)');
    const r = await api('POST', `${API()}/clients/${client.id}/mailboxes`, {
      csv: await file.text(), order_id: d.order_id || null, inbox_type: d.inbox_type, notify: d.notify === 'on', replace: d.replace === 'on',
    });
    const dom = r.domains && r.domains.total ? ` ${r.domains.total} domain${r.domains.total === 1 ? '' : 's'} on Domains${r.domains.added ? ` (${r.domains.added} new)` : ''}, DNS checked.` : '';
    toast(`Uploaded: ${r.added} new, ${r.updated} updated${r.removed ? `, ${r.removed} removed` : ''}.${dom}${r.notified ? ' Client emailed.' : ''}`);
    route();
  });
  document.querySelectorAll('[data-mb-type]').forEach((s) => {
    s.onchange = async () => {
      try { await api('PATCH', `${API()}/mailboxes/${s.dataset.mbType}`, { inbox_type: s.value || null }); toast('Mailbox type saved'); } catch (ex) { toast(ex.message); route(); }
    };
  });
  document.querySelectorAll('[data-mb-admin]').forEach((c) => {
    c.onchange = async () => {
      try { await api('PATCH', `${API()}/mailboxes/${c.dataset.mbAdmin}`, { is_admin: c.checked }); route(); } catch (ex) { c.checked = !c.checked; toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-mb-del]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm(`Delete the login for ${b.dataset.email}? The client won't see it any more.`)) return;
      try { await api('DELETE', `${API()}/mailboxes/${b.dataset.mbDel}`); route(); } catch (ex) { toast(ex.message); }
    };
  });
  const all = document.getElementById('mb-del-all');
  if (all) {
    all.onclick = async () => {
      if (!confirm(`Delete all ${rows.length} mailbox logins for ${who}? The client won't see them any more.`)) return;
      try { await api('DELETE', `${API()}/clients/${client.id}/mailboxes`); toast('All logins deleted'); route(); } catch (ex) { toast(ex.message); }
    };
  }
}

// ---- Gmail Postmaster (owner): spam rate and authentication for every client domain.
const pctOf = (v, d = 2) => (v == null ? '—' : `${(v * 100).toFixed(d)}%`);
const spamLevel = (v) => (v == null ? 'none' : v >= 0.003 ? 'bad' : v >= 0.001 ? 'warn' : 'good');
function spark(series) {
  const pts = series.filter(([, v]) => v != null);
  if (pts.length < 2) return '';
  const W = 84; const H = 22;
  const max = Math.max(0.003, ...pts.map(([, v]) => v));
  const x = (i) => (i / (pts.length - 1)) * (W - 4) + 2;
  const y = (v) => H - 2 - (v / max) * (H - 4);
  const line = pts.map(([, v], i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const limit = y(0.003).toFixed(1);
  return `<svg class="pm-spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Spam rate, last ${pts.length} days"><title>${pts.map(([d, v]) => `${d}: ${pctOf(v)}`).join('\n')}</title>
    <line x1="2" x2="${W - 2}" y1="${limit}" y2="${limit}" class="pm-limit"/><polyline points="${line}"/></svg>`;
}
const PM_STATE = {
  verified: ['Verified', 'pm-ok'], unverified: ['Needs TXT record', 'pm-warn'], missing: ['Not in Postmaster', 'pm-off'], error: ['Error', 'pm-bad'],
};
function complianceCell(c) {
  if (!c || !Array.isArray(c.rowData) || !c.rowData.length) return '<span class="muted small">—</span>';
  const bad = c.rowData.filter((r) => r.status === 'NEEDS_WORK').map((r) => String(r.requirement).toLowerCase().replace(/_/g, ' '));
  return bad.length ? `<span class="pm-pill pm-warn" title="Needs work: ${esc(bad.join(', '))}">${bad.length} to fix</span>` : '<span class="pm-pill pm-ok">Compliant</span>';
}
function pmProgress(p) {
  if (!p) return '';
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  const r = p.result || {};
  return `<div class="row" style="justify-content:space-between"><strong>${esc(p.phase || 'Syncing')}…</strong><span class="muted small">${p.total ? `${p.done} of ${p.total} domains` : ''}</span></div>
    <div class="pm-bar"><span style="width:${pct}%"></span></div>
    <div class="muted small">${[r.added ? `${r.added} added` : '', r.cf_zones ? `${r.cf_zones} on our Cloudflare` : '', r.txt_added ? `${r.txt_added} TXT records added` : '', r.verified ? `${r.verified} verified` : '', r.unverified ? `${r.unverified} waiting for TXT` : '', r.errors ? `${r.errors} errors` : ''].filter(Boolean).join(' · ') || 'Starting…'}</div>`;
}
function renderPostmaster(d) {
  const qs = new URLSearchParams(location.search);
  if (qs.get('pm_connected')) toast(`Google Postmaster connected${qs.get('pm_connected') !== '1' ? ` as ${qs.get('pm_connected')}` : ''}. Syncing your domains…`);
  if (qs.get('pm_error')) toast(qs.get('pm_error'));
  if (qs.has('pm_connected') || qs.has('pm_error')) history.replaceState(null, '', `/${location.hash}`);
  const rows = d.rows.sort((a, b) => (b.spam7 ?? b.spam ?? -1) - (a.spam7 ?? a.spam ?? -1) || a.domain.localeCompare(b.domain));
  const n = (f) => rows.filter(f).length;
  const setup = `<div class="card card-pad pm-setup">
    <h2 style="margin-bottom:4px">${d.connected ? 'Google OAuth client' : 'Connect Google Postmaster Tools'}</h2>
    ${d.connected ? '' : `<p class="muted small" style="margin:0 0 14px">One-time setup, about 5 minutes, in the Google account that will hold your client domains in Postmaster Tools.</p>
    <ol class="pm-steps">
      <li>Open <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener">Google Cloud Console</a> and create a project (e.g. "Mithmill Postmaster").</li>
      <li>APIs &amp; Services → Library → enable <strong>Gmail Postmaster Tools API</strong>.</li>
      <li>APIs &amp; Services → OAuth consent screen: user type <strong>External</strong>, add your email as a test user (or publish the app so access doesn't expire after 7 days).</li>
      <li>Credentials → Create credentials → OAuth client ID → <strong>Web application</strong>, with this <strong>Authorized redirect URI</strong>:${copyRow('pm-redirect', d.redirect_uri)}</li>
      <li>Paste the client ID and secret below, save, then click <strong>Connect Google</strong>.</li>
    </ol>`}
    <form id="pm-client" class="grid-2">
      <div class="field"><label for="pm-cid">Client ID</label><input id="pm-cid" name="client_id" value="${esc(d.client_id || '')}" placeholder="1234…apps.googleusercontent.com" autocomplete="off" required></div>
      <div class="field"><label for="pm-sec">Client secret</label><input id="pm-sec" name="client_secret" type="password" autocomplete="off" placeholder="${d.secret_set ? 'Saved (leave empty to keep)' : 'GOCSPX-…'}"></div>
      <div class="row"><button class="btn" type="submit">Save</button>${d.client_id && d.secret_set ? `<button class="btn btn-primary" type="button" id="pm-connect">${icon('link')}${d.connected ? 'Reconnect Google' : 'Connect Google'}</button>` : ''}</div>
      <div class="error"></div>
    </form>
  </div>`;
  shell(ADMIN_TABS, '#/admin/postmaster', `
    <div class="page-head"><div><h1>Gmail Postmaster</h1><p class="muted">Gmail's own numbers for every client domain: user-reported spam rate, SPF/DKIM/DMARC pass rates, delivery errors and Google's sender-requirements check. Updated twice a day.</p></div>
      ${d.connected ? `<div class="row"><button class="btn" id="pm-add" ${d.status && d.status.running ? 'disabled' : ''}>${icon('plus')}Add missing domains</button><button class="btn btn-primary" id="pm-sync" ${d.status && d.status.running ? 'disabled' : ''}>${icon('refresh')}Sync now</button></div>` : ''}</div>
    <div class="stack">
      ${d.connected ? `<div class="note note-info"><span class="note-icon">${icon('check')}</span><div>Connected as <strong>${esc(d.email || '')}</strong>${d.status && d.status.running ? ' · sync running' : d.last_sync ? ` · last sync ${esc(fmtWhen(d.last_sync))}` : ''}. <button class="linklike" id="pm-disconnect">Disconnect</button>
        ${d.last_error ? `<div class="small access-off" style="margin-top:4px">${esc(d.last_error)}</div>` : ''}</div></div>
      ${d.status && d.status.running ? `<div class="card card-pad" id="pm-progress">${pmProgress(d.status.progress)}</div>` : ''}
      <div class="pay-tiles">
        <div class="pay-tile"><div class="kpi-label">Client domains</div><div class="kpi-value">${rows.length}</div><div class="kpi-sub">${n((r) => r.state === 'verified')} verified in Postmaster</div></div>
        <div class="pay-tile"><div class="kpi-label">With Gmail data</div><div class="kpi-value">${n((r) => r.spam != null)}</div><div class="kpi-sub">Gmail only reports domains sending enough volume</div></div>
        <div class="pay-tile"><div class="kpi-label">Spam rate 0.1–0.3%</div><div class="kpi-value">${n((r) => spamLevel(r.spam7 ?? r.spam) === 'warn')}</div><div class="kpi-sub">Watch: Google's target is under 0.1%</div></div>
        <div class="pay-tile strong"><div class="kpi-label">Spam rate 0.3%+</div><div class="kpi-value">${n((r) => spamLevel(r.spam7 ?? r.spam) === 'bad')}</div><div class="kpi-sub">Gmail starts blocking / spam-foldering</div></div>
      </div>` : setup}
      ${d.connected ? `<div class="card">
        ${filterBar('pm', [
          { name: 'source', label: 'Domains: all', options: [['client', 'Client domains'], ['prewarmed', 'Pre-warmed domains'], ['active', 'Active domains list']] },
          { name: 'state', label: 'Postmaster: any', options: [['verified', 'Verified'], ['unverified', 'Needs TXT record'], ['missing', 'Not in Postmaster'], ['error', 'Error']] },
          { name: 'spam', label: 'Spam rate: any', options: [['bad', '0.3% or more'], ['warn', '0.1–0.3%'], ['good', 'Under 0.1%'], ['none', 'No data']] },
        ])}
        <div class="pw-bulk" id="pm-bulk" hidden><span id="pm-count"></span>
          <button class="btn btn-sm btn-primary" id="pm-add-sel">${icon('plus')}Add to Postmaster</button>
          <button class="btn btn-sm btn-ghost" id="pm-clear">Clear</button></div>
        ${rows.length ? `<div class="table-wrap"><table class="pm-table">
          <thead><tr><th class="mb-chk"><input type="checkbox" id="pm-all" aria-label="Select all shown"></th><th>Domain</th><th>Postmaster</th><th class="num">Spam rate</th><th>Last 30 days</th><th class="num">7-day avg</th><th class="num">SPF / DKIM / DMARC</th><th class="num">Delivery errors</th><th>Gmail requirements</th></tr></thead>
          <tbody>${rows.map((r) => {
            const lvl = spamLevel(r.spam7 ?? r.spam);
            const [label, cls] = PM_STATE[r.state] || PM_STATE.missing;
            const src = r.sources || [];
            const from = [r.clients, src.includes('prewarmed') ? 'Pre-warmed' : '', !r.clients && src.includes('active') ? 'Active domains list' : ''].filter(Boolean).join(' · ');
            return `<tr data-search="${searchText(r.domain, r.clients)}" data-state="${r.state}" data-spam="${lvl}" data-source="${src.join(' ')}">
              <td class="mb-chk"><input type="checkbox" class="pm-sel" value="${esc(r.domain)}" aria-label="Select ${esc(r.domain)}"></td>
              <td><strong>${esc(r.domain)}</strong><div class="muted small">${esc(from)}${r.active ? '' : ' · not active'}</div>${r.alerted_at ? `<div class="small access-off">Client alerted ${esc(fmtDate(r.alerted_at))}</div>` : ''}</td>
              <td><span class="pm-pill ${cls}" ${r.error ? `title="${esc(r.error)}"` : ''}>${label}</span>
                ${r.state === 'unverified' && r.txt_token ? `<div class="pm-txt"><span class="muted small">TXT on ${esc(r.domain)}:</span><code title="${esc(r.txt_token)}">${esc(r.txt_token)}</code>
                  <button class="pw-btn" data-copy-text="${esc(r.txt_token)}" title="Copy the TXT value">${icon('copy')}</button><button class="btn btn-sm" data-pm-verify="${esc(r.domain)}">Verify</button></div>` : ''}</td>
              <td class="num"><span class="pm-rate pm-${spamLevel(r.spam)}">${pctOf(r.spam)}</span>${r.last_day ? `<div class="muted small">${esc(fmtDate(r.last_day))}</div>` : ''}</td>
              <td>${spark(r.series) || '<span class="muted small">—</span>'}</td>
              <td class="num"><span class="pm-rate pm-${lvl}">${pctOf(r.spam7)}</span></td>
              <td class="num small">${[r.spf7, r.dkim7, r.dmarc7].map((v) => (v == null ? '—' : `<span class="${v < 0.98 ? 'access-off' : ''}">${pctOf(v, 0)}</span>`)).join(' / ')}</td>
              <td class="num small">${r.errors7 == null ? '—' : `<span class="${r.errors7 >= 0.05 ? 'access-off' : ''}">${pctOf(r.errors7, 1)}</span>`}</td>
              <td>${complianceCell(r.compliance)}</td></tr>`;
          }).join('')}</tbody></table></div>` : '<div class="empty">No client domains yet. Domains come in from mailbox uploads, orders and the Domains page.</div>'}
      </div>
      <details class="card"><summary class="card-head"><h2>How it works</h2></summary><div class="card-pad muted small pm-help">
        <p><strong>Spam rate</strong> is the share of Gmail users who marked the domain's mail as spam (DKIM-signed mail to the inbox). Keep it under <strong>0.1%</strong>; at <strong>0.3%</strong> Gmail starts rejecting or spam-foldering. Google retired the old domain/IP "reputation" grades; this is Gmail's signal now.</p>
        <p><strong>Getting a domain in:</strong> <em>Add missing domains</em> adds every client domain to Postmaster Tools and shows the TXT record each needs. Add it to the domain's DNS and the portal verifies it on the next sync (or click Verify). Domains you already verified in Postmaster Tools appear automatically.</p>
        <p><strong>No data?</strong> Gmail only shows stats for days a domain sent a meaningful volume to Gmail users (roughly a few hundred or more a day), so new or low-volume domains stay empty. Data appears with about a day's delay.</p>
      </div></details>${setup}` : ''}
    </div>`);
  wireFilterBar('pm');
  // Choosing domains (e.g. filter to Pre-warmed, select all) and adding just those.
  const chosen = new Set();
  const shownBoxes = () => [...document.querySelectorAll('.pm-sel')].filter((c) => !c.closest('tr').hidden);
  const syncSel = () => {
    const bulk = document.getElementById('pm-bulk');
    if (!bulk) return;
    bulk.hidden = !chosen.size;
    const notIn = rows.filter((r) => chosen.has(r.domain) && r.state !== 'verified').length;
    document.getElementById('pm-count').innerHTML = `<strong>${chosen.size}</strong> selected${notIn < chosen.size ? ` · ${chosen.size - notIn} already verified` : ''}`;
    const all = document.getElementById('pm-all');
    const shown = shownBoxes();
    if (all) all.checked = shown.length > 0 && shown.every((c) => c.checked);
  };
  document.querySelectorAll('.pm-sel').forEach((c) => { c.onchange = () => { if (c.checked) chosen.add(c.value); else chosen.delete(c.value); syncSel(); }; });
  const allBox = document.getElementById('pm-all');
  if (allBox) allBox.onchange = () => { shownBoxes().forEach((c) => { c.checked = allBox.checked; if (allBox.checked) chosen.add(c.value); else chosen.delete(c.value); }); syncSel(); };
  // Filters change which rows show: keep the header box in step.
  document.querySelectorAll('[data-fb="pm"] select, [data-fb="pm"] input, [data-fb="pm"] .fb-clear').forEach((el) => el.addEventListener(el.tagName === 'BUTTON' ? 'click' : 'input', () => setTimeout(syncSel)));
  const clearSel = document.getElementById('pm-clear');
  if (clearSel) clearSel.onclick = () => { chosen.clear(); document.querySelectorAll('.pm-sel').forEach((c) => { c.checked = false; }); syncSel(); };
  const addSel = document.getElementById('pm-add-sel');
  if (addSel) {
    addSel.onclick = async () => {
      if (!chosen.size) return;
      if (!confirm(`Add ${chosen.size} domain${chosen.size === 1 ? '' : 's'} to Google Postmaster? Domains on our Cloudflare get their TXT record and are verified automatically.`)) return;
      try {
        const r = await api('POST', '/api/admin/postmaster/sync', { add: true, domains: [...chosen] });
        toast(r.already ? 'A sync is already running. Try again when it finishes.' : `Adding ${chosen.size} domain${chosen.size === 1 ? '' : 's'} in the background`);
        if (!r.already) route();
      } catch (ex) { toast(ex.message); }
    };
  }
  const form = document.getElementById('pm-client');
  if (form) onSubmit(form, async (f) => { await api('PUT', '/api/admin/postmaster/client', { client_id: f.client_id, client_secret: f.client_secret }); toast('Saved'); route(); });
  const connect = document.getElementById('pm-connect');
  if (connect) connect.onclick = async () => { try { location.href = (await api('GET', '/api/admin/postmaster/connect')).url; } catch (ex) { toast(ex.message); } };
  const start = async (body) => {
    try {
      const r = await api('POST', '/api/admin/postmaster/sync', body);
      toast(r.already ? 'A sync is already running' : body.add ? 'Adding domains in the background. You can leave this page.' : 'Sync started');
      route();
    } catch (ex) { toast(ex.message); }
  };
  const sync = document.getElementById('pm-sync');
  if (sync) sync.onclick = () => start({ add: false });
  const add = document.getElementById('pm-add');
  if (add) {
    add.onclick = () => {
      const missing = rows.filter((r) => r.state === 'missing');
      const activeMissing = missing.filter((r) => r.active).length;
      const dlg = modalShell('Add domains to Google Postmaster', `
        <p class="muted small" style="margin:0 0 12px">Each domain is added to Postmaster Tools for <strong>${esc(d.email || '')}</strong> and gets a TXT record to prove you own it. Gmail data then shows up for the ones sending enough mail.</p>
        <div class="field"><label class="check"><input type="radio" name="scope" value="active" checked> Active domains only <span class="muted small">(${activeMissing} not in Postmaster yet)</span></label>
          <label class="check"><input type="radio" name="scope" value="all"> All client domains <span class="muted small">(${missing.length}, including cancelled / inactive)</span></label></div>
        <p class="muted small">${d.cloudflare ? '<strong>Domains on our Cloudflare get their TXT record automatically</strong> and are verified right away (on every sync, also for domains added earlier).' : 'Connect Cloudflare in Settings to add the TXT records automatically.'}</p>
        <p class="muted small" style="margin:0 0 14px">It runs in the background (thousands of domains take a while; about 1 to 2 seconds each). Domains not on Cloudflare show their TXT record here to add at their DNS host.</p>
        <div class="row"><button class="btn btn-primary" type="submit">${icon('plus')}Start</button><button class="btn" type="button" data-close2>Cancel</button></div>`);
      dlg.querySelector('[data-close2]').onclick = () => dlg.close();
      onSubmit(dlg.querySelector('form'), async (f) => { dlg.close(); await start({ add: true, scope: f.scope }); });
    };
  }
  // While a sync runs, show its progress and refresh when it ends.
  const st = d.status || {};
  const bar = document.getElementById('pm-progress');
  if (bar && st.running) {
    const tick = async () => {
      if (!location.hash.startsWith('#/admin/postmaster') || !document.body.contains(bar)) return;
      try {
        const s2 = await api('GET', '/api/admin/postmaster/status');
        if (!s2.running) { route(); return; }
        bar.innerHTML = pmProgress(s2.progress);
      } catch { /* keep polling */ }
      setTimeout(tick, 3000);
    };
    setTimeout(tick, 3000);
  }
  const dis = document.getElementById('pm-disconnect');
  if (dis) dis.onclick = async () => { if (!confirm('Disconnect Google Postmaster? The stats already pulled stay.')) return; await api('DELETE', '/api/admin/postmaster'); route(); };
  document.querySelectorAll('[data-pm-verify]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try { const r = await api('POST', '/api/admin/postmaster/verify', { domain: b.dataset.pmVerify }); toast(r.verified ? `${b.dataset.pmVerify} verified` : 'Not verified yet. Check the TXT record and try again in a few minutes.'); if (r.verified) route(); } catch (ex) { toast(ex.message); }
      b.disabled = false;
    };
  });
  document.querySelectorAll('.pm-table [data-copy-text]').forEach((b) => {
    b.onclick = async () => { try { await navigator.clipboard.writeText(b.dataset.copyText); toast('TXT value copied'); } catch { toast('Couldn\'t copy'); } };
  });
}

// The 2FA import card: on one client's page (who set) or on the Mailboxes
// overview, where accounts are matched to every client's mailboxes by email.
function otpImportCard({ who = '', set = 0, total = 0 }) {
  const all = !who;
  return `<details class="card otp-import"${set || all ? '' : ' open'}>
    <summary class="card-head"><h2>${icon('key')} 2-Step Verification codes</h2><span class="muted small">${all ? 'Import from Google Authenticator for all clients at once' : `${set} of ${total} mailboxes have a 2FA key`}</span></summary>
    <form class="card-pad" id="otp-bulk">
      <p class="muted small" style="margin:0 0 12px">${all
        ? 'Import your Google Authenticator accounts once: each one is matched by email to the client who owns that mailbox, and that client then sees its live 6-digit code (with a Copy button) on their Mailboxes page. Clients only ever see codes for their own mailboxes, never the key and never anyone else\'s. Accounts that aren\'t a client mailbox are skipped.'
        : `Attach each mailbox's authenticator key and ${who} sees its live 6-digit code (with a Copy button) on their Mailboxes page. Only the code is shown to them, never the key, and only for their own mailboxes.`} Our Google sign-in for sequencer connections types the code too.</p>
      <div class="otp-ways">
        <div><strong>Already in our Google Authenticator</strong><span class="muted small">On the phone: Google Authenticator → ⋮ → Transfer accounts → Export accounts → select all → Next. Take a photo of each QR code (Android blocks screenshots there) and add the photos with <em>Read QR images</em>.</span></div>
        <div><strong>Setting up a new mailbox</strong><span class="muted small">Signed in as the mailbox: Google Account → Security → 2-Step Verification → Authenticator → <em>Can't scan it?</em> Paste <span class="mono">email, key</span> below, then type the code the portal shows into Google to finish.</span></div>
      </div>
      <div class="field"><label for="otp-text">Keys <span class="muted small">(one per line: <span class="mono">email, key</span>, an <span class="mono">otpauth://</span> link or an export link)</span></label>
        <textarea id="otp-text" name="text" rows="5" class="mono" placeholder="john@acmegrowth.com, abcd efgh ijkl mnop qrst uvwx yz23 4567"></textarea></div>
      <div class="row"><label class="btn btn-sm" for="otp-qr">${icon('upload')} Read QR images</label><input id="otp-qr" type="file" accept="image/*" multiple hidden>
        <span class="muted small" id="otp-qr-note" role="status"></span></div>
      <div class="row" style="margin-top:12px"><button class="btn btn-primary" type="submit">Attach keys</button><span class="muted small">A CSV upload with a <span class="mono">2fa</span> column works too.</span></div>
      <div class="error"></div>
    </form>
  </details>`;
}

// Admin: attach 2FA keys (one mailbox, or many at once incl. Google Authenticator export QR codes).
function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const el = document.createElement('script');
    el.src = src; el.onload = resolve; el.onerror = () => reject(new Error('Couldn\'t load the QR reader. Reload and try again.'));
    document.head.appendChild(el);
  });
}
async function readQr(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  const ctx = c.getContext('2d');
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const hit = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
  return hit ? hit.data : null;
}
function wireOtpAdmin(clientId) {
  const importUrl = clientId ? `${API()}/clients/${clientId}/totp` : `${API()}/totp-import`;
  const form = document.getElementById('otp-bulk');
  if (form) {
    const qr = document.getElementById('otp-qr');
    const note = document.getElementById('otp-qr-note');
    const text = document.getElementById('otp-text');
    qr.onchange = async () => {
      const files = [...qr.files];
      if (!files.length) return;
      note.textContent = 'Reading…';
      try {
        await loadScript('/vendor/jsQR.js');
        let ok = 0;
        const missed = [];
        for (const f of files) {
          const data = await readQr(f).catch(() => null);
          if (data && /^otpauth(-migration)?:/i.test(data)) { text.value = `${text.value.trim()}\n${data}`.trim(); ok += 1; } else missed.push(f.name);
        }
        note.textContent = `${ok} QR code${ok === 1 ? '' : 's'} read${missed.length ? `. No authenticator QR found in: ${missed.slice(0, 3).join(', ')}` : '. Click Attach keys.'}`;
      } catch (ex) { note.textContent = ex.message; }
      qr.value = '';
    };
    onSubmit(form, async (d) => {
      const r = await api('POST', importUrl, { text: d.text });
      const extra = [r.unknown.length ? `${r.unknown.length} not ${clientId ? 'this client\'s' : 'a client mailbox'}: ${r.unknown.slice(0, 3).join(', ')}${r.unknown.length > 3 ? '…' : ''}` : '', r.bad.length ? `${r.bad.length} unreadable line${r.bad.length === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');
      toast(`2FA added to ${r.updated} mailbox${r.updated === 1 ? '' : 'es'}${!clientId && r.updated ? ` of ${r.clients} client${r.clients === 1 ? '' : 's'}` : ''}${extra ? `. ${extra}` : ''}`);
      route();
    });
  }
  document.querySelectorAll('[data-otp-set]').forEach((b) => {
    b.onclick = () => {
      const has = Boolean(b.dataset.has);
      const dlg = modalShell(`2FA key for ${esc(b.dataset.email)}`, `
        <p class="muted small" style="margin:0 0 12px">Paste the authenticator key Google shows under <em>Can't scan it?</em> when you set up an authenticator app (or an <span class="mono">otpauth://</span> link). The client only ever sees the 6-digit code.</p>
        <div class="field"><label for="otp-key">Setup key</label><input id="otp-key" name="key" class="mono" autocomplete="off" placeholder="abcd efgh ijkl mnop qrst uvwx yz23 4567" ${has ? '' : 'required'}></div>
        <div class="otp-preview muted small" id="otp-preview" role="status"></div>
        <div class="row"><button class="btn btn-primary" type="submit">${has ? 'Replace key' : 'Save key'}</button>${has ? '<button class="btn btn-danger" type="button" id="otp-remove">Remove 2FA</button>' : ''}</div>`);
      onSubmit(dlg.querySelector('form'), async (d) => {
        if (!d.key.trim()) throw new Error('Paste the setup key');
        const r = await api('PUT', `${API()}/mailboxes/${b.dataset.otpSet}/totp`, { key: d.key });
        dlg.querySelector('#otp-preview').innerHTML = `Saved. Current code: <strong class="mono">${fmtOtp(r.code)}</strong>. Type it into Google to finish turning on 2-Step Verification.`;
        dlg.querySelector('button[type=submit]').textContent = 'Saved';
        dlg.addEventListener('close', () => route());
      });
      const rm = dlg.querySelector('#otp-remove');
      if (rm) {
        rm.onclick = async () => {
          if (!confirm(`Remove the 2FA key for ${b.dataset.email}? The client won't see codes for it any more.`)) return;
          try { await api('PUT', `${API()}/mailboxes/${b.dataset.otpSet}/totp`, { key: '' }); dlg.close(); toast('2FA key removed'); route(); } catch (ex) { toast(ex.message); }
        };
      }
    };
  });
}

// ------------------------------------------------------------------ domains

const PROVIDER_NAME = { google: 'Google Workspace', microsoft: 'Microsoft 365', zoho: 'Zoho', other: 'Other provider', none: 'No MX' };

// MX / SPF / DMARC / DKIM chips from a domain's last DNS check.
// The four DNS checks of a domain's last run: ok true / false, or null when
// not checked for its provider.
function dnsChecks(d) {
  const r = d.dns;
  if (!r) return null;
  const has = (re) => r.issues.some((i) => re.test(i));
  return [
    { label: 'MX', ok: r.mx.length > 0 && !has(/^MX points/), title: r.mx.join(', ') || 'No MX records' },
    { label: 'SPF', ok: Boolean(r.spf) && !has(/^SPF/), title: r.spf || 'No SPF record' },
    { label: 'DMARC', ok: Boolean(r.dmarc), title: r.dmarc || 'No DMARC record' },
    { label: 'DKIM', ok: r.dkim, title: r.dkim === null ? 'Not checked for this provider' : r.dkim ? 'DKIM found' : 'DKIM not found' },
  ];
}
function dnsChips(d) {
  const checks = dnsChecks(d);
  if (!checks) return '';
  return `<div class="dns-chips">${checks.map((c) => `<span class="dns-chip ${c.ok === null ? 'dc-na' : c.ok ? 'dc-ok' : 'dc-bad'}" title="${esc(c.title)}"><span class="dc-ico">${icon(c.ok === null ? 'minus' : c.ok ? 'check' : 'x')}</span>${c.label}</span>`).join('')}</div>`;
}
// Overall health: a ring filled by the share of checks that pass, a label and the score.
const DNS_HEALTH = { ok: ['dh-ok', 'Healthy'], warning: ['dh-warn', 'Needs attention'], error: ['dh-err', 'DNS problem'] };
function dnsBadge(d) {
  const checks = dnsChecks(d);
  if (!d.dns_status || !checks) return '<span class="dns-health dh-wait"><span class="spin"></span><span class="dh-label">Checking DNS…</span></span>';
  const counted = checks.filter((c) => c.ok !== null);
  const passed = counted.filter((c) => c.ok).length;
  const pct = counted.length ? Math.round((passed / counted.length) * 100) : 0;
  const [cls, label] = DNS_HEALTH[d.dns_status] || DNS_HEALTH.warning;
  return `<span class="dns-health ${cls}"><span class="dh-ring" style="--p:${pct}"><span>${icon(d.dns_status === 'ok' ? 'check' : d.dns_status === 'error' ? 'x' : 'alert')}</span></span><span class="dh-label">${label}</span><span class="dh-score">${passed}/${counted.length}</span></span>`;
}
const dnsIssues = (d) => (d.dns && d.dns.issues.length ? `<div class="dns-issues">${d.dns.issues.map((i) => `<div class="dns-issue">${icon('alert')}<span>${esc(i)}</span></div>`).join('')}</div>` : '');

// Client: their domains and DNS health.
// Cloudflare status of a domain: badge plus what's happening with the nameservers.
function cfCell(d, { client = false } = {}) {
  if (!d.cf_status) return '<span class="cf-none">Not on Cloudflare</span>';
  const logo = '<img class="cf-logo" src="/brand-logo/cloudflare" alt="Cloudflare">';
  const ns = (d.cf_nameservers || []).map((n) => `<div class="cf-ns-row"><span class="mono">${esc(n)}</span><button class="icon-btn icon-btn-sm" type="button" data-copy-ns="${esc(n)}" title="Copy" aria-label="Copy ${esc(n)}">${icon('copy')}</button></div>`).join('');
  const host = d.host_label || '';
  if (d.cf_status === 'error') return `<span class="cf-st cf-err">${logo}Cloudflare error</span><div class="cf-msg cf-msg-bad">${icon('alert')}<span>${esc(d.cf_error)}</span></div>`;
  if (d.cf_status === 'active') return `<span class="cf-st cf-ok">${logo}Active on Cloudflare</span>`;
  let line = '';
  if (d.ns_status === 'updated') line = `<div class="cf-msg">${icon('clock')}<span>Nameservers switched${host ? ` at ${esc(host)}` : ''}${d.ns_updated_at ? ` on ${fmtDate(d.ns_updated_at)}` : ''}. Waiting for Cloudflare to see them (usually minutes, up to 24 hours).</span></div>`;
  else if (d.ns_status === 'failed') line = `<div class="cf-msg cf-msg-bad">${icon('alert')}<span>Couldn't switch the nameservers. ${esc(d.ns_error)}</span></div>`;
  else line = `<div class="cf-msg">${icon('info')}<span>${client ? 'Set these nameservers at your domain host' : 'The client sets these nameservers at their host'}${host ? ` (${esc(host)})` : ''}:</span></div>`;
  return `<span class="cf-st cf-wait">${logo}<span class="spin"></span>Pending</span>${line}${ns ? `<div class="cf-ns">${ns}</div>` : ''}`;
}

// Client: their domains, DNS health, and (when Cloudflare is set up) their
// domain hosts and adding domains that move to Mithmill's Cloudflare.
function renderMyDomains(rows, hostsData = {}) {
  const { hosts = [], providers = [], cloudflareReady = false, serverIp = '' } = hostsData;
  const problems = rows.filter((d) => d.dns_status && d.dns_status !== 'ok').length;
  const prov = (k) => providers.find((p) => p.key === k) || {};
  shell(CLIENT_TABS, '#/domains', `
    <div class="page-head"><div><h1>Domains</h1><p class="muted">Your sending domains, the mailbox type on each, and their DNS health (checked daily).</p></div></div>
    <div class="stack">
      ${cloudflareReady ? `<div class="charts">
        <div class="card">
          <div class="card-head"><div class="head-ico"><span class="head-step">1</span><div><h2>Your domain hosts</h2><div class="muted small">Where your domains are registered. Connect one with its API key so we can switch the nameservers for you.</div></div></div></div>
          ${hosts.length ? `<div class="acct-list">${hosts.map((h) => acctCard({
            key: h.provider,
            title: esc(h.label),
            meta: `${esc(provName(prov(h.provider)).name || h.provider)}${h.hint ? ` · key <span class="mono">${esc(h.hint)}</span>` : ''}`,
            stats: `<span class="pill"><strong>${h.domain_count}</strong> domain${h.domain_count === 1 ? '' : 's'}</span>`,
            actions: `<button class="btn btn-sm btn-ghost" data-host-del="${h.id}" data-name="${esc(h.label)}">Remove</button>`,
            error: h.last_error ? `<div class="small access-off">${esc(h.last_error)}</div>` : '',
          })).join('')}</div>` : ''}
          <form class="card-pad prov-form" id="host-form">
            <div class="prov-head"><h3>${hosts.length ? 'Add another domain host' : 'Where are your domains registered?'}</h3><span class="muted small">Pick your registrar. You'll paste its API key next.</span></div>
            ${providerPicker(providers, 'host-provider')}
            <div class="prov-body">
              <div id="host-fields"></div>
              <div class="row"><button class="btn btn-primary" type="submit">Test &amp; connect</button><span class="muted small secure-note">${icon('lock')} Keys are checked first, then stored encrypted.</span></div>
              <div class="error"></div>
            </div>
          </form>
        </div>
        <form class="card card-pad" id="dom-client-add">
          <div class="head-ico" style="margin-bottom:10px"><span class="head-step">2</span><h2>Add domains</h2></div>
          <p class="muted small" style="margin:0 0 14px">We add each domain to our Cloudflare (keeping its current DNS records, so email keeps working) and switch its nameservers at your host. The domain is active once Cloudflare sees the new nameservers.</p>
          <div class="field"><label for="dc-text">Domains (one per line)</label><textarea id="dc-text" name="text" rows="5" placeholder="yourdomain.com&#10;getyourdomain.com" required></textarea></div>
          <div class="field"><label for="dc-host">Registered at</label><select id="dc-host" name="host_id" required>${hosts.length ? hosts.map((h) => `<option value="${h.id}">${esc(h.label)} (${esc(prov(h.provider).name || h.provider)})</option>`).join('') : '<option value="">Connect a domain host first</option>'}</select></div>
          <div class="row"><button class="btn btn-primary" type="submit" ${hosts.length ? '' : 'disabled'}>Add &amp; move to Cloudflare</button></div>
          <div class="error"></div>
        </form>
      </div>` : ''}
      <div class="card">
      ${rows.length ? `<div class="card-head"><div><h2>${rows.length} domain${rows.length === 1 ? '' : 's'}</h2>${problems ? `<div class="small access-off">${problems} need${problems === 1 ? 's' : ''} attention. We're on it; we'll contact you if we need anything.</div>` : '<div class="muted small">All DNS records look good.</div>'}</div></div>
      <div class="table-wrap"><table class="dom-table">
        <thead><tr><th>Domain</th><th>Mailbox type</th><th class="num">Mailboxes</th><th>Domain health</th><th>Cloudflare</th><th>DNS</th><th>Last checked</th><th></th></tr></thead>
        <tbody>${rows.map((d) => `<tr>
          <td><strong class="mono">${esc(d.domain)}</strong>${d.host_label ? `<div class="muted small">${esc(d.host_label)}</div>` : ''}</td>
          <td>${typeChip(d.inbox_type, d.inbox_label)}</td>
          <td class="num">${d.mailbox_count || '<span class="muted">0</span>'}</td>
          <td class="nowrap"><a href="#/domain-guard" class="plain-link">${healthCell(d)}</a></td>
          <td class="cf-cell">${cfCell(d, { client: true })}</td>
          <td>${dnsBadge(d)}${dnsChips(d)}</td>
          <td class="small">${d.dns_checked_at ? fmtWhen(d.dns_checked_at) : '—'}</td>
          <td><div class="row" style="flex-wrap:nowrap;gap:6px">${d.cf_status && d.cf_status !== 'active' ? `<button class="btn btn-sm" data-dc-check="${d.id}">${d.ns_status === 'failed' || d.cf_status === 'error' ? 'Retry' : 'Check now'}</button>` : ''}
            ${d.added_by_client ? `<button class="btn btn-sm btn-ghost" data-dc-del="${d.id}" data-domain="${esc(d.domain)}">Remove</button>` : ''}</div></td>
        </tr>`).join('')}</tbody></table></div>` : '<div class="empty">Your domains will appear here once they\'re added.</div>'}
      </div>
    </div>`);
  const reload = async () => renderMyDomains((await api('GET', '/api/domains')).domains, await api('GET', '/api/domain-hosts'));
  const hostForm = document.getElementById('host-form');
  if (hostForm) {
    wirePicker('host-provider', (key) => {
      const p = prov(key);
      document.getElementById('host-fields').innerHTML = !p.key ? '' : `
        <p class="muted small" style="margin:0 0 10px">${esc(p.help)}</p>
        ${p.needsIp && serverIp ? `<div class="note note-info" style="margin:0 0 12px"><span>Whitelist this IP in Namecheap: <strong class="mono">${esc(serverIp)}</strong></span></div>` : ''}
        ${p.fields.map((f) => `<div class="field"><label for="hf-${f.key}">${esc(f.label)}${f.optional ? ' <span class="muted small">(optional)</span>' : ''}</label>
          <input id="hf-${f.key}" name="cred_${f.key}" ${f.secret ? 'type="password" autocomplete="off"' : 'autocomplete="off"'} ${f.optional ? '' : 'required'}></div>`).join('')}
        <div class="field"><label for="hf-label">Name it <span class="muted small">(optional)</span></label><input id="hf-label" name="label" placeholder="e.g. Main ${esc(provName(p).name)}"></div>`;
    });
    onSubmit(hostForm, async (d) => {
      const creds = Object.fromEntries(Object.entries(d).filter(([k]) => k.startsWith('cred_')).map(([k, v]) => [k.slice(5), v]));
      await api('POST', '/api/domain-hosts', { provider: d.provider, label: d.label, creds });
      toast('Domain host connected');
      await reload();
    });
  }
  const addForm = document.getElementById('dom-client-add');
  if (addForm) {
    onSubmit(addForm, async (d) => {
      const btn = addForm.querySelector('[type=submit]');
      btn.textContent = 'Adding… (this can take a minute)';
      const r = await api('POST', '/api/domains', { text: d.text, host_id: d.host_id });
      toast(`${r.added} domain${r.added === 1 ? '' : 's'} added${r.failed ? `, ${r.failed} need${r.failed === 1 ? 's' : ''} attention (see below)` : ''}`);
      await reload();
    });
  }
  document.querySelectorAll('[data-host-del]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm(`Remove ${b.dataset.name}? Its API keys are deleted. Domains already moved stay on Cloudflare.`)) return;
      try { await api('DELETE', `/api/domain-hosts/${b.dataset.hostDel}`); await reload(); } catch (ex) { toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-dc-check]').forEach((b) => {
    b.onclick = async () => { b.disabled = true; b.textContent = 'Checking…'; try { await api('POST', `/api/domains/${b.dataset.dcCheck}/connect`, {}); } catch (ex) { toast(ex.message); } await reload(); };
  });
  document.querySelectorAll('[data-dc-del]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm(`Remove ${b.dataset.domain} from your list? (It stays on Cloudflare; ask us if you want it removed there too.)`)) return;
      try { await api('DELETE', `/api/domains/${b.dataset.dcDel}`); await reload(); } catch (ex) { toast(ex.message); }
    };
  });
}

// Admin: clients and their domains.
// ------------------------------------------------------------------ active domains
// Mithmill's own sending domains. The owner sees all; team members the owner
// gives access see only the ones they add. Cancel emails the owner a list to
// cancel (with each domain's creation date and users).
function canActiveDomains() { return isOwner() || Boolean(state.me && state.me.role === 'staff' && state.me.domains_access); }
function adminActiveDomains(data) {
  const { rows, team, today, tags = [] } = data;
  const ui = state.adUi || (state.adUi = { tab: 'active', q: '', by: '', tag: '', page: 1, sel: new Set() });
  const tagById = new Map(tags.map((t) => [t.id, t]));
  if (ui.tag && ui.tag !== 'none' && !tagById.has(Number(ui.tag))) ui.tag = '';
  const tagsOf = (r) => (r.tag_ids || []).map((id) => tagById.get(id)).filter(Boolean);
  const tagChip = (t, extra = '') => `<span class="dtag dtag-${esc(t.color)}" ${extra}>${esc(t.name)}</span>`;
  const PAGE = 50;
  const ids = new Set(rows.map((r) => r.id));
  [...ui.sel].forEach((id) => { if (!ids.has(id)) ui.sel.delete(id); });
  const age = (d) => (d ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${String(d).slice(0, 10)}T00:00:00Z`)) / 86400000) : null);
  const active = rows.filter((r) => r.status === 'active');
  const cancelled = rows.filter((r) => r.status === 'cancelled');
  const users = active.reduce((n, r) => n + (r.users_count || 0), 0);
  // The same domain can be bought more than once (more users on another date): count the purchases per domain.
  const buys = new Map();
  rows.forEach((r) => { const k = `${r.status}|${r.domain.toLowerCase()}`; buys.set(k, (buys.get(k) || 0) + 1); });
  const distinctActive = new Set(active.map((r) => r.domain.toLowerCase())).size;
  const month = today.slice(0, 7);
  const addedMonth = active.filter((r) => String(r.created_on || '').slice(0, 7) === month).length;
  const who = (r) => r.added_name || r.added_email || '—';
  const seller = (r) => r.sold_name || r.sold_email || '';
  const owner = isOwner();
  const card = (tone, ico, label, value, sub) => `<div class="inv-kpi kpi-${tone}" style="cursor:default"><span class="inv-kpi-ico">${icon(ico)}</span><span class="inv-kpi-body"><span class="inv-kpi-label">${label}</span><span class="inv-kpi-value">${value}</span><span class="inv-kpi-sub">${sub}</span></span></div>`;

  shell(ADMIN_TABS, '#/admin/active-domains', `
    <div class="page-head"><div><h1>Active domains</h1><p class="muted">${owner ? 'Your sending domains, with their creation date and users. Team members you give access (Team page) see only the domains they add.' : 'The domains you\'ve added, with their creation date and users.'} Cancelling a domain emails ${owner ? 'you' : 'the owner'} the list to cancel.</p></div>
      <div class="row"><a class="btn" href="/api/active-domains-template.csv">${icon('download')}Sample CSV</a><button class="btn btn-primary" id="dmn-add">${icon('order')}Add domains</button></div></div>
    <div class="stack">
      <div class="inv-kpis">
        ${card('green', 'shield', 'Active domains', distinctActive, `${active.length} purchase${active.length === 1 ? '' : 's'} · ${addedMonth} this month`)}
        ${card('blue', 'team', 'Users', users, `across ${distinctActive} domain${distinctActive === 1 ? '' : 's'}`)}
        ${card('amber', 'calendar', 'Average age', active.length ? `${Math.round(active.reduce((n, r) => n + (age(r.created_on) || 0), 0) / active.length)} days` : '—', 'since creation')}
        ${card('red', 'close', 'Cancelled', cancelled.length, 'marked for cancellation')}
      </div>
      <div class="card">
        <div class="filter-bar pw-filters">
          <div class="seg">${[['active', `Active · ${active.length}`], ['cancelled', `Cancelled · ${cancelled.length}`]].map(([k, l]) => `<button type="button" class="seg-btn ${ui.tab === k ? 'on' : ''}" data-dmntab="${k}">${l}</button>`).join('')}</div>
          <label class="bulk-toggle" title="Paste a list of domains to find them all at once"><input type="checkbox" id="dmn-bulk-on" ${ui.bulk ? 'checked' : ''}><span>Bulk search</span></label>
          ${ui.bulk ? `<textarea class="fb-q bulk-q" id="dmn-q" rows="3" placeholder="Paste domains, one per line (or separated by commas or spaces)">${esc(ui.q)}</textarea>`
            : `<input type="search" class="fb-q" id="dmn-q" placeholder="Search domain, tag, provider…" value="${esc(ui.q)}">`}
          ${owner && team.length > 1 ? `<select id="dmn-by"><option value="">Sold by: anyone</option><option value="none" ${ui.by === 'none' ? 'selected' : ''}>Not assigned</option>${team.map((t) => `<option value="${t.id}" ${String(ui.by) === String(t.id) ? 'selected' : ''}>${esc(t.name || t.email)}</option>`).join('')}</select>` : ''}
          <select id="dmn-health"><option value="">Domain health: any</option>${HEALTH_FILTER.map(([v, l]) => `<option value="${v}" ${ui.health === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <select id="dmn-tagf"><option value="">Tag: any</option>${tags.map((t) => `<option value="${t.id}" ${String(ui.tag) === String(t.id) ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}<option value="none" ${ui.tag === 'none' ? 'selected' : ''}>No tag</option></select>
          <button type="button" class="btn btn-sm" id="dmn-tags">${icon('settings')}Tags</button>
          <button type="button" class="btn btn-sm" id="dmn-dl">${icon('download')}<span>Download</span></button>
        </div>
        <div class="bulk-result" id="dmn-bulkres" hidden></div>
        <div class="pw-bulk" id="dmn-bulk" hidden><span id="dmn-count"></span>
          ${ui.tab === 'active' ? `<button class="btn btn-sm btn-danger-solid" id="dmn-cancel">${icon('close')}Cancel domains</button>` : `<button class="btn btn-sm" id="dmn-restore">${icon('refresh')}Restore</button>`}
          <details class="menu tag-menu"><summary class="btn btn-sm">${icon('link')}Tag</summary><div class="menu-pop">
            ${tags.length ? `<div class="menu-label">Add or remove</div>${tags.map((t) => `<button type="button" class="menu-item" data-dmn-tagtoggle="${t.id}">${tagChip(t)}</button>`).join('')}<div class="menu-sep"></div>` : ''}
            <form class="tag-new" id="dmn-tagnew"><input name="name" maxlength="40" placeholder="New tag name…" autocomplete="off"><button class="btn btn-sm btn-primary" type="submit">Add</button></form>
          </div></details>
          ${owner ? `<button class="btn btn-sm" id="dmn-push">${icon('send')}Push to team member</button>` : ''}
          <button class="btn btn-sm btn-ghost menu-danger" id="dmn-del">Delete</button>
          <button class="btn btn-sm btn-ghost" id="dmn-clear">Clear</button></div>
        <div id="dmn-list"></div>
      </div>
    </div>`);

  const bulkList = () => [...new Set(ui.q.toLowerCase().split(/[\s,;]+/)
    .map((w) => w.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '').replace(/^.*@/, ''))
    .filter((w) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(w)))];
  const matches = () => {
    const words = ui.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    // Bulk search (or several domains pasted into search): show exactly those.
    const list = bulkList();
    if (ui.bulk ? list.length : list.length > 1) {
      const set = new Set(list);
      return rows.filter((r) => r.status === ui.tab && set.has(r.domain.toLowerCase()));
    }
    return rows.filter((r) => r.status === ui.tab && (!ui.health || pmKey(r) === ui.health) && (!ui.by || (ui.by === 'none' ? !r.sold_by : String(r.sold_by) === String(ui.by)))
      && (!ui.tag || (ui.tag === 'none' ? !(r.tag_ids || []).length : (r.tag_ids || []).includes(Number(ui.tag))))
      && words.every((w) => `${r.domain} ${r.provider} ${r.notes} ${who(r)} ${seller(r)} ${tagsOf(r).map((t) => t.name).join(' ')}`.toLowerCase().includes(w)));
  };
  const toCsv = (list) => [['domain', 'users', 'created', 'tags', 'provider', 'notes', 'status', 'sold by', 'added by', 'cancelled on'],
    ...list.map((r) => [r.domain, r.users_count, String(r.created_on || '').slice(0, 10), tagsOf(r).map((t) => t.name).join('; '), r.provider, r.notes, r.status, seller(r), who(r), r.cancelled_at ? String(r.cancelled_at).slice(0, 10) : ''])]
    .map((row) => row.map((v) => { const t = String(v ?? ''); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; }).join(',')).join('\n');
  const download = (list) => {
    if (!list.length) return toast('Nothing to download');
    const url = URL.createObjectURL(new Blob([toCsv(list)], { type: 'text/csv' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: `active-domains-${today}.csv` });
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
  };
  const reload = async () => adminActiveDomains(await api('GET', '/api/admin/active-domains'));

  function renderList() {
    try { drawList(); } catch (err) {
      console.error(err);
      document.getElementById('dmn-list').innerHTML = `<div class="empty">Couldn't show the list: ${esc(err.message)}. Please send this message to support.</div>`;
    }
  }
  function drawList() {
    const filtered = matches();
    const res = document.getElementById('dmn-bulkres');
    const list = bulkList();
    if (ui.bulk && list.length) {
      const found = new Set(filtered.map((r) => r.domain.toLowerCase()));
      const missing = list.filter((d) => !found.has(d));
      const allSel = filtered.length && filtered.every((r) => ui.sel.has(r.id));
      res.hidden = false;
      res.innerHTML = `<span class="bulk-stat ok">${icon('check')}<strong>${found.size}</strong> of ${list.length} found${filtered.length !== found.size ? ` · ${filtered.length} purchases` : ''}</span>
        ${missing.length ? `<span class="bulk-stat bad" title="${esc(missing.join(', '))}">${icon('x')}<strong>${missing.length}</strong> not on this list${ui.tab === 'active' ? ' (or cancelled)' : ''}: ${missing.slice(0, 6).map(esc).join(', ')}${missing.length > 6 ? '…' : ''}</span>` : ''}
        ${filtered.length ? `<button type="button" class="btn btn-sm ${allSel ? '' : 'btn-primary'}" id="dmn-bulk-sel">${allSel ? 'All selected' : `Select all ${filtered.length}`}</button>` : ''}`;
      const bs = document.getElementById('dmn-bulk-sel');
      if (bs) bs.onclick = () => { filtered.forEach((r) => ui.sel.add(r.id)); renderList(); };
    } else res.hidden = true;
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE));
    ui.page = Math.min(Math.max(1, ui.page), pages);
    const slice = filtered.slice((ui.page - 1) * PAGE, ui.page * PAGE);
    const allOn = slice.length && slice.every((r) => ui.sel.has(r.id));
    const pageNums = () => {
      const out = [];
      for (let i = 1; i <= pages; i++) if (i === 1 || i === pages || Math.abs(i - ui.page) <= 1) out.push(i); else if (out[out.length - 1] !== '…') out.push('…');
      return out.map((i) => (i === '…' ? '<span class="pg-gap">…</span>' : `<button type="button" class="pg-btn ${i === ui.page ? 'on' : ''}" data-page="${i}">${i}</button>`)).join('');
    };
    document.getElementById('dmn-list').innerHTML = filtered.length ? `
      <div class="table-wrap mb-wrap"><table class="mb-table dmn-table">
        <thead><tr><th class="mb-chk"><input type="checkbox" id="dmn-all" aria-label="Select this page" ${allOn ? 'checked' : ''}></th><th>Domain</th><th>Created</th><th class="num">Users</th><th>Domain health</th><th>Sold by</th><th>${ui.tab === 'cancelled' ? 'Cancelled' : 'Status'}</th><th></th></tr></thead>
        <tbody>${slice.map((r) => {
          const a = age(r.created_on);
          return `<tr data-id="${r.id}">
          <td class="mb-chk"><input type="checkbox" class="dmn-sel" value="${r.id}" ${ui.sel.has(r.id) ? 'checked' : ''} aria-label="Select ${esc(r.domain)}"></td>
          <td><div class="dmn-dom"><span class="dmn-ico">${brandLogo(r.provider, r.provider)}</span><div><strong class="dmn-name">${esc(r.domain)}</strong>${(buys.get(`${r.status}|${r.domain.toLowerCase()}`) || 0) > 1 ? `<button type="button" class="dmn-multi" data-dmn-domain="${esc(r.domain)}" title="Show all purchases of this domain">×${buys.get(`${r.status}|${r.domain.toLowerCase()}`)} purchases</button>` : ''}${r.provider || r.notes ? `<div class="pw-sub">${esc([r.provider, r.notes].filter(Boolean).join(' · '))}</div>` : ''}${tagsOf(r).length ? `<div class="dtags">${tagsOf(r).map((t) => tagChip(t, `data-dmn-tagfilter="${t.id}" title="Show only ${esc(t.name)}"`)).join('')}</div>` : ''}</div>
            <button class="icon-btn icon-btn-sm mb-copy" data-copy-ns="${esc(r.domain)}" data-copy-what="Domain" title="Copy domain">${icon('copy')}</button></div></td>
          <td class="nowrap">${r.created_on ? `<strong class="dmn-date">${fmtDate(String(r.created_on).slice(0, 10))}</strong><div class="pw-sub">${a === 0 ? 'today' : a > 0 ? `${a} day${a === 1 ? '' : 's'} ago` : 'in the future'}</div>` : '<span class="muted">—</span>'}</td>
          <td class="num"><span class="dmn-users">${icon('team')}${r.users_count}</span></td>
          <td class="nowrap">${healthCell(r)}</td>
          <td>${seller(r) ? `<div class="pw-sold">${personAvatar(seller(r), r.sold_email || '', 'av-sm')}<div><span class="small"><strong>${esc(seller(r))}</strong></span>${r.added_by !== r.sold_by ? `<div class="pw-sub">added by ${esc(who(r))}</div>` : ''}</div></div>` : `<span class="muted small">Not assigned</span>${owner ? `<div class="pw-sub">added by ${esc(who(r))}</div>` : ''}`}</td>
          <td>${r.status === 'active' ? '<span class="badge b-active">Active</span>' : `<span class="badge b-cancelled">Cancelled</span><div class="pw-sub">${r.cancelled_at ? fmtDate(String(r.cancelled_at).slice(0, 10)) : ''}${r.cancelled_name || r.cancelled_email ? ` · by ${esc(r.cancelled_name || r.cancelled_email)}` : ''}</div>`}</td>
          <td><div class="row inv-actions">
            ${r.status === 'active' ? `<button class="btn btn-sm btn-danger" data-dmn-cancel="${r.id}">${icon('close')}Cancel</button>` : `<button class="btn btn-sm" data-dmn-restore="${r.id}">${icon('refresh')}Restore</button>`}
            ${moreMenu(`<button type="button" class="menu-item" data-dmn-edit="${r.id}">${icon('settings')}Edit</button>${owner ? `<button type="button" class="menu-item" data-dmn-push="${r.id}">${icon('send')}Push to team member</button>` : ''}<div class="menu-sep"></div><button type="button" class="menu-item menu-danger" data-dmn-del="${r.id}">${icon('close')}Delete</button>`)}
          </div></td></tr>`;
        }).join('')}</tbody></table></div>
      <div class="pager"><span class="muted small">Showing ${(ui.page - 1) * PAGE + 1}–${Math.min(ui.page * PAGE, filtered.length)} of ${filtered.length}</span>
        ${pages > 1 ? `<div class="pg"><button type="button" class="pg-btn" data-page="${ui.page - 1}" ${ui.page === 1 ? 'disabled' : ''} aria-label="Previous page">${icon('up').replace('class="ico"', 'class="ico" style="transform:rotate(-90deg)"')}</button>${pageNums()}<button type="button" class="pg-btn" data-page="${ui.page + 1}" ${ui.page === pages ? 'disabled' : ''} aria-label="Next page">${icon('up').replace('class="ico"', 'class="ico" style="transform:rotate(90deg)"')}</button></div>` : ''}</div>`
      : `<div class="empty">${ui.q || ui.by ? 'No domains match.' : ui.tab === 'cancelled' ? 'No cancelled domains.' : 'No active domains yet. Click Add domains.'}</div>`;
    document.querySelectorAll('.dmn-sel').forEach((c) => { c.onchange = () => { if (c.checked) ui.sel.add(Number(c.value)); else ui.sel.delete(Number(c.value)); renderList(); }; });
    const all = document.getElementById('dmn-all');
    if (all) all.onchange = () => { slice.forEach((r) => (all.checked ? ui.sel.add(r.id) : ui.sel.delete(r.id))); renderList(); };
    document.querySelectorAll('#dmn-list [data-page]').forEach((b) => { b.onclick = () => { ui.page = Number(b.dataset.page); renderList(); }; });
    document.querySelectorAll('[data-dmn-cancel]').forEach((b) => { b.onclick = () => openDomainCancel([Number(b.dataset.dmnCancel)], rows, reload); });
    document.querySelectorAll('[data-dmn-restore]').forEach((b) => { b.onclick = async () => { try { await api('POST', '/api/admin/active-domains/restore', { ids: [Number(b.dataset.dmnRestore)] }); toast('Restored to active'); await reload(); } catch (ex) { toast(ex.message); } }; });
    document.querySelectorAll('[data-dmn-del]').forEach((b) => { b.onclick = () => del([Number(b.dataset.dmnDel)]); });
    document.querySelectorAll('[data-dmn-tagfilter]').forEach((b) => { b.onclick = () => { ui.tag = b.dataset.dmnTagfilter; ui.page = 1; document.getElementById('dmn-tagf').value = ui.tag; renderList(); }; });
    // Tag menu: mark the tags all selected domains already have.
    document.querySelectorAll('[data-dmn-tagtoggle]').forEach((b) => {
      const id = Number(b.dataset.dmnTagtoggle);
      const chosen = rows.filter((r) => ui.sel.has(r.id));
      b.classList.toggle('on', Boolean(chosen.length) && chosen.every((r) => (r.tag_ids || []).includes(id)));
    });
    document.querySelectorAll('[data-dmn-domain]').forEach((b) => { b.onclick = () => { ui.q = b.dataset.dmnDomain; ui.page = 1; document.getElementById('dmn-q').value = ui.q; renderList(); }; });
    document.querySelectorAll('[data-dmn-push]').forEach((b) => { b.onclick = () => openDomainPush([Number(b.dataset.dmnPush)], team, reload); });
    document.querySelectorAll('[data-dmn-edit]').forEach((b) => { b.onclick = () => openDomainEdit(rows.find((r) => r.id === Number(b.dataset.dmnEdit)), reload); });
    const n = ui.sel.size;
    document.getElementById('dmn-bulk').hidden = !n;
    document.getElementById('dmn-count').innerHTML = `<strong>${n}</strong> selected${n < filtered.length ? ` · <button type="button" class="link-btn" id="dmn-sel-all">Select all ${filtered.length}</button>` : ''}`;
    const sa = document.getElementById('dmn-sel-all');
    if (sa) sa.onclick = () => { filtered.forEach((r) => ui.sel.add(r.id)); renderList(); };
    document.querySelector('#dmn-dl span').textContent = `Download ${filtered.length}`;
    document.getElementById('dmn-dl').onclick = () => download(ui.sel.size ? rows.filter((r) => ui.sel.has(r.id)) : filtered);
  }
  const del = async (list) => {
    if (!confirm(`Delete ${list.length} domain${list.length === 1 ? '' : 's'} from this list? No email is sent. To have ${list.length === 1 ? 'it' : 'them'} cancelled, use Cancel instead.`)) return;
    try { const r = await api('POST', '/api/admin/active-domains/delete', { ids: list }); toast(`${r.deleted} deleted`); ui.sel.clear(); await reload(); } catch (ex) { toast(ex.message); }
  };
  renderList();
  document.querySelectorAll('[data-dmntab]').forEach((b) => { b.onclick = () => { ui.tab = b.dataset.dmntab; ui.page = 1; ui.sel.clear(); adminActiveDomains(data); }; });
  let qt;
  document.getElementById('dmn-q').oninput = (e) => { clearTimeout(qt); qt = setTimeout(() => { ui.q = e.target.value; ui.page = 1; renderList(); }, 150); };
  document.getElementById('dmn-bulk-on').onchange = (e) => {
    ui.bulk = e.target.checked;
    ui.q = ''; ui.page = 1;
    adminActiveDomains(data);
    const box = document.getElementById('dmn-q');
    if (box) box.focus();
  };
  const by = document.getElementById('dmn-by');
  if (by) by.onchange = () => { ui.by = by.value; ui.page = 1; renderList(); };
  document.getElementById('dmn-clear').onclick = () => { ui.sel.clear(); renderList(); };
  const bc = document.getElementById('dmn-cancel');
  if (bc) bc.onclick = () => openDomainCancel([...ui.sel], rows, async () => { ui.sel.clear(); await reload(); });
  const br = document.getElementById('dmn-restore');
  if (br) br.onclick = async () => { try { await api('POST', '/api/admin/active-domains/restore', { ids: [...ui.sel] }); toast('Restored to active'); ui.sel.clear(); await reload(); } catch (ex) { toast(ex.message); } };
  document.getElementById('dmn-del').onclick = () => del([...ui.sel]);
  const bp = document.getElementById('dmn-push');
  if (bp) bp.onclick = () => openDomainPush([...ui.sel], team, async () => { ui.sel.clear(); await reload(); });
  document.getElementById('dmn-add').onclick = () => openDomainAdd(reload, owner ? team : null, tags);
  document.getElementById('dmn-tagf').onchange = (e) => { ui.tag = e.target.value; ui.page = 1; renderList(); };
  document.getElementById('dmn-health').onchange = (e) => { ui.health = e.target.value; ui.page = 1; renderList(); };
  document.getElementById('dmn-tags').onclick = () => openTagManager(tags, reload);
  const applyTag = async (body) => {
    try {
      const r = await api('POST', '/api/admin/active-domains/tag', { ids: [...ui.sel], ...body });
      toast(body.remove ? `Tag removed from ${r.changed}` : `Tagged ${r.changed}`);
      await reload();
    } catch (ex) { toast(ex.message); }
  };
  document.querySelectorAll('[data-dmn-tagtoggle]').forEach((b) => {
    b.onclick = () => {
      const id = Number(b.dataset.dmnTagtoggle);
      const chosen = rows.filter((r) => ui.sel.has(r.id));
      const allHave = chosen.length && chosen.every((r) => (r.tag_ids || []).includes(id));
      applyTag({ tag_id: id, remove: allHave });
    };
  });
  document.getElementById('dmn-tagnew').onsubmit = (e) => {
    e.preventDefault();
    const name = e.target.name.value.trim();
    if (name) applyTag({ name });
  };
}

function modalShell(title, body) {
  const dlg = document.createElement('dialog');
  dlg.className = 'modal';
  dlg.innerHTML = `<form><div class="modal-head"><h2>${title}</h2><button type="button" class="btn btn-sm btn-ghost" data-close aria-label="Close">${icon('close')}</button></div>${body}<div class="error"></div></form>`;
  document.body.appendChild(dlg);
  dlg.querySelector('[data-close]').onclick = () => dlg.close();
  dlg.addEventListener('close', () => dlg.remove());
  dlg.showModal();
  return dlg;
}

function openDomainCancel(ids, rows, done) {
  const list = rows.filter((r) => ids.includes(r.id) && r.status === 'active');
  if (!list.length) return toast('Those domains are already cancelled');
  const users = list.reduce((n, r) => n + (r.users_count || 0), 0);
  const dlg = modalShell(`Cancel ${list.length} domain${list.length === 1 ? '' : 's'}`, `
    <div class="note" style="margin-bottom:14px"><span class="note-icon">${icon('mail')}</span><div>${isOwner() ? 'You\'ll' : 'The owner will'} get an email listing ${list.length === 1 ? 'this domain' : 'these domains'} with the creation date and users, to cancel ${list.length === 1 ? 'it' : 'them'}.</div></div>
    <div class="dmn-cancel-list">${list.slice(0, 50).map((r) => `<div><strong>${esc(r.domain)}</strong><span class="muted small">${r.created_on ? `created ${fmtDate(String(r.created_on).slice(0, 10))}` : 'no creation date'} · ${r.users_count} user${r.users_count === 1 ? '' : 's'}</span></div>`).join('')}${list.length > 50 ? `<div class="muted small">+${list.length - 50} more</div>` : ''}</div>
    <p class="muted small" style="margin:8px 0 12px">${list.length} domain${list.length === 1 ? '' : 's'} · ${users} user${users === 1 ? '' : 's'} in total</p>
    <div class="field"><label>Note <span class="muted small">(optional, added to the email)</span></label><textarea name="note" style="min-height:64px" placeholder="e.g. Client churned; cancel before the next renewal"></textarea></div>
    <div class="row"><button class="btn btn-danger-solid" type="submit">${icon('close')}Mark cancelled &amp; email</button><button class="btn" type="button" data-close2>Keep them</button></div>`);
  dlg.querySelector('[data-close2]').onclick = () => dlg.close();
  onSubmit(dlg.querySelector('form'), async (d) => {
    const r = await api('POST', '/api/admin/active-domains/cancel', { ids: list.map((x) => x.id), note: d.note });
    toast(`${r.cancelled} marked cancelled${r.emailed ? ` · email sent to ${r.to.join(', ')}` : ' · email not sent (check mail settings)'}`);
    dlg.close();
    await done();
  });
}

function openDomainPush(ids, team, done) {
  const dlg = modalShell(`Push ${ids.length} domain${ids.length === 1 ? '' : 's'} to a team member`, `
    <p class="muted small" style="margin:-6px 0 14px">They'll see ${ids.length === 1 ? 'it' : 'them'} in their Active domains (marked as sold by them) and can cancel ${ids.length === 1 ? 'it' : 'them'} there.</p>
    <div class="field"><label>Team member</label><select name="user_id" required><option value="">Choose…</option>${team.map((t) => `<option value="${t.id}">${esc(t.name || t.email)}${t.name ? ` · ${esc(t.email)}` : ''}</option>`).join('')}<option value="0">Nobody (unassign)</option></select></div>
    <div class="row"><button class="btn btn-primary" type="submit">${icon('send')}Push</button></div>`);
  onSubmit(dlg.querySelector('form'), async (d) => {
    const r = await api('POST', '/api/admin/active-domains/assign', { ids, user_id: Number(d.user_id) });
    toast(r.to ? `${r.assigned} pushed to ${r.to}` : `${r.assigned} unassigned`);
    dlg.close();
    await done();
  });
}

function openTagManager(tags, done) {
  const COLORS = ['indigo', 'emerald', 'amber', 'rose', 'sky', 'violet', 'orange', 'teal', 'slate', 'pink'];
  const dlg = modalShell('Tags', `
    <p class="muted small" style="margin:-6px 0 12px"><strong>Your tags are private:</strong> only you see them, and others (team members, or you on pushed domains) keep their own. Tags group your domains (e.g. a client, a campaign or a batch). Select domains and use <strong>Tag</strong> to add them, or put a <span class="mono">tags</span> column in the CSV.</p>
    <div class="tag-list">${tags.length ? tags.map((t) => `<div class="tag-row" data-tag="${t.id}">
      <span class="dtag dtag-${esc(t.color)}">${esc(t.name)}</span>
      <input data-f="name" value="${esc(t.name)}" maxlength="40" aria-label="Tag name">
      <div class="tag-colors">${COLORS.map((c) => `<button type="button" class="tag-dot dtag-${c} ${c === t.color ? 'on' : ''}" data-color="${c}" aria-label="${c}"></button>`).join('')}</div>
      <button type="button" class="btn btn-sm" data-save>Save</button><button type="button" class="btn btn-sm btn-ghost menu-danger" data-del>Delete</button></div>`).join('') : '<div class="muted small">No tags yet.</div>'}</div>
    <div class="tag-new" style="margin-top:14px"><input name="newname" maxlength="40" placeholder="New tag name…"><button class="btn btn-primary btn-sm" type="submit">${icon('order')}Create tag</button></div>
    <div class="tag-paste">
      <h3>Tag a list of domains</h3>
      <p class="muted small" style="margin:2px 0 10px">Paste domains (one per line, or separated by commas or spaces) and the tag. Every purchase of each domain gets the tag; a new tag name is created.</p>
      <textarea name="paste" style="min-height:110px" placeholder="irgleadership.com&#10;irgoperations.com"></textarea>
      <div class="tag-new" style="padding:8px 0 0"><input name="pastetag" list="dmn-taglist2" maxlength="40" placeholder="Tag, e.g. Taj"><datalist id="dmn-taglist2">${tags.map((t) => `<option value="${esc(t.name)}">`).join('')}</datalist>
        <button class="btn btn-primary btn-sm" type="button" data-paste-tag>${icon('check')}Tag these</button></div>
      <div class="small" id="tag-paste-result"></div>
    </div>`);
  dlg.querySelectorAll('.tag-row').forEach((row) => {
    let color = null;
    row.querySelectorAll('[data-color]').forEach((b) => { b.onclick = () => { color = b.dataset.color; row.querySelectorAll('[data-color]').forEach((x) => x.classList.toggle('on', x === b)); row.querySelector('.dtag').className = `dtag dtag-${color}`; }; });
    row.querySelector('[data-save]').onclick = async () => {
      try { await api('PATCH', `/api/admin/active-domains/tags/${row.dataset.tag}`, { name: row.querySelector('[data-f=name]').value, ...(color ? { color } : {}) }); toast('Tag saved'); dlg.close(); await done(); } catch (ex) { toast(ex.message); }
    };
    row.querySelector('[data-del]').onclick = async () => {
      if (!confirm('Delete this tag? Domains keep everything else; only the tag is removed from them.')) return;
      try { await api('DELETE', `/api/admin/active-domains/tags/${row.dataset.tag}`); toast('Tag deleted'); dlg.close(); await done(); } catch (ex) { toast(ex.message); }
    };
  });
  dlg.querySelector('[data-paste-tag]').onclick = async () => {
    const f = dlg.querySelector('form');
    const out = dlg.querySelector('#tag-paste-result');
    const name = f.pastetag.value.trim();
    if (!f.paste.value.trim()) { out.textContent = 'Paste the domains first'; return; }
    if (!name) { out.textContent = 'Type the tag name'; return; }
    try {
      const r = await api('POST', '/api/admin/active-domains/tag', { domains: f.paste.value, name });
      toast(`Tagged "${name}" on ${r.matched} purchase${r.matched === 1 ? '' : 's'}`);
      if (r.notFound.length) {
        out.innerHTML = `<span class="access-off">Not on your list (${r.notFound.length}): ${r.notFound.map(esc).join(', ')}</span>`;
        f.paste.value = r.notFound.join('\n');
        return;
      }
      dlg.close();
      await done();
    } catch (ex) { out.innerHTML = `<span class="access-off">${esc(ex.message)}</span>`; }
  };
  onSubmit(dlg.querySelector('form'), async (d) => {
    if (!d.newname.trim()) throw new Error('Name the tag');
    await api('POST', '/api/admin/active-domains/tags', { name: d.newname });
    toast('Tag created');
    dlg.close();
    await done();
  });
}

function openDomainAdd(done, team, tags = []) {
  const dlg = modalShell('Add domains', `
    <p class="muted small" style="margin:-6px 0 12px">Each line is a purchase: the same domain on several lines (more users bought on another date) is kept as separate purchases. One domain per line. Optionally add the users and creation date after a comma: <span class="mono">acme.com, 3, 2026-10-01</span>. Or upload a CSV with columns <span class="mono">domain, users, created, tags, provider, notes</span> (tags separated by ;).</p>
    <div class="field"><label>Domains</label><textarea name="text" style="min-height:140px" placeholder="acmeoutreach.com, 3, 2026-10-01&#10;tryacmeoutreach.com, 5"></textarea></div>
    <div class="field"><label>Or upload a CSV</label><input type="file" name="file" accept=".csv,text/csv"></div>
    <div class="grid-2">
      <div class="field"><label>Users <span class="muted small">(lines without one)</span></label><input type="number" name="users" min="0" value="0"></div>
      <div class="field"><label>Created <span class="muted small">(lines without a date)</span></label><input type="date" name="created" value="${new Date().toISOString().slice(0, 10)}"></div>
    </div>
    <div class="grid-2">
      <div class="field"><label>Provider <span class="muted small">(optional)</span></label><select name="provider"><option value="">—</option><option>Google Workspace</option><option>Microsoft 365</option><option>Azure</option><option>Other</option></select></div>
      <div class="field"><label>Tags <span class="muted small">(optional, comma separated)</span></label><input name="tags" list="dmn-taglist" placeholder="e.g. Client X, Batch 3"><datalist id="dmn-taglist">${tags.map((t) => `<option value="${esc(t.name)}">`).join('')}</datalist></div>
      ${team ? `<div class="field"><label>Sold by <span class="muted small">(push to their portal)</span></label><select name="sold_by"><option value="">Not assigned</option>${team.map((t) => `<option value="${t.id}">${esc(t.name || t.email)}</option>`).join('')}</select></div>` : ''}
    </div>
    <div class="row"><button class="btn btn-primary" type="submit">${icon('check')}Add domains</button></div>`);
  onSubmit(dlg.querySelector('form'), async (d) => {
    const file = dlg.querySelector('[name=file]').files[0];
    const text = file ? await file.text() : d.text;
    const r = await api('POST', '/api/admin/active-domains', { text, users: d.users, created: d.created, provider: d.provider, sold_by: d.sold_by ? Number(d.sold_by) : null, tags: String(d.tags || '').split(',').map((t) => t.trim()).filter(Boolean) });
    toast(`${r.added} added${r.skipped ? ` · ${r.skipped} already on the list (same domain, users and date), skipped` : ''}`);
    dlg.close();
    await done();
  });
}

function openDomainEdit(r, done) {
  if (!r) return;
  const dlg = modalShell(esc(r.domain), `
    <div class="grid-2">
      <div class="field"><label>Users</label><input type="number" name="users_count" min="0" value="${r.users_count}"></div>
      <div class="field"><label>Created</label><input type="date" name="created_on" value="${String(r.created_on || '').slice(0, 10)}"></div>
    </div>
    <div class="field"><label>Provider</label><input name="provider" value="${esc(r.provider)}" placeholder="e.g. Google Workspace"></div>
    <div class="field"><label>Notes</label><input name="notes" value="${esc(r.notes)}"></div>
    <div class="row"><button class="btn btn-primary" type="submit">Save</button></div>`);
  onSubmit(dlg.querySelector('form'), async (d) => {
    await api('PATCH', `/api/admin/active-domains/${r.id}`, { users_count: d.users_count, created_on: d.created_on || undefined, provider: d.provider, notes: d.notes });
    toast('Saved');
    dlg.close();
    await done();
  });
}

// ------------------------------------------------------------------ pre-warmed stock
// Mithmill's own warmed inboxes: Warming up (14 days) -> Available -> Premium
// warm-up (after 30 days unsold), and Sold (tagged to a client). Moves happen
// on the server; domain expiry dates come from the registries.
const PW_STAGES = [
  ['warming', 'Warming up', 'flame', 'pw-amber'],
  ['available', 'Available', 'check', 'pw-green'],
  ['premium', 'Premium warm-up', 'sparkle', 'pw-violet'],
  ['sold', 'Sold', 'team', 'pw-blue'],
];
// ---- Email clients: one offer email to every direct client in the chosen groups (owner only)

const BC_DRAFT = 'bc:draft';
function adminBroadcast(data) {
  const { counts, segments, history, optedOut, mailEnabled: canMail, me } = data;
  let draft = {};
  try { draft = JSON.parse(localStorage.getItem(BC_DRAFT) || '{}') || {}; } catch { /* private mode */ }
  const segOn = new Set(draft.segments || ['live', 'cancelled']);
  const segHint = { live: 'Have at least one active batch', cancelled: 'All their batches are cancelled', never: 'Signed up, never ordered' };
  const segIcon = { live: 'check', cancelled: 'pause', never: 'clock' };
  const fmtWhen = (t) => (t ? new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
  const statusPill = (b) => (b.status === 'sending' ? `<span class="pill pill-run"><span class="spin"></span>Sending · ${b.sent + b.failed} of ${b.total}</span>`
    : b.status === 'stopped' ? '<span class="pill">Stopped</span>'
      : b.failed ? `<span class="pill pill-bad">${b.failed} failed</span>` : '<span class="pill pill-ok">Delivered</span>');
  const historyRows = (list) => list.map((b) => {
    const pct = b.total ? Math.round(((b.sent + b.failed) / b.total) * 100) : 0;
    return `<tr data-bc="${b.id}">
      <td><div class="bc-subj">${esc(b.subject)}</div><div class="muted small">${fmtWhen(b.created_at)}${b.sent_by ? ` · by ${esc(b.sent_by)}` : ''}</div></td>
      <td><div class="bc-segs">${(b.segments || []).map((s) => `<span class="bc-seg-chip bc-seg-${esc(s)}">${esc(segments[s] || s)}</span>`).join('')}</div></td>
      <td><div class="bc-prog"><div class="bc-bar"><span style="width:${pct}%"></span></div><span class="muted small nowrap">${b.sent} sent of ${b.total}</span></div></td>
      <td>${statusPill(b)}</td>
      <td><div class="row inv-actions">
        <button type="button" class="btn btn-sm" data-bc-view="${b.id}">${icon('eye')}Recipients</button>
        ${moreMenu(`
          <button type="button" class="menu-item" data-bc-reuse="${b.id}">${icon('refresh')}Use as a new email</button>
          ${b.failed && b.status !== 'sending' ? `<button type="button" class="menu-item" data-bc-retry="${b.id}">${icon('send')}Retry ${b.failed} failed</button>` : ''}
          ${b.status === 'sending' ? `<div class="menu-sep"></div><button type="button" class="menu-item menu-danger" data-bc-stop="${b.id}">${icon('pause')}Stop sending</button>` : ''}`)}
      </div></td></tr>`;
  }).join('');

  shell(ADMIN_TABS, '#/admin/broadcast', `
    <div class="page-head">
      <div><h1>Email clients</h1><p class="muted">Send an offer to all your clients at once. Each client gets their own email, with an unsubscribe link at the bottom.</p></div>
    </div>
    ${canMail ? '' : '<div class="card card-pad bc-warn">' + icon('alert') + '<span>Email sending is not set up on the server, so nothing can be sent yet.</span></div>'}
    <div class="bc-grid">
      <form id="bc-form" class="card card-pad bc-compose" autocomplete="off">
        <div class="bc-step"><span class="bc-num">1</span><h2>Who gets it</h2></div>
        <div class="bc-segments">
          ${Object.entries(segments).map(([k, label]) => `<label class="bc-segment ${segOn.has(k) ? 'on' : ''}">
            <input type="checkbox" name="seg" value="${k}" ${segOn.has(k) ? 'checked' : ''}>
            <span class="bc-seg-ico bc-seg-${k}">${icon(segIcon[k])}</span>
            <span class="bc-seg-body"><span class="bc-seg-name">${esc(label)}</span><span class="bc-seg-hint">${segHint[k] || ''}</span></span>
            <span class="bc-seg-count">${counts[k].reachable}</span>
          </label>`).join('')}
        </div>
        <div class="muted small bc-aud-note">Only your own clients (not resellers' clients).${optedOut ? ` ${optedOut} unsubscribed client${optedOut === 1 ? ' is' : 's are'} left out.` : ''} <button type="button" class="bc-link" id="bc-who">See the list</button></div>

        <div class="bc-step"><span class="bc-num">2</span><h2>Write the email</h2></div>
        <div class="field"><label for="bc-subject">Subject line</label>
          <input id="bc-subject" maxlength="200" placeholder="e.g. 20% off Microsoft 365 mailboxes this week" value="${esc(draft.subject || '')}"></div>
        <div class="field"><label for="bc-body">Message</label>
          <textarea id="bc-body" class="bc-body" placeholder="Hi {first_name},&#10;&#10;Write your offer here…">${esc(draft.body || '')}</textarea>
          <div class="bc-vars"><span class="muted small">Personalise:</span>
            ${[['{first_name}', 'First name'], ['{name}', 'Full name'], ['{company}', 'Company']].map(([v, l]) => `<button type="button" class="bc-var" data-var="${v}">${l}</button>`).join('')}
            <span class="muted small bc-tip">Start a line with "• " for a bullet list. Links become clickable.</span></div></div>
        <details class="bc-cta" ${draft.cta_label ? 'open' : ''}><summary>${icon('link')}Add a button (optional)</summary>
          <div class="grid-2">
            <div class="field"><label for="bc-cta-label">Button text</label><input id="bc-cta-label" maxlength="60" placeholder="e.g. Claim the offer" value="${esc(draft.cta_label || '')}"></div>
            <div class="field"><label for="bc-cta-url">Button link</label><input id="bc-cta-url" type="url" placeholder="https://…" value="${esc(draft.cta_url || '')}"></div>
          </div></details>

        <div class="bc-step"><span class="bc-num">3</span><h2>Send</h2></div>
        <div class="bc-send">
          <button type="button" class="btn" id="bc-test">${icon('send')}Send a test to me</button>
          <button type="submit" class="btn btn-primary bc-go" id="bc-send" ${canMail ? '' : 'disabled'}>${icon('megaphone')}<span id="bc-send-label">Send</span></button>
        </div>
        <div class="error" id="bc-err"></div>
      </form>

      <div class="card bc-preview-card">
        <div class="card-head"><h2>Preview</h2><span class="muted small" id="bc-prev-as">As ${esc(me)} will see it</span></div>
        <div class="bc-inbox"><div class="bc-inbox-from"><span class="bc-inbox-av">M</span><div><strong>MithMill</strong><div class="muted small" id="bc-prev-subj">Subject</div></div></div></div>
        <iframe id="bc-frame" class="bc-frame" title="Email preview" sandbox=""></iframe>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><h2>Sent emails</h2><span class="muted small">${history.length ? `${history.length} email${history.length === 1 ? '' : 's'}` : ''}</span></div>
      ${history.length ? `<div class="table-wrap"><table class="bc-table">
        <thead><tr><th>Email</th><th>Sent to</th><th>Progress</th><th>Status</th><th></th></tr></thead>
        <tbody id="bc-hist">${historyRows(history)}</tbody></table></div>`
        : `<div class="empty">No offer emails sent yet. Your first one will show up here with its delivery progress.</div>`}
    </div>`);

  const $f = (id) => document.getElementById(id);
  const val = () => ({
    subject: $f('bc-subject').value.trim(),
    body: $f('bc-body').value,
    cta_label: $f('bc-cta-label').value.trim(),
    cta_url: $f('bc-cta-url').value.trim(),
    segments: [...document.querySelectorAll('input[name="seg"]:checked')].map((x) => x.value),
  });
  const total = () => val().segments.reduce((n, k) => n + counts[k].reachable, 0);
  const err = (m) => { $f('bc-err').textContent = m || ''; };
  const save = () => { try { localStorage.setItem(BC_DRAFT, JSON.stringify(val())); } catch { /* private mode */ } };
  const refreshSend = () => {
    const n = total();
    $f('bc-send-label').textContent = n ? `Send to ${n} client${n === 1 ? '' : 's'}` : 'Choose who gets it';
    $f('bc-send').disabled = !canMail || !n;
  };

  let pv = null;
  let pvSeq = 0;
  const preview = () => {
    clearTimeout(pv);
    pv = setTimeout(async () => {
      const v = val();
      const seq = ++pvSeq;
      if (!v.subject && !v.body.trim()) {
        $f('bc-prev-subj').textContent = 'Subject';
        $f('bc-frame').srcdoc = '<body style="font-family:Inter,Arial,sans-serif;color:#94a3b8;display:grid;place-items:center;height:90vh;margin:0;font-size:14px">Your email preview appears here as you type.</body>';
        return;
      }
      try {
        const r = await api('POST', '/api/admin/broadcasts/preview', { ...v, subject: v.subject || '(no subject)', body: v.body.trim() || '…', cta_label: v.cta_label && v.cta_url ? v.cta_label : '', cta_url: v.cta_label && v.cta_url ? v.cta_url : '' });
        if (seq !== pvSeq) return;
        $f('bc-prev-subj').textContent = r.subject;
        $f('bc-frame').srcdoc = r.html;
      } catch { /* keep the last preview while typing */ }
    }, 350);
  };

  document.querySelectorAll('input[name="seg"]').forEach((cb) => {
    cb.onchange = () => { cb.closest('.bc-segment').classList.toggle('on', cb.checked); refreshSend(); save(); };
  });
  ['bc-subject', 'bc-body', 'bc-cta-label', 'bc-cta-url'].forEach((id) => $f(id).addEventListener('input', () => { save(); preview(); err(''); }));
  document.querySelectorAll('[data-var]').forEach((b) => {
    b.onclick = () => {
      const ta = $f('bc-body');
      const at = ta.selectionStart ?? ta.value.length;
      ta.value = ta.value.slice(0, at) + b.dataset.var + ta.value.slice(ta.selectionEnd ?? at);
      ta.focus();
      ta.selectionStart = ta.selectionEnd = at + b.dataset.var.length;
      save(); preview();
    };
  });

  const check = () => {
    const v = val();
    if (!v.subject) return 'Add a subject line';
    if (!v.body.trim()) return 'Write the message';
    if (Boolean(v.cta_label) !== Boolean(v.cta_url)) return 'Give the button both a text and a link, or leave both empty';
    return '';
  };

  $f('bc-test').onclick = async () => {
    const m = check();
    if (m) return err(m);
    const b = $f('bc-test');
    b.disabled = true;
    try { const r = await api('POST', '/api/admin/broadcasts/test', val()); toast(`Test email sent to ${r.sent}`); } catch (ex) { err(ex.message); }
    b.disabled = false;
  };

  $f('bc-form').onsubmit = async (e) => {
    e.preventDefault();
    const m = check();
    if (m) return err(m);
    const v = val();
    const n = total();
    const groups = v.segments.map((k) => segments[k].toLowerCase()).join(' and ');
    const dlg = modalShell('Send this email?', `
      <div class="bc-confirm">
        <div class="bc-confirm-n">${n}</div>
        <div><strong>${n} client${n === 1 ? '' : 's'}</strong> (${esc(groups)}) will get<div class="bc-confirm-subj">“${esc(v.subject)}”</div></div>
      </div>
      <p class="muted small">Emails go out one by one over about ${Math.max(1, Math.ceil((n * 1.5) / 60))} minute${Math.ceil((n * 1.5) / 60) > 1 ? 's' : ''}. You can stop it from the list below. This can't be unsent.</p>
      <div class="row"><button type="submit" class="btn btn-primary">${icon('megaphone')}Send now</button><button type="button" class="btn" data-close2>Cancel</button></div>`);
    dlg.querySelector('[data-close2]').onclick = () => dlg.close();
    dlg.querySelector('form').onsubmit = async (ev) => {
      ev.preventDefault();
      const btn = dlg.querySelector('button[type=submit]');
      btn.disabled = true;
      try {
        const r = await api('POST', '/api/admin/broadcasts', v);
        dlg.close();
        try { localStorage.removeItem(BC_DRAFT); } catch { /* private mode */ }
        toast(`Sending to ${r.total} client${r.total === 1 ? '' : 's'}…`);
        reloadAdmin();
      } catch (ex) { dlg.querySelector('.error').textContent = ex.message; btn.disabled = false; }
    };
  };

  $f('bc-who').onclick = async () => {
    const segs = val().segments;
    if (!segs.length) return err('Choose who gets it first');
    const { people } = await api('GET', `/api/admin/broadcasts/audience?segments=${segs.join(',')}`);
    const dlg = modalShell(`Clients in these groups (${people.length})`, `<div class="bc-people">${people.map((p) => `<div class="bc-person ${p.opted_out ? 'off' : ''}">
        ${clientCell({ company: p.company, name: p.name, email: p.email })}
        <span class="bc-seg-chip bc-seg-${esc(p.segment)}">${esc(segments[p.segment])}</span>
        ${p.opted_out ? '<span class="pill">Unsubscribed</span>' : ''}</div>`).join('') || '<div class="empty">Nobody here.</div>'}</div>`);
    dlg.classList.add('modal-wide');
  };

  let hist = history;
  const histCard = document.getElementById('bc-hist');
  if (histCard) histCard.addEventListener('click', async (ev) => {
    const t = ev.target.closest('[data-bc-view],[data-bc-reuse],[data-bc-stop],[data-bc-retry]');
    if (!t) return;
    const menu = t.closest('details.menu');
    if (menu) menu.open = false;
    try {
      if (t.dataset.bcView) {
        const h = hist.find((x) => String(x.id) === t.dataset.bcView);
        const { recipients } = await api('GET', `/api/admin/broadcasts/${t.dataset.bcView}`);
        const st = { sent: '<span class="pill pill-ok">Sent</span>', failed: '<span class="pill pill-bad">Failed</span>', pending: '<span class="pill pill-run">Queued</span>', skipped: '<span class="pill">Skipped (unsubscribed)</span>' };
        const dlg = modalShell(esc(h ? h.subject : 'Recipients'), `<div class="bc-people">${recipients.map((r) => `<div class="bc-person">
            ${clientCell({ company: r.company, name: r.name, email: r.email })}
            <span class="bc-seg-chip bc-seg-${esc(r.segment)}">${esc(segments[r.segment] || r.segment)}</span>${st[r.status] || ''}</div>`).join('')}</div>`);
        dlg.classList.add('modal-wide');
      } else if (t.dataset.bcReuse) {
        const h = hist.find((x) => String(x.id) === t.dataset.bcReuse);
        $f('bc-subject').value = h.subject;
        $f('bc-body').value = h.body;
        $f('bc-cta-label').value = h.cta_label || '';
        $f('bc-cta-url').value = h.cta_url || '';
        if (h.cta_label) document.querySelector('.bc-cta').open = true;
        save(); preview();
        window.scrollTo({ top: 0, behavior: 'smooth' });
        toast('Copied into the editor. Change it and send again.');
      } else if (t.dataset.bcStop) {
        if (!confirm('Stop sending? Clients who already got it keep it; the rest won\'t get it.')) return;
        await api('POST', `/api/admin/broadcasts/${t.dataset.bcStop}/stop`);
        reloadAdmin();
      } else if (t.dataset.bcRetry) {
        const r = await api('POST', `/api/admin/broadcasts/${t.dataset.bcRetry}/retry`);
        toast(`Retrying ${r.retried}…`);
        reloadAdmin();
      }
    } catch (ex) { toast(ex.message); }
  });

  refreshSend();
  preview();

  // While an email is going out, keep its progress fresh.
  if (history.some((h) => h.status === 'sending')) {
    const tick = setInterval(async () => {
      if (location.hash !== '#/admin/broadcast' || !document.getElementById('bc-hist')) return clearInterval(tick);
      try {
        const d = await api('GET', '/api/admin/broadcasts');
        hist = d.history;
        document.getElementById('bc-hist').innerHTML = historyRows(d.history);
        if (!d.history.some((h) => h.status === 'sending')) { clearInterval(tick); reloadAdmin(); }
      } catch { /* try again next tick */ }
    }, 4000);
  }
}

function adminPrewarmed(data) {
  const { rows, types, warmupDays, premiumAfterDays, today } = data;
  const ui = state.pwUi || (state.pwUi = { tab: 'available', q: '', type: '', exp: '', page: 1, sel: new Set() });
  if (!['all', ...PW_STAGES.map(([k]) => k)].includes(ui.tab)) ui.tab = 'available';
  const PAGE = 50;
  const DAY = 86400000;
  const now = Date.now();
  const daysIn = (r) => Math.max(0, Math.floor((now - Date.parse(r.status_since)) / DAY));
  const addDays = (iso, n) => new Date(Date.parse(iso) + n * DAY).toISOString().slice(0, 10);
  const expDays = (r) => (r.expires_on ? Math.round((Date.parse(`${String(r.expires_on).slice(0, 10)}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY) : null);
  const counts = Object.fromEntries(PW_STAGES.map(([k]) => [k, rows.filter((r) => r.status === k).length]));
  const soonRows = rows.filter((r) => r.status !== 'sold' && expDays(r) !== null && expDays(r) <= 30);
  const soonDomains = [...new Set(soonRows.map((r) => r.domain))];
  const hint = { warming: `Move to Available after ${warmupDays} days`, available: `Ready to sell · premium after ${premiumAfterDays} days`, premium: `Unsold for ${premiumAfterDays}+ days`, sold: 'Tagged to clients' };
  const stageName = Object.fromEntries(PW_STAGES.map(([k, l]) => [k, l]));
  const ids = new Set(rows.map((r) => r.id));
  [...ui.sel].forEach((id) => { if (!ids.has(id)) ui.sel.delete(id); });

  const stageCell = (r) => {
    const d = daysIn(r);
    const tag = ui.tab === 'all' ? `<span class="pw-stage-tag pw-t-${r.status}">${stageName[r.status]}</span>` : '';
    if (r.status === 'warming') {
      const pct = Math.min(100, Math.round((d / warmupDays) * 100));
      return `${tag}<div class="pw-prog"><div class="pw-prog-top"><strong>Day ${Math.min(d + 1, warmupDays)}</strong><span>of ${warmupDays}</span></div><div class="pw-bar pw-amber"><span style="width:${pct}%"></span></div><div class="pw-sub">Available ${fmtDate(addDays(r.status_since, warmupDays))}</div></div>`;
    }
    if (r.status === 'available') {
      const left = Math.max(0, premiumAfterDays - d);
      const pct = Math.min(100, Math.round((d / premiumAfterDays) * 100));
      return `${tag}<div class="pw-prog"><div class="pw-prog-top"><strong>${d} day${d === 1 ? '' : 's'}</strong><span>available</span></div><div class="pw-bar pw-green"><span style="width:${pct}%"></span></div><div class="pw-sub">${left ? `Premium in ${left} day${left === 1 ? '' : 's'}` : 'Moving to premium'}</div></div>`;
    }
    if (r.status === 'premium') return `${tag}<div class="pw-prog"><div class="pw-prog-top"><strong>Premium</strong><span>${d} day${d === 1 ? '' : 's'}</span></div><div class="pw-sub">Since ${fmtDate(String(r.status_since).slice(0, 10))}</div></div>`;
    const buyer = r.sold_company || r.sold_name || r.sold_email || r.sold_to_name || 'Deleted client';
    return `${tag}<div class="pw-sold">${personAvatar(buyer, r.sold_email || '', 'av-sm')}<div><strong>${esc(buyer)}</strong><div class="pw-sub">${r.sold_at ? fmtDate(String(r.sold_at).slice(0, 10)) : ''}${r.sold_from ? ` · from ${stageName[r.sold_from] || r.sold_from}` : ''}${!r.sold_to && r.sold_to_name ? ' · not in the portal' : ''}</div></div></div>`;
  };
  const expiryCell = (r) => {
    const n = expDays(r);
    if (n === null) return r.expiry_error ? `<span class="exp exp-na" title="${esc(r.expiry_error)}">${icon('info')}Couldn't check</span>` : '<span class="exp exp-na"><span class="spin"></span>Checking…</span>';
    const cls = n <= 30 ? 'exp-bad' : n <= 60 ? 'exp-warn' : 'exp-ok';
    return `<span class="exp ${cls}" title="${esc(r.registrar ? `Registrar: ${r.registrar}` : '')}">${icon(n <= 60 ? 'alert' : 'calendar')}${fmtDate(String(r.expires_on).slice(0, 10))}</span><div class="pw-sub">${n < 0 ? `Expired ${-n} day${n === -1 ? '' : 's'} ago` : n === 0 ? 'Expires today' : `in ${n} day${n === 1 ? '' : 's'}`}</div>`;
  };
  const matches = () => {
    const words = ui.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return rows.filter((r) => {
      if (ui.tab !== 'all' && r.status !== ui.tab) return false;
      if (ui.type && r.inbox_type !== ui.type) return false;
      if (ui.health && pmKey(r) !== ui.health) return false;
      if (ui.conn) {
        const cs = r.connections || [];
        const on = cs.some((c) => c.status === 'connected');
        const busy = cs.some((c) => ['queued', 'running', 'authorize', 'desk'].includes(c.status));
        if (ui.conn === 'none' && (on || busy)) return false; // not connected (or on the way) in any sequencer
        if (ui.conn === 'connected' && !on) return false;
        if (ui.conn === 'progress' && !busy) return false;
        if (ui.conn === 'failed' && (on || busy || !cs.some((c) => c.status === 'failed'))) return false;
      }
      const n = expDays(r);
      if (ui.exp === 'soon' && !(n !== null && n <= 30)) return false;
      if (ui.exp === '60' && !(n !== null && n <= 60)) return false;
      if (ui.exp === 'expired' && !(n !== null && n < 0)) return false;
      if (ui.exp === 'unknown' && n !== null) return false;
      if (words.length) { const t = `${r.email} ${r.domain} ${r.sold_company || ''} ${r.sold_name || ''} ${r.sold_email || ''} ${r.sold_to_name || ''}`.toLowerCase(); if (!words.every((w) => t.includes(w))) return false; }
      return true;
    }).sort((a, b) => (ui.exp ? (expDays(a) ?? 1e9) - (expDays(b) ?? 1e9) : 0));
  };
  const tabTypes = types.filter((t) => rows.some((r) => r.inbox_type === t.inbox_type));
  const failedConns = rows.reduce((n, r) => n + (r.connections || []).filter((c) => c.status === 'failed').length, 0);

  shell(ADMIN_TABS, '#/admin/prewarmed', `
    <div class="page-head"><div><h1>Pre-warmed inboxes</h1><p class="muted">Your warmed inbox stock. Inboxes move from Warming up to Available after ${warmupDays} days, and to Premium warm-up if unsold for ${premiumAfterDays} days. Domain expiry is checked automatically.</p></div>
      <div class="row">${failedConns ? `<button class="btn" id="pw-retry-failed" title="Connect the failed ones again">${icon('refresh')}Retry failed · ${failedConns}</button>` : ''}<button class="btn" id="pw-laptops" title="Our laptops that run the Google sign-ins">${icon('dashboard')}Laptops</button><button class="btn" id="pw-desk" title="Google connections a person finishes">${icon('team')}Connect desk${data.handoff && data.handoff.desk ? ` · ${data.handoff.desk}` : ''}</button><button class="btn" id="pw-seqs">${icon('send')}Sequencers</button><button class="btn" id="pw-exp">${icon('refresh')}Check expiry</button><a class="btn" href="/api/prewarmed-template.csv">${icon('download')}Sample CSV</a><button class="btn btn-primary" id="pw-up">${icon('upload')}Upload inboxes</button></div></div>
    <div class="stack">
      <div class="pw-stages">${PW_STAGES.map(([k, label, ico, tone]) => `<button type="button" class="pw-stage ${tone} ${k === ui.tab ? 'on' : ''}" data-tab="${k}">
        <span class="pw-stage-ico">${icon(ico)}</span><span class="pw-stage-body"><span class="pw-stage-label">${label}</span><span class="pw-stage-n">${counts[k]}</span><span class="pw-stage-hint">${hint[k]}</span></span></button>`).join('')}</div>
      ${data.handoff && (data.handoff.queued || data.handoff.desk || data.handoff.running) ? `<div class="note"><span class="note-icon">${icon('clock')}</span><div style="flex:1"><strong>Google connections run on our laptops and the connect desk.</strong> ${data.handoff.queued} waiting for a laptop · ${data.handoff.running} connecting now · ${data.handoff.desk} at the desk · today: ${data.handoff.today_laptops} by laptops, ${data.handoff.today_desk} at the desk, ${data.handoff.today_failed} failed. Microsoft inboxes connect on the server as before.</div></div>` : ''}
      ${soonDomains.length ? `<div class="note"><span class="note-icon">${icon('alert')}</span><div style="flex:1"><strong>${soonDomains.length} domain${soonDomains.length === 1 ? '' : 's'} (${soonRows.length} unsold inbox${soonRows.length === 1 ? '' : 'es'}) expire within 30 days.</strong> Renew them at the registrar, or sell those inboxes first.</div><button class="btn btn-sm" id="pw-show-soon">Show them</button></div>` : ''}
      <div class="card">
        <div class="filter-bar pw-filters">
          <div class="seg">${[['all', `All · ${rows.length}`], ...PW_STAGES.map(([k, l]) => [k, `${l} · ${counts[k]}`])].map(([k, l]) => `<button type="button" class="seg-btn ${ui.tab === k ? 'on' : ''}" data-tab="${k}">${l}</button>`).join('')}</div>
          <input type="search" class="fb-q" id="pw-q" placeholder="Search email, domain, client…" value="${esc(ui.q)}">
          <select id="pw-type"><option value="">Type: any</option>${tabTypes.map((t) => `<option value="${esc(t.inbox_type)}" ${ui.type === t.inbox_type ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</select>
          <select id="pw-health"><option value="">Domain health: any</option>${HEALTH_FILTER.map(([v, l]) => `<option value="${v}" ${ui.health === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <select id="pw-expf"><option value="">Domain expiry: any</option>${[['soon', 'Within 30 days'], ['60', 'Within 60 days'], ['expired', 'Already expired'], ['unknown', 'Not known yet']].map(([v, l]) => `<option value="${v}" ${ui.exp === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <select id="pw-conn"><option value="">Sequencer: any</option>${[['none', 'Not connected anywhere'], ['connected', 'Connected'], ['progress', 'Connecting / queued'], ['failed', 'Failed (not connected)']].map(([v, l]) => `<option value="${v}" ${ui.conn === v ? 'selected' : ''}>${l} · ${rows.filter((x) => { const cs = x.connections || []; const on = cs.some((c) => c.status === 'connected'); const busy = cs.some((c) => ['queued', 'running', 'authorize', 'desk'].includes(c.status)); return v === 'none' ? !on && !busy : v === 'connected' ? on : v === 'progress' ? busy : !on && !busy && cs.some((c) => c.status === 'failed'); }).length}</option>`).join('')}</select>
          <button type="button" class="btn btn-sm" id="pw-dl-all">${icon('download')}<span>Download</span></button>
        </div>
        <div class="pw-bulk" id="pw-bulk" hidden><span id="pw-count"></span>
          <button class="btn btn-sm" id="pw-dl-sel">${icon('download')}Download CSV</button>
          <button class="btn btn-sm btn-primary" id="pw-sell">${icon('team')}Sell to client</button>
          <button class="btn btn-sm" id="pw-connect">${icon('send')}Connect to sequencer</button>
          <button class="btn btn-sm" id="pw-conn-stop" hidden>${icon('close')}Cancel queued</button>
          <button class="btn btn-sm" id="pw-unsell" hidden>${icon('refresh')}Mark unsold</button>
          <select id="pw-move" class="pw-move"><option value="">Move to…</option>${PW_STAGES.filter(([k]) => k !== 'sold').map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select>
          <button class="btn btn-sm btn-ghost menu-danger" id="pw-del">${icon('close')}Delete</button>
          <button class="btn btn-sm btn-ghost" id="pw-clear">Clear</button></div>
        <div id="pw-list"></div>
      </div>
    </div>`);

  const download = async (list) => {
    if (!list.length) return toast('Nothing to download');
    try {
      const res = await fetch('/api/admin/prewarmed/export', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: list }) });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Download failed');
      const url = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement('a'), { href: url, download: `prewarmed-inboxes-${today}.csv` });
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
      toast(`${list.length} inbox${list.length === 1 ? '' : 'es'} downloaded`);
    } catch (ex) { toast(ex.message); }
  };
  const syncBulk = (filtered) => {
    const n = ui.sel.size;
    document.getElementById('pw-bulk').hidden = !n;
    document.getElementById('pw-count').innerHTML = `<strong>${n}</strong> selected${n < filtered.length ? ` · <button type="button" class="link-btn" id="pw-sel-all">Select all ${filtered.length} matching</button>` : ''}`;
    const all = document.getElementById('pw-sel-all');
    if (all) all.onclick = () => { filtered.forEach((r) => ui.sel.add(r.id)); renderList(); };
    document.querySelector('#pw-dl-all span').textContent = `Download ${filtered.length}`;
    document.getElementById('pw-unsell').hidden = ![...ui.sel].some((id) => (rows.find((r) => r.id === id) || {}).status === 'sold');
    document.getElementById('pw-conn-stop').hidden = ![...ui.sel].some((id) => ((rows.find((r) => r.id === id) || {}).connections || []).some((c) => c.status === 'queued'));
  };
  function renderList() {
    const filtered = matches();
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE));
    ui.page = Math.min(Math.max(1, ui.page), pages);
    const slice = filtered.slice((ui.page - 1) * PAGE, ui.page * PAGE);
    const allOn = slice.length && slice.every((r) => ui.sel.has(r.id));
    const pageNums = () => {
      const out = [];
      for (let i = 1; i <= pages; i++) if (i === 1 || i === pages || Math.abs(i - ui.page) <= 1) out.push(i); else if (out[out.length - 1] !== '…') out.push('…');
      return out.map((i) => (i === '…' ? '<span class="pg-gap">…</span>' : `<button type="button" class="pg-btn ${i === ui.page ? 'on' : ''}" data-page="${i}">${i}</button>`)).join('');
    };
    document.getElementById('pw-list').innerHTML = filtered.length ? `
      <div class="table-wrap mb-wrap"><table class="mb-table pw-table">
        <thead><tr><th class="mb-chk"><input type="checkbox" id="pw-all" aria-label="Select this page" ${allOn ? 'checked' : ''}></th><th>Inbox</th><th>Password</th>${slice.some((r) => r.has_2fa) ? '<th>2FA code</th>' : ''}<th>Type</th><th>${ui.tab === 'sold' ? 'Sold to' : 'Stage'}</th><th>Domain health</th><th>Domain expiry</th>${slice.some((x) => (x.connections || []).length) ? '<th>Sequencers</th>' : ''}</tr></thead>
        <tbody>${slice.map((r) => `<tr data-id="${r.id}">
          <td class="mb-chk"><input type="checkbox" class="mb-sel" value="${r.id}" ${ui.sel.has(r.id) ? 'checked' : ''} aria-label="Select ${esc(r.email)}"></td>
          <td class="mb-main"><div class="mb-email">${mailboxAvatar(r.email, r.inbox_type, r.inbox_label)}<span class="mb-addr" title="${esc(r.email)}"><span class="mb-local">${esc(r.email.split('@')[0])}</span><span class="mb-dom">@${esc(r.domain)}</span></span>
            <button class="icon-btn icon-btn-sm mb-copy" data-copy-text="${esc(r.email)}" title="Copy email" aria-label="Copy ${esc(r.email)}">${icon('copy')}</button></div></td>
          <td><div class="mb-pw"><span class="mono mb-pw-val">••••••••••</span>
            <button class="pw-btn" data-show-pw="${r.id}" title="Show password">${icon('eye')}</button><button class="pw-btn" data-copy-pw="${r.id}" title="Copy password">${icon('copy')}</button></div></td>
          ${slice.some((x) => x.has_2fa) ? `<td>${otpCell(r, false)}</td>` : ''}
          <td>${typeChip(r.inbox_type, r.inbox_label)}</td>
          <td>${stageCell(r)}</td>
          <td class="nowrap">${healthCell(r)}</td>
          <td class="nowrap">${expiryCell(r)}</td>${slice.some((x) => (x.connections || []).length) ? `<td class="mb-conns">${pwConnCell(r)}</td>` : ''}</tr>`).join('')}</tbody></table></div>
      <div class="pager"><span class="muted small">Showing ${(ui.page - 1) * PAGE + 1}–${Math.min(ui.page * PAGE, filtered.length)} of ${filtered.length}</span>
        ${pages > 1 ? `<div class="pg"><button type="button" class="pg-btn" data-page="${ui.page - 1}" ${ui.page === 1 ? 'disabled' : ''} aria-label="Previous page">${icon('up').replace('class="ico"', 'class="ico" style="transform:rotate(-90deg)"')}</button>${pageNums()}<button type="button" class="pg-btn" data-page="${ui.page + 1}" ${ui.page === pages ? 'disabled' : ''} aria-label="Next page">${icon('up').replace('class="ico"', 'class="ico" style="transform:rotate(90deg)"')}</button></div>` : ''}</div>`
      : `<div class="empty">${ui.q || ui.type || ui.exp || ui.health || ui.conn ? 'No inboxes match these filters.' : ui.tab === 'sold' ? 'Nothing sold yet.' : ui.tab === 'warming' ? 'Nothing warming up. Upload inboxes to start their warm-up.' : ui.tab === 'premium' ? 'No premium warm-up inboxes yet.' : ui.tab === 'all' ? 'No inboxes yet. Upload some to get started.' : 'No inboxes available right now.'}</div>`;
    wireMailboxTable((id) => `/api/admin/prewarmed/${id}/password`);
    document.querySelectorAll('#pw-list .mb-sel').forEach((c) => { c.onchange = () => { if (c.checked) ui.sel.add(Number(c.value)); else ui.sel.delete(Number(c.value)); renderList(); }; });
    const all = document.getElementById('pw-all');
    if (all) all.onchange = () => { slice.forEach((r) => (all.checked ? ui.sel.add(r.id) : ui.sel.delete(r.id))); renderList(); };
    document.querySelectorAll('#pw-list [data-page]').forEach((b) => { b.onclick = () => { ui.page = Number(b.dataset.page); renderList(); document.querySelector('.pw-filters').scrollIntoView({ behavior: 'smooth', block: 'start' }); }; });
    syncBulk(filtered);
    document.getElementById('pw-dl-all').onclick = () => download(filtered.map((r) => r.id));
  }
  renderList();

  const reload = async () => adminPrewarmed(await api('GET', '/api/admin/prewarmed'));
  const setTab = (k) => { ui.tab = k; ui.page = 1; adminPrewarmed(data); };
  document.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => setTab(b.dataset.tab); });
  let qt;
  document.getElementById('pw-q').oninput = (e) => { clearTimeout(qt); qt = setTimeout(() => { ui.q = e.target.value; ui.page = 1; renderList(); }, 150); };
  document.getElementById('pw-type').onchange = (e) => { ui.type = e.target.value; ui.page = 1; renderList(); };
  document.getElementById('pw-expf').onchange = (e) => { ui.exp = e.target.value; ui.page = 1; renderList(); };
  document.getElementById('pw-health').onchange = (e) => { ui.health = e.target.value; ui.page = 1; renderList(); };
  document.getElementById('pw-conn').onchange = (e) => { ui.conn = e.target.value; ui.page = 1; ui.sel.clear(); renderList(); };
  const soon = document.getElementById('pw-show-soon');
  if (soon) soon.onclick = () => { ui.tab = 'all'; ui.exp = 'soon'; ui.page = 1; adminPrewarmed(data); };
  const chosen = () => [...ui.sel];
  document.getElementById('pw-clear').onclick = () => { ui.sel.clear(); renderList(); };
  document.getElementById('pw-dl-sel').onclick = () => download(chosen());
  document.getElementById('pw-sell').onclick = () => {
    const unsold = chosen().filter((id) => (rows.find((r) => r.id === id) || {}).status !== 'sold');
    if (!unsold.length) return toast('Those inboxes are already sold');
    openSellDialog(unsold, async () => { ui.sel.clear(); await reload(); });
  };
  document.getElementById('pw-unsell').onclick = () => {
    const sold = chosen().filter((id) => (rows.find((r) => r.id === id) || {}).status === 'sold');
    if (!sold.length) return toast('Select sold inboxes to mark unsold');
    openUnsellDialog(sold, rows, async () => { ui.sel.clear(); await reload(); });
  };
  const move = document.getElementById('pw-move');
  move.onchange = async () => {
    if (!move.value) return;
    try { const r = await api('POST', '/api/admin/prewarmed/move', { ids: chosen(), status: move.value }); toast(`${r.moved} moved to ${stageName[move.value]}`); ui.sel.clear(); await reload(); } catch (ex) { toast(ex.message); }
  };
  document.getElementById('pw-del').onclick = async () => {
    const list = chosen();
    if (!confirm(`Delete ${list.length} inbox${list.length === 1 ? '' : 'es'} from the stock? This can't be undone.`)) return;
    try { await api('POST', '/api/admin/prewarmed/delete', { ids: list }); toast('Deleted'); ui.sel.clear(); await reload(); } catch (ex) { toast(ex.message); }
  };
  document.getElementById('pw-exp').onclick = async () => {
    try { const r = await api('POST', '/api/admin/prewarmed/check-expiry', {}); toast(`Checking ${r.checking} domain${r.checking === 1 ? '' : 's'}. Refresh in a few minutes.`); } catch (ex) { toast(ex.message); }
  };
  document.getElementById('pw-up').onclick = () => openPrewarmUpload(types, reload);
  document.getElementById('pw-seqs').onclick = () => openAdminSequencers(reload);
  document.getElementById('pw-laptops').onclick = () => openConnectLaptops();
  document.getElementById('pw-desk').onclick = () => openConnectDesk(reload);
  const rf = document.getElementById('pw-retry-failed');
  if (rf) rf.onclick = async () => {
    rf.disabled = true;
    try {
      const r = await api('POST', '/api/admin/prewarmed/connect/retry-failed', {});
      toast(r.queued ? `Retrying ${r.queued} inbox${r.queued === 1 ? '' : 'es'} in the background${r.skipped ? `. ${r.skipped} left: Google needs their 2FA key first` : ''}` : r.skipped ? `Nothing to retry: the ${r.skipped} failed need their 2FA key first` : 'Nothing to retry');
      await reload();
    } catch (ex) { toast(ex.message); rf.disabled = false; }
  };
  document.getElementById('pw-connect').onclick = () => openPrewarmConnect(chosen().map((id) => rows.find((r) => r.id === id)).filter(Boolean), async () => { ui.sel.clear(); await reload(); });
  document.getElementById('pw-conn-stop').onclick = async () => {
    const list = chosen().filter((id) => ((rows.find((r) => r.id === id) || {}).connections || []).some((c) => c.status === 'queued'));
    if (!confirm(`Cancel the queued connection${list.length === 1 ? '' : 's'} for ${list.length} inbox${list.length === 1 ? '' : 'es'}? Ones already connected stay connected.`)) return;
    try { const r = await api('POST', '/api/admin/prewarmed/connect/cancel', { ids: list }); toast(`${r.cancelled} cancelled`); ui.sel.clear(); await reload(); } catch (ex) { toast(ex.message); }
  };
  // While connections run, refresh every 10 seconds (not while a dialog is open or inboxes are ticked).
  clearTimeout(state.pwRefresh);
  if (rows.some((r) => (r.connections || []).some((c) => ['queued', 'running', 'authorize'].includes(c.status)))) {
    const tick = () => {
      if (!location.hash.startsWith('#/admin/prewarmed')) return;
      const a = document.activeElement;
      if (document.querySelector('dialog[open]') || ui.sel.size || (a && a.matches && a.matches('input, select, textarea'))) { state.pwRefresh = setTimeout(tick, 10000); return; }
      reload().catch(() => {});
    };
    state.pwRefresh = setTimeout(tick, 10000);
  }
}

// Pre-warmed inbox -> its sequencer connections (Mithmill's own sequencers).
function pwConnCell(r) {
  return (r.connections || []).map((c) => `<span class="conn-chip conn-${c.status}" title="${esc(c.error || '')}"><img class="conn-logo" src="/brand-logo/${encodeURIComponent(c.provider || 'other')}" alt=""><span>${esc(c.label)}</span><span class="conn-st">${icon(CONN_ICON[c.status] || 'clock')}${c.status !== 'connected' ? (CONN_LABEL[c.status] || c.status) : ''}</span></span>${c.status === 'failed' && c.error ? `<details class="conn-why"><summary>Why it failed</summary><div class="small conn-err">${esc(c.error)}</div></details>` : ''}${c.status === 'authorize' ? `<div class="conn-auth"><a class="btn btn-sm btn-primary" href="/api/admin/prewarmed/${r.id}/authorize/${c.sequencer_id}" target="_blank" rel="noopener noreferrer" title="Sign in as ${esc(r.email)} and click Allow">${icon('lock')} Authorize</a>${c.error ? `<div class="small muted">${esc(c.error)}</div>` : ''}</div>` : ''}`).join('') || '<span class="muted small">—</span>';
}

// Our laptops (connect workers) that run Google pre-warmed sign-ins in their own Chrome.
async function openConnectLaptops() {
  let data;
  try { data = await api('GET', '/api/admin/connect-workers'); } catch (ex) { return toast(ex.message); }
  const owner = isOwner();
  const ago = (t) => { if (!t) return 'never'; const s = Math.round((Date.now() - new Date(t)) / 1000); return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };
  const online = (w) => w.last_seen && Date.now() - new Date(w.last_seen) < 20 * 60000;
  const dlg = modalShell('Laptops for Google connections', `
    <p class="muted small" style="margin:-6px 0 12px">Google pre-warmed inboxes connect on our own computers: each one runs a small program that opens its own Google Chrome, signs the inbox in to the sequencer, and reports back. Anything Google challenges goes to the <strong>Connect desk</strong>. Microsoft stays on the server.</p>
    ${data.workers.length ? `<div class="table-wrap" style="margin-bottom:14px"><table class="tbl"><thead><tr><th>Laptop</th><th>Status</th><th>Today</th><th>Daily limit</th><th></th></tr></thead><tbody>${data.workers.map((w) => `<tr>
      <td><strong>${esc(w.name)}</strong><div class="small muted">${w.last_ip ? `IP ${esc(w.last_ip)} · ` : ''}${w.version ? `v${esc(w.version)}` : 'not installed yet'}</div></td>
      <td>${!w.enabled ? '<span class="pill">Off</span>' : w.paused_until && new Date(w.paused_until) > new Date() ? `<span class="pill pill-bad" title="${esc(w.pause_reason)}">Paused until ${esc(new Date(w.paused_until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))}</span>` : online(w) ? `<span class="pill pill-ok">Online</span>${w.current_step ? `<div class="small muted">${esc(w.current_step)}</div>` : ''}` : `<span class="pill">Offline</span><div class="small muted">seen ${ago(w.last_seen)}</div>`}</td>
      <td>${w.today_ok} connected<div class="small muted">${w.today} tried</div></td>
      <td>${owner ? `<input type="number" min="1" max="2000" value="${w.daily_limit}" data-wlimit="${w.id}" style="width:90px">` : w.daily_limit}</td>
      <td class="row" style="justify-content:flex-end">${owner ? `${w.paused_until && new Date(w.paused_until) > new Date() ? `<button type="button" class="btn btn-sm" data-wresume="${w.id}">Resume</button>` : ''}<button type="button" class="btn btn-sm" data-wtoggle="${w.id}" data-on="${w.enabled ? 1 : 0}">${w.enabled ? 'Turn off' : 'Turn on'}</button><button type="button" class="btn btn-sm btn-ghost" data-wdel="${w.id}" data-name="${esc(w.name)}">Remove</button>` : ''}</td></tr>`).join('')}</tbody></table></div>` : ''}
    ${owner ? `<div class="prov-form"><div class="prov-head"><h3>Add a laptop</h3><span class="muted small">You get a one-time setup command for it.</span></div>
      <div class="grid-2"><div class="field"><label for="wk-name">Name</label><input id="wk-name" name="name" placeholder="e.g. Office laptop 1" required></div>
      <div class="field"><label for="wk-limit">Google connects per day</label><input id="wk-limit" name="daily_limit" type="number" min="1" max="2000" value="300"></div></div>
      <div class="row"><button class="btn btn-primary" type="submit">Add laptop</button></div></div>` : '<p class="muted small">Only the account owner can add laptops.</p>'}
    <div id="wk-setup"></div>`);
  dlg.classList.add('modal-wide');
  const reopen = () => { dlg.close(); openConnectLaptops(); };
  onSubmit(dlg.querySelector('form'), async (d) => {
    const { worker, token } = await api('POST', '/api/admin/connect-workers', { name: d.name, daily_limit: Number(d.daily_limit) });
    const origin = location.origin;
    const mac = `mkdir -p ~/mithmill-worker && cd ~/mithmill-worker && for f in package.json worker.js signin.js; do curl -fsSO ${origin}/worker/$f; done && npm install && node worker.js --token ${token}`;
    const win = `mkdir $HOME\\mithmill-worker -Force; cd $HOME\\mithmill-worker; foreach ($f in 'package.json','worker.js','signin.js') { Invoke-WebRequest ${origin}/worker/$f -OutFile $f }; npm install; node worker.js --token ${token}`;
    document.getElementById('wk-setup').innerHTML = `<div class="note" style="margin-top:14px"><span class="note-icon">${icon('check')}</span><div style="flex:1;min-width:0">
      <strong>${esc(worker.name)} added. Set it up on that laptop now: this token is shown only once.</strong>
      <ol class="small" style="margin:8px 0;padding-left:18px"><li>Install <strong>Google Chrome</strong> and <strong>Node.js</strong> (LTS, from nodejs.org).</li>
      <li>Open <strong>Terminal</strong> (Mac) or <strong>PowerShell</strong> (Windows), paste the command and press Enter.</li>
      <li>Leave that window open. Chrome windows will open and close by themselves while it connects inboxes. Next time, just run <span class="mono">cd ~/mithmill-worker; node worker.js</span>.</li></ol>
      <label class="small muted">Mac / Linux</label><div class="row"><input class="mono" readonly value="${esc(mac)}" style="flex:1"><button type="button" class="btn btn-sm" data-copy="${esc(mac)}">Copy</button></div>
      <label class="small muted" style="margin-top:6px;display:block">Windows (PowerShell)</label><div class="row"><input class="mono" readonly value="${esc(win)}" style="flex:1"><button type="button" class="btn btn-sm" data-copy="${esc(win)}">Copy</button></div>
      <p class="small muted" style="margin:8px 0 0">Laptops on different internet connections (different homes or offices) work best: laptops on the same Wi-Fi look like one place to Google.</p></div></div>`;
    dlg.querySelectorAll('[data-copy]').forEach((b) => { b.onclick = () => { navigator.clipboard.writeText(b.dataset.copy); toast('Copied'); }; });
    dlg.querySelector('.prov-form').remove();
  });
  dlg.querySelectorAll('[data-wlimit]').forEach((i) => { i.onchange = async () => { try { await api('PATCH', `/api/admin/connect-workers/${i.dataset.wlimit}`, { daily_limit: Number(i.value) }); toast('Daily limit saved'); } catch (ex) { toast(ex.message); } }; });
  dlg.querySelectorAll('[data-wresume]').forEach((b) => { b.onclick = async () => { try { await api('PATCH', `/api/admin/connect-workers/${b.dataset.wresume}`, { resume: true }); reopen(); } catch (ex) { toast(ex.message); } }; });
  dlg.querySelectorAll('[data-wtoggle]').forEach((b) => { b.onclick = async () => { try { await api('PATCH', `/api/admin/connect-workers/${b.dataset.wtoggle}`, { enabled: b.dataset.on !== '1' }); reopen(); } catch (ex) { toast(ex.message); } }; });
  dlg.querySelectorAll('[data-wdel]').forEach((b) => { b.onclick = async () => { if (!confirm(`Remove ${b.dataset.name}? Its token stops working.`)) return; try { await api('DELETE', `/api/admin/connect-workers/${b.dataset.wdel}`); reopen(); } catch (ex) { toast(ex.message); } }; });
}

// The connect desk: a person finishes Google connections in their own browser.
async function openConnectDesk(done) {
  let data;
  try { data = await api('GET', '/api/admin/connect-workers'); } catch (ex) { return toast(ex.message); }
  const s = data.summary;
  const dlg = modalShell('Connect desk (Google)', `
    <p class="muted small" style="margin:-6px 0 12px">Google connections that need a person: ones Google challenged on a laptop, or any queued one when you want to help. Click <strong>Start</strong>: the sign-in opens in a new tab of <strong>your</strong> browser, the details are here to copy, and we confirm with the sequencer by ourselves. Use a private / incognito window if you're signed in to other Google accounts.</p>
    <div class="row" style="gap:8px;margin-bottom:12px"><span class="pill pill-run">${s.desk} at the desk</span><span class="pill">${s.queued} waiting for a laptop</span><span class="pill pill-ok">${s.today_desk} done at the desk today</span></div>
    <div id="desk-card"><div class="row"><button type="button" class="btn btn-primary" id="desk-start">${icon('send')}Start${s.desk ? ' with the next one' : ''}</button></div></div>
    ${s.deskList.length ? `<details style="margin-top:14px"><summary class="small">Waiting at the desk (${s.deskList.length})</summary><div class="table-wrap"><table class="tbl"><tbody>${s.deskList.map((d) => `<tr><td class="mono small">${esc(d.email)}</td><td class="small muted">${d.status === 'running' ? 'Someone is on it' : esc(d.error || '')}</td></tr>`).join('')}</tbody></table></div></details>` : ''}`);
  dlg.classList.add('modal-wide');
  let job = null; let poll = null; let codeT = null; let win = null;
  const stop = () => { clearInterval(poll); clearInterval(codeT); poll = codeT = null; };
  dlg.addEventListener('close', () => { stop(); if (done) done(); });
  const card = document.getElementById('desk-card');
  const copyRow = (label, value, id) => `<div class="field"><label>${label}</label><div class="row"><input class="mono" readonly ${id ? `id="${id}"` : ''} value="${esc(value)}" style="flex:1"><button type="button" class="btn btn-sm" data-dcopy="${id || ''}" data-v="${esc(value)}">Copy</button></div></div>`;
  const wireCopy = () => card.querySelectorAll('[data-dcopy]').forEach((b) => { b.onclick = () => { const v = b.dataset.dcopy ? document.getElementById(b.dataset.dcopy).value : b.dataset.v; navigator.clipboard.writeText(v); toast('Copied'); }; });
  async function next() {
    stop();
    try { ({ job } = await api('POST', '/api/admin/connect-desk/next', {})); } catch (ex) { return toast(ex.message); }
    if (!job) { card.innerHTML = `<p class="muted">Nothing waiting. Nice work.</p>`; return; }
    card.innerHTML = `<div class="prov-form"><div class="prov-head"><h3 class="mono">${esc(job.email)}</h3><span class="muted small">${esc(job.sequencer)}</span></div>
      ${job.why ? `<div class="small muted" style="margin-bottom:8px">Why it's here: ${esc(job.why)}</div>` : ''}
      <div class="grid-2">${copyRow('Email', job.email)}${copyRow('Password', job.password)}</div>
      ${job.has2fa ? `${copyRow('2FA code <span class="muted small" id="desk-left"></span>', '……', 'desk-code')}` : '<p class="small muted">No 2FA key on this inbox.</p>'}
      <div class="row" style="margin-top:10px"><a class="btn btn-primary" id="desk-open" href="${esc(job.authUrl || '#')}" target="_blank" rel="noopener noreferrer">${icon('lock')}Open the Google sign-in</a>
        <span id="desk-st" class="small muted">Sign in, click Continue / Allow on every page, then come back here.</span></div>
      <div class="row" style="margin-top:12px"><button type="button" class="btn btn-sm" id="desk-skip">Skip (back to the desk)</button><button type="button" class="btn btn-sm btn-ghost" id="desk-fail">Mark failed</button></div></div>`;
    wireCopy();
    document.getElementById('desk-open').onclick = () => { setTimeout(() => { document.getElementById('desk-st').innerHTML = '<span class="spin"></span> Waiting for the sequencer to confirm…'; }, 300); };
    if (job.has2fa) {
      const tick = async () => { try { const c = await api('GET', `/api/admin/connect-desk/${job.id}/code`); const el = document.getElementById('desk-code'); if (el && c.code) { el.value = c.code; card.querySelector('[data-dcopy="desk-code"]').dataset.v = c.code; document.getElementById('desk-left').textContent = `(${c.remaining}s left)`; } } catch {} };
      tick(); codeT = setInterval(tick, 3000);
    }
    poll = setInterval(async () => {
      try {
        const r = await api('POST', `/api/admin/connect-desk/${job.id}/check`, {});
        if (r.status === 'connected') { stop(); toast(`${job.email} connected`); card.innerHTML = `<div class="note"><span class="note-icon">${icon('check')}</span><div><strong>${esc(job.email)} connected.</strong> Close the Google tab.</div></div><div class="row" style="margin-top:10px"><button type="button" class="btn btn-primary" id="desk-next">Next inbox</button></div>`; document.getElementById('desk-next').onclick = next; }
        else if (r.status === 'error') document.getElementById('desk-st').textContent = r.error;
        else if (r.status !== 'pending') { stop(); card.innerHTML = `<p class="muted">This connection moved on (${esc(r.status)}).</p><button type="button" class="btn btn-primary" id="desk-next">Next inbox</button>`; document.getElementById('desk-next').onclick = next; }
      } catch (ex) { /* keep trying */ }
    }, 4000);
    const leave = async (failed) => { try { await api('POST', `/api/admin/connect-desk/${job.id}/skip`, { failed }); } catch (ex) { toast(ex.message); } next(); };
    document.getElementById('desk-skip').onclick = () => leave(false);
    document.getElementById('desk-fail').onclick = () => leave(true);
  }
  document.getElementById('desk-start').onclick = next;
}

// Mithmill's own sequencers (used for the Pre-warmed stock): list, add, remove.
async function openAdminSequencers(done) {
  let data;
  try { data = await api('GET', '/api/admin/sequencers'); } catch (ex) { return toast(ex.message); }
  const { sequencers: seqs, providers } = data;
  const prov = (k) => providers.find((p) => p.key === k) || {};
  const dlg = modalShell('Sequencers for pre-warmed inboxes', `
    <p class="muted small" style="margin:-6px 0 12px">Mithmill's own sequencer accounts. Tick pre-warmed inboxes and click <strong>Connect to sequencer</strong>: we sign each one in (Google or Microsoft) in the background.</p>
    ${seqs.length ? `<div class="acct-list" style="margin-bottom:14px">${seqs.map((x) => acctCard({
      key: x.provider,
      title: esc(x.label),
      meta: `${esc(provName(prov(x.provider)).name || x.provider)}${x.hint ? ` · key <span class="mono">${esc(x.hint)}</span>` : ''} · added by ${esc(x.added_by || '')}`,
      stats: `<span class="pill pill-ok"><strong>${x.connected}</strong> connected</span>${x.pending ? `<span class="pill pill-run"><span class="spin"></span>${x.pending} in progress</span>` : ''}${x.awaiting ? `<span class="pill pill-run">${x.awaiting} need approval</span>` : ''}${x.failed ? `<span class="pill pill-bad">${x.failed} failed</span>` : ''}`,
      actions: `<button type="button" class="btn btn-sm btn-ghost" data-aseq-del="${x.id}" data-name="${esc(x.label)}">Remove</button>`,
    })).join('')}</div>` : ''}
    <div class="prov-form" id="aseq-form">
      <div class="prov-head"><h3>${seqs.length ? 'Add another sequencer' : 'Add a sequencer'}</h3><span class="muted small">Pick one, then paste its API key.</span></div>
      ${providerPicker(providers.filter((p) => !p.csvOnly), 'aseq-provider')}
      <div class="prov-body"><div id="aseq-fields"></div>
        <div class="row"><button class="btn btn-primary" type="submit">Test &amp; save</button><span class="muted small secure-note">${icon('lock')} Keys are checked first, then stored encrypted.</span></div></div>
    </div>`);
  dlg.classList.add('modal-wide');
  const form = dlg.querySelector('form');
  wirePicker('aseq-provider', (key) => {
    const p = prov(key);
    document.getElementById('aseq-fields').innerHTML = `<p class="muted small" style="margin:0 0 10px">${esc(p.help || '')}</p><div class="grid-2">${p.fields.map((f) => (f.type === 'plusvibe_workspace'
      ? `<div class="field"><label for="as-${f.key}">${esc(f.label)}</label><div class="row"><select id="as-${f.key}" name="cred_${f.key}" required><option value="">Paste the API key, then load</option></select><button type="button" class="btn btn-sm" id="as-pv-load">Load workspaces</button></div></div>`
      : `<div class="field"><label for="as-${f.key}">${esc(f.label)}</label><input id="as-${f.key}" name="cred_${f.key}" ${f.secret ? 'type="password"' : ''} autocomplete="off" required></div>`)).join('')}
      <div class="field"><label for="as-label">Name it <span class="muted small">(optional)</span></label><input id="as-label" name="label" placeholder="e.g. ${esc(provName(p).name)} stock workspace"></div></div>`;
    const load = document.getElementById('as-pv-load');
    if (load) load.onclick = async () => {
      const sel = document.getElementById('as-workspace_id');
      try {
        const { workspaces } = await api('POST', '/api/admin/sequencers/plusvibe/workspaces', { api_key: document.getElementById('as-api_key').value.trim() });
        sel.innerHTML = workspaces.length ? `<option value="">Choose a workspace</option>${workspaces.map((w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join('')}` : '<option value="">No workspaces on this key</option>';
      } catch (ex) { toast(ex.message); }
    };
  });
  onSubmit(form, async (d) => {
    if (!d.provider) throw new Error('Pick a sequencer');
    const creds = Object.fromEntries(Object.entries(d).filter(([k]) => k.startsWith('cred_')).map(([k, v]) => [k.slice(5), v]));
    await api('POST', '/api/admin/sequencers', { provider: d.provider, label: d.label, creds });
    toast('Sequencer saved');
    dlg.close();
    openAdminSequencers(done);
  });
  dlg.querySelectorAll('[data-aseq-del]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm(`Remove ${b.dataset.name}? The inboxes stay in the sequencer; the portal just stops tracking them.`)) return;
      try { await api('DELETE', `/api/admin/sequencers/${b.dataset.aseqDel}`); toast('Removed'); dlg.close(); openAdminSequencers(done); } catch (ex) { toast(ex.message); }
    };
  });
  dlg.addEventListener('close', () => { done().catch(() => {}); });
}

async function openPrewarmConnect(picked, done) {
  if (!picked.length) return toast('Select inboxes first');
  // Selections survive filter changes, so say what's in it and let a kind be left out.
  const kindOf = (r) => (/microsoft|m365|azure/.test(r.inbox_type || '') ? 'microsoft' : /google/.test(r.inbox_type || '') ? 'google' : 'other');
  const kinds = [['google', 'Google'], ['microsoft', 'Microsoft'], ['other', 'No type']].map(([k, l]) => [k, l, picked.filter((r) => kindOf(r) === k)]).filter(([, , l]) => l.length);
  let ids = picked.map((r) => r.id);
  let data;
  try { data = await api('GET', '/api/admin/sequencers'); } catch (ex) { return toast(ex.message); }
  const seqs = data.sequencers.filter((x) => !(data.providers.find((p) => p.key === x.provider) || {}).csvOnly);
  const provNm = (k) => provName(data.providers.find((p) => p.key === k) || { key: k }).name;
  const dlg = modalShell(`Connect ${ids.length} inbox${ids.length === 1 ? '' : 'es'}`, seqs.length ? `
    <p class="muted small" style="margin:-6px 0 12px">Pick the sequencer. We sign each inbox in to Google or Microsoft in the background (with its 2FA code when it has one) and mark it Connected once the sequencer confirms it. About a minute each.</p>
    <div class="seq-choices">${seqs.map((x, i) => `<label class="seq-choice"><input type="radio" name="seq" value="${x.id}" ${i === 0 ? 'checked' : ''}>${provLogo(x.provider)}<span><strong>${esc(x.label)}</strong><span class="muted small">${esc(provNm(x.provider))} · ${x.connected} connected</span></span></label>`).join('')}</div>
    <div class="field" style="margin-top:14px"><label>Include</label><div class="row">${kinds.map(([k, l, list]) => `<label class="check"><input type="checkbox" name="kind_${k}" ${kinds.length === 1 || k !== 'other' ? 'checked' : ''}> ${l} · ${list.length}${list.filter((r) => r.has_2fa).length < list.length && k === 'google' ? ` <span class="muted small">(${list.length - list.filter((r) => r.has_2fa).length} without 2FA key: Google may block those)</span>` : ''}</label>`).join('')}</div></div>
    <label class="check" style="margin-top:12px"><input type="checkbox" name="retry"> Also redo ones already connected or failed</label>
    <div class="row" style="margin-top:14px"><button class="btn btn-primary" type="submit">${icon('send')}Connect</button></div>`
    : `<div class="empty" style="padding:24px">No sequencer added yet.</div><div class="row"><button type="button" class="btn btn-primary" id="pwc-add">Add a sequencer</button></div>`);
  const add = dlg.querySelector('#pwc-add');
  if (add) add.onclick = () => { dlg.close(); openAdminSequencers(done); };
  onSubmit(dlg.querySelector('form'), async (d) => {
    if (!d.seq) throw new Error('Choose a sequencer');
    ids = kinds.filter(([k]) => d[`kind_${k}`] === 'on').flatMap(([, , list]) => list.map((r) => r.id));
    if (!ids.length) throw new Error('Tick Google or Microsoft');
    const r = await api('POST', '/api/admin/prewarmed/connect', { sequencer_id: Number(d.seq), ids, retry: d.retry === 'on' });
    toast(r.queued ? `Connecting ${r.queued} inbox${r.queued === 1 ? '' : 'es'} in the background${r.skipped ? ` (${r.skipped} already connected or in progress)` : ''}` : 'Those are already connected or in progress');
    dlg.close();
    await done();
  });
}

function openPrewarmUpload(types, done) {
  const dlg = document.createElement('dialog');
  dlg.className = 'modal';
  dlg.innerHTML = `<form id="pwu">
    <div class="modal-head"><h2>Upload pre-warmed inboxes</h2><button type="button" class="btn btn-sm btn-ghost" data-close aria-label="Close">${icon('close')}</button></div>
    <p class="muted small" style="margin:-6px 0 8px">CSV columns: <span class="mono">email</span>, <span class="mono">password</span>, and optionally <span class="mono">type</span>, <span class="mono">warmup started</span> (date), <span class="mono">2fa</span> and <span class="mono">client</span>. Existing inboxes get their password updated. <a href="/api/prewarmed-template.csv">Download the sample CSV</a></p>
    <ul class="muted small pw-up-help">
      <li><strong>client</strong>: who bought the inbox. Those inboxes go straight to <strong>Sold</strong>. If it matches a client in the portal (company name, name or email), the inbox is tied to that client; any other name is just kept on the sale. Rows without a client go to the stage chosen below.</li>
      <li><strong>2fa</strong>: the inbox's authenticator setup key (32 letters and digits, e.g. <span class="mono">abcd efgh ijkl mnop qrst uvwx yz23 4567</span>), not the 6-digit code. The portal then shows live codes, and the client sees them once the inbox is theirs.</li>
    </ul>
    <div class="field"><label>CSV file</label><input type="file" name="file" accept=".csv,text/csv" required></div>
    <div class="grid-2">
      <div class="field"><label>Type (rows without one)</label><select name="inbox_type"><option value="">From the CSV</option>${types.map((t) => `<option value="${esc(t.inbox_type)}" ${/pre.?warm/i.test(t.label) && /google/i.test(t.label) ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</select></div>
      <div class="field"><label>Rows without a client start in</label><select name="status"><option value="available">Available (already warmed)</option><option value="warming">Warming up</option></select></div>
    </div>
    <label class="check" style="margin-bottom:12px"><input type="checkbox" name="add" checked> Sold to a portal client: also add them to the client's Mailboxes (with passwords and 2FA) and their domains to the client's Domains</label>
    <div class="field"><label>Warm-up started <span class="muted small">(rows without a date)</span></label><input type="date" name="started" value="${new Date().toISOString().slice(0, 10)}"></div>
    <div class="row"><button class="btn btn-primary" type="submit">${icon('upload')}Upload</button><span class="muted small">Inboxes whose ${'14'} days are already up move to Available straight away.</span></div>
    <div class="error"></div></form>`;
  document.body.appendChild(dlg);
  dlg.querySelector('[data-close]').onclick = () => dlg.close();
  dlg.addEventListener('close', () => dlg.remove());
  onSubmit(dlg.querySelector('form'), async (d) => {
    const file = dlg.querySelector('[name=file]').files[0];
    if (!file) throw new Error('Choose the CSV file');
    const r = await api('POST', '/api/admin/prewarmed', { csv: await file.text(), inbox_type: d.inbox_type, status: d.status, started: d.started, add_to_mailboxes: d.add === 'on' });
    const names = r.unlisted || [];
    toast(`${r.added} added${r.updated ? `, ${r.updated} updated` : ''}${r.sold ? `, ${r.sold} sold` : ''}${r.with2fa ? `, ${r.with2fa} with 2FA` : ''}${r.moved ? `, ${r.moved} moved ahead` : ''}.${names.length ? ` Not portal clients (name kept on the sale): ${names.slice(0, 6).join(', ')}${names.length > 6 ? ` +${names.length - 6} more` : ''}` : ''}`);
    if (state.pwUi && r.sold && !(r.added + r.updated - r.sold)) { state.pwUi.tab = 'sold'; state.pwUi.page = 1; }
    dlg.close();
    await done();
  });
  dlg.showModal();
}

// Sold → unsold: back to Warming up or Available by its warm-up date, optionally
// removed from the client's Mailboxes in the portal.
function openUnsellDialog(ids, rows, done) {
  const list = rows.filter((r) => ids.includes(r.id));
  const inPortal = list.filter((r) => r.sold_to).length;
  const buyers = [...new Set(list.map((r) => r.sold_company || r.sold_name || r.sold_email || r.sold_to_name || '').filter(Boolean))];
  const dlg = modalShell(`Mark ${ids.length} inbox${ids.length === 1 ? '' : 'es'} unsold`, `
    <p class="muted small" style="margin-top:0">${buyers.length ? `Sold to ${esc(buyers.slice(0, 3).join(', '))}${buyers.length > 3 ? ` +${buyers.length - 3} more` : ''}. ` : ''}Each goes back to <strong>Warming up</strong> if it's still inside its ${14}-day warm-up, otherwise to <strong>Available</strong>.</p>
    ${inPortal ? `<label class="check" style="margin-bottom:14px"><input type="checkbox" name="remove"> Also delete ${inPortal === 1 ? 'it' : `the ${inPortal}`} from the client's Mailboxes in the portal</label>` : '<p class="muted small">None of these are in a client\'s portal (sold by name only).</p>'}
    <div class="row"><button class="btn btn-primary" type="submit">${icon('check')}Mark unsold</button></div>`);
  onSubmit(dlg.querySelector('form'), async (d) => {
    const r = await api('POST', '/api/admin/prewarmed/unsell', { ids, remove_from_portal: d.remove === 'on' });
    const where = [r.warming ? `${r.warming} to Warming up` : '', r.available ? `${r.available} to Available` : ''].filter(Boolean).join(', ');
    toast(`${r.unsold} marked unsold: ${where}${r.removed ? `; removed from ${r.removed} client mailbox${r.removed === 1 ? '' : 'es'}` : ''}`);
    dlg.close();
    await done();
  });
}

function openSellDialog(ids, done) {
  const clients = (state.admin.clients || []).slice().sort((a, b) => String(a.company || a.name || a.email).localeCompare(String(b.company || b.name || b.email)));
  const dlg = document.createElement('dialog');
  dlg.className = 'modal';
  dlg.innerHTML = `<form>
    <div class="modal-head"><h2>Sell ${ids.length} inbox${ids.length === 1 ? '' : 'es'}</h2><button type="button" class="btn btn-sm btn-ghost" data-close aria-label="Close">${icon('close')}</button></div>
    <div class="field"><label>Client</label><select name="user_id" required><option value="">Choose a client…</option>${clients.map((c) => `<option value="${c.id}">${esc(c.company || c.name || c.email)}${c.company || c.name ? ` · ${esc(c.email)}` : ''}</option>`).join('')}</select></div>
    <label class="check" style="margin-bottom:14px"><input type="checkbox" name="add" checked> Also add them to the client's Mailboxes (with passwords) and their domains to the client's Domains</label>
    <div class="row"><button class="btn btn-primary" type="submit">${icon('check')}Mark as sold</button></div>
    <div class="error"></div></form>`;
  document.body.appendChild(dlg);
  dlg.querySelector('[data-close]').onclick = () => dlg.close();
  dlg.addEventListener('close', () => dlg.remove());
  onSubmit(dlg.querySelector('form'), async (d) => {
    const r = await api('POST', '/api/admin/prewarmed/sell', { ids, user_id: Number(d.user_id), add_to_mailboxes: d.add === 'on' });
    toast(`${r.sold} sold to ${r.client}`);
    if (state.pwUi) { state.pwUi.tab = 'sold'; state.pwUi.page = 1; }
    dlg.close();
    await done();
  });
  dlg.showModal();
}

function adminDomains() {
  const clients = state.admin.clients;
  shell(ADMIN_TABS, '#/admin/domains', `
    <div class="page-head"><div><h1>Domains</h1><p class="muted">Each client's sending domains and the mailbox type on each. DNS (MX, SPF, DMARC, DKIM) is checked when a domain is added and again every day.</p></div>
      <div class="row"><a class="btn" href="/api/domains-template.csv">${icon('download')} Sample CSV</a></div></div>
    <div class="stack">
    ${uploadGuide('domains', false)}
    <div class="card">
      ${clients.length ? `${filterBar('domclients', [
          { name: 'seller', label: 'Sold by: anyone', options: sellerOptions(clients) },
          { name: 'dns', label: 'DNS: any', options: [['issues', 'Needs attention'], ['ok', 'All healthy'], ['none', 'No domains']] },
          { name: 'gmail', label: 'Domain health: any', options: [['bad', 'Has domains to stop'], ['warn', 'Has domains to watch'], ['good', 'All healthy']] },
        ])}
      <div class="table-wrap"><table>
        <thead><tr><th>Client</th><th class="num">Domains</th><th>DNS</th><th>Domain health</th><th></th></tr></thead>
        <tbody>${clients.map((c) => `<tr data-id="${c.id}" data-search="${searchText(c.name, c.company, c.email, c.seller)}" data-seller="${esc(c.seller || '__none')}" data-dns="${!c.domain_count ? 'none' : c.domain_issues ? 'issues' : 'ok'}" data-gmail="${[c.spam_bad ? 'bad' : '', c.spam_warn ? 'warn' : '', !c.spam_bad && !c.spam_warn && c.spam_good ? 'good' : ''].filter(Boolean).join(' ')}">
          <td>${clientCell(c)}</td>
          <td class="num">${c.domain_count || '<span class="muted">0</span>'}</td>
          <td>${!c.domain_count ? '<span class="cf-none">No domains yet</span>' : c.domain_issues ? `<span class="dns-health dh-warn"><span class="dh-ring" style="--p:${Math.round(((c.domain_count - c.domain_issues) / c.domain_count) * 100)}"><span>${icon('alert')}</span></span><span class="dh-label">${c.domain_issues} need${c.domain_issues === 1 ? 's' : ''} attention</span></span>` : `<span class="dns-health dh-ok"><span class="dh-ring" style="--p:100"><span>${icon('check')}</span></span><span class="dh-label">All healthy</span></span>`}</td>
          <td class="small">${c.spam_bad || c.spam_warn || c.spam_good ? [c.spam_bad ? `<span class="pm-pill pm-bad">${c.spam_bad} stop sending</span>` : '', c.spam_warn ? `<span class="pm-pill pm-warn">${c.spam_warn} watch</span>` : '', c.spam_good ? `<span class="pm-pill pm-ok">${c.spam_good} healthy</span>` : ''].filter(Boolean).join(' ') : '<span class="muted">No Gmail data</span>'}</td>
          <td><a class="btn btn-sm ${c.domain_count ? '' : 'btn-primary'}" href="#/admin/domains/${c.id}">${c.domain_count ? 'Manage' : 'Add domains'}</a></td>
        </tr>`).join('')}</tbody></table></div>` : '<div class="empty">No clients yet.</div>'}
    </div>
    </div>`);
  wireFilterBar('domclients');
}

// Admin: one client's domains.
function adminDomainClient({ client, domains, batches, types }) {
  const who = client.company || client.name || client.email;
  const typeOptions = (sel, blank) => `${blank ? `<option value="">${blank}</option>` : ''}${types.map((t) => `<option value="${esc(t.inbox_type)}" ${t.inbox_type === sel ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}`;
  const issues = domains.filter((d) => d.dns_status && d.dns_status !== 'ok').length;
  shell(ADMIN_TABS, '#/admin/domains', `
    <div class="page-head"><div><p class="muted small" style="margin:0 0 4px"><a href="#/admin/domains">← Domains</a></p><h1>${esc(who)}</h1><p class="muted">${esc(client.email)} · ${domains.length} domain${domains.length === 1 ? '' : 's'}${issues ? ` · <span class="access-off">${issues} need${issues === 1 ? 's' : ''} attention</span>` : ''}</p></div>
      <div class="row"><a class="btn" href="#/admin/mailboxes/${client.id}">Mailboxes</a>${watchBtn(client.id)}</div></div>
    <div class="stack">
      <form class="card card-pad" id="dom-add">
        <h2 style="margin-bottom:4px">Add domains</h2>
        <p class="muted small" style="margin:0 0 14px">Domains are also added automatically from uploaded <a href="#/admin/mailboxes/${client.id}">mailboxes</a> and from batches. One domain per line. To give a domain its own mailbox type, write <span class="mono">domain, type</span> (e.g. <span class="mono">acme.com, Google Workspace</span>). DNS is checked right away.</p>
        <div class="field"><label for="dom-text">Domains</label><textarea id="dom-text" name="text" rows="5" placeholder="acme.com&#10;getacme.com&#10;tryacme.com, Microsoft 365 (Admin)" required></textarea>
          <div class="hint">Or load a CSV (columns <span class="mono">domain</span>, <span class="mono">type</span>): <input id="dom-file" type="file" accept=".csv,text/csv,text/plain" class="inline-file"> <a href="/api/domains-template.csv">Download the sample CSV</a></div></div>
        <div class="grid-2">
          <div class="field"><label for="dom-type">Mailbox type</label><select id="dom-type" name="inbox_type"><option value="auto">Detect from DNS (or the batch's type)</option>${typeOptions(null)}</select></div>
          <div class="field"><label for="dom-batch">Batch (optional)</label><select id="dom-batch" name="order_id"><option value="">Not linked to a batch</option>
            ${batches.map((o) => `<option value="${o.id}">${esc(o.batch_name || `Batch #${o.id}`)} · ${o.quantity} × ${esc(o.label)}${o.status === 'cancelled' ? ' (cancelled)' : ''}</option>`).join('')}</select></div>
        </div>
        <div class="row"><button class="btn btn-primary" type="submit">Add & check DNS</button><button class="btn" type="button" id="dom-import">Import from batches</button><span class="muted small">Import adds the domains written on this client's batches.</span></div>
        <div class="error"></div>
      </form>
      ${uploadGuide('domains', !domains.length)}
      <div class="card">
        <div class="card-head"><h2>Domains</h2>${domains.length ? `<div class="row">${domains.length > 8 ? '<input id="mb-search" class="mb-search" type="search" placeholder="Search domain…">' : ''}<button class="btn btn-sm" id="dom-check-all">Recheck all DNS</button></div>` : ''}</div>
        ${domains.length ? `<div class="table-wrap"><table class="dom-table">
          <thead><tr><th>Domain</th><th>Mailbox type</th><th>Detected</th><th>Domain health</th><th>DNS</th><th>Cloudflare</th><th class="num">Mailboxes</th><th>Created</th><th>Checked</th><th></th></tr></thead>
          <tbody>${domains.map((d) => `<tr data-mb="${d.id}" data-search="${searchText(d.domain, d.inbox_label, d.batch_name)}">
            <td><strong class="mono">${esc(d.domain)}</strong>${d.order_id ? `<div class="muted small">${esc(d.batch_name || `Batch #${d.order_id}`)}</div>` : ''}</td>
            <td><select class="dom-type" data-dom-type="${d.id}" aria-label="Mailbox type for ${esc(d.domain)}">${typeOptions(d.inbox_type, 'Not set')}</select></td>
            <td class="small">${d.dns ? `${esc(PROVIDER_NAME[d.dns.detected] || d.dns.detected)}${d.dns.mx[0] ? `<div class="muted mono" style="font-size:11px">${esc(d.dns.mx[0])}</div>` : ''}` : '—'}</td>
            <td class="nowrap">${healthCell(d)}</td>
            <td>${dnsBadge(d)}${dnsChips(d)}${dnsIssues(d)}</td>
            <td class="cf-cell">${cfCell(d)}${d.cf_status !== 'active' ? `<div style="margin-top:6px"><button class="btn btn-sm" data-dom-cf="${d.id}">${d.cf_status ? 'Check / retry' : 'Add to Cloudflare'}</button></div>` : ''}</td>
            <td class="num">${d.mailbox_count || '<span class="muted">0</span>'}</td>
            <td class="small">${d.created_on ? fmtDate(String(d.created_on).slice(0, 10)) : '<span class="muted">—</span>'}</td>
            <td class="small">${d.dns_checked_at ? fmtWhen(d.dns_checked_at) : '—'}</td>
            <td><div class="row" style="flex-wrap:nowrap;gap:6px"><button class="btn btn-sm" data-dom-check="${d.id}">Recheck</button><button class="btn btn-sm btn-ghost" data-dom-del="${d.id}" data-domain="${esc(d.domain)}">Delete</button></div></td>
          </tr>`).join('')}</tbody></table></div>` : '<div class="empty">No domains yet. Add them above, or import the ones written on this client\'s batches.</div>'}
      </div>
    </div>`);
  wireMailboxTable(() => '');
  const busy = (b, text) => { b.disabled = true; b.textContent = text; };
  onSubmit(document.getElementById('dom-add'), async (d) => {
    const r = await api('POST', `${API()}/clients/${client.id}/domains`, { text: d.text, inbox_type: d.inbox_type, order_id: d.order_id || null });
    const st = r.status || {};
    toast(`${r.added} added${r.updated ? `, ${r.updated} updated` : ''}. DNS: ${st.ok || 0} OK${st.warning ? `, ${st.warning} need attention` : ''}${st.error ? `, ${st.error} with problems` : ''}`);
    route();
  });
  document.getElementById('dom-file').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (file.size > 1024 * 1024) { toast('The file is too big (1 MB max)'); return; }
    // The server reads "domain, type" lines and skips the header.
    const text = (await file.text()).replace(/^\uFEFF/, '').replace(/"/g, '');
    document.getElementById('dom-text').value = text.trim();
    toast(`${text.trim().split(/\r?\n/).length - 1} rows loaded. Check them, then click Add & check DNS.`);
  };
  document.getElementById('dom-import').onclick = async (e) => {
    busy(e.target, 'Importing…');
    try { const r = await api('POST', `${API()}/clients/${client.id}/domains/import`); toast(r.added ? `${r.added} domain${r.added === 1 ? '' : 's'} imported and checked` : 'No new domains on the batches'); route(); } catch (ex) { toast(ex.message); route(); }
  };
  const all = document.getElementById('dom-check-all');
  if (all) all.onclick = async () => { busy(all, 'Checking…'); try { await api('POST', `${API()}/clients/${client.id}/domains/check`); toast('DNS rechecked'); } catch (ex) { toast(ex.message); } route(); };
  document.querySelectorAll('[data-dom-cf]').forEach((b) => {
    b.onclick = async () => {
      busy(b, 'Working…');
      try { const r = await api('POST', `${API()}/domains/${b.dataset.domCf}/cloudflare`); if (r && !r.ok) toast(r.error); } catch (ex) { toast(ex.message); }
      route();
    };
  });
  document.querySelectorAll('[data-dom-check]').forEach((b) => {
    b.onclick = async () => { busy(b, 'Checking…'); try { await api('POST', `${API()}/domains/${b.dataset.domCheck}/check`); } catch (ex) { toast(ex.message); } route(); };
  });
  document.querySelectorAll('[data-dom-type]').forEach((s) => {
    s.onchange = async () => {
      s.disabled = true;
      try { await api('PATCH', `${API()}/domains/${s.dataset.domType}`, { inbox_type: s.value || null }); toast('Mailbox type saved, DNS rechecked'); } catch (ex) { toast(ex.message); }
      route();
    };
  });
  document.querySelectorAll('[data-dom-del]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm(`Remove ${b.dataset.domain} from this client's domains?`)) return;
      try { await api('DELETE', `${API()}/domains/${b.dataset.domDel}`); route(); } catch (ex) { toast(ex.message); }
    };
  });
}

// ------------------------------------------------------------------ upload guides

// "How to upload" for the team: the columns, steps and a preview of the
// sample file, with a download. open: shown expanded.
function uploadGuide(kind, open) {
  const sample = (state.samples || {})[kind] || [];
  const g = kind === 'mailboxes' ? {
    title: 'How to upload mailboxes',
    file: '/api/mailboxes-template.csv',
    cols: [
      ['email', 'The mailbox address. Required.'],
      ['password', 'Its password. Required. The client sees it hidden until they click Show.'],
      ['admin', '<strong>yes</strong> for the admin mailbox; leave empty for the others.'],
      ['type', `Mailbox type, e.g. ${(state.admin && state.admin.pricing || []).slice(0, 3).map((p) => esc(p.label)).join(', ') || 'Google Workspace'}. Empty: the type chosen on the upload form, or the batch's.`],
      ['created', 'Date the mailbox was created. Most formats work: 2026-11-01, 01/11/2026, 8-sep-25, 9 oct 26, Sep 8 2025, or an Excel date. Optional.'],
      ['2fa', 'The authenticator setup key for mailboxes with 2-Step Verification: the 32-character key Google shows under "Can\'t scan it?" (spaces are fine), or an otpauth:// link. Not the 6-digit code: that changes every 30 seconds; the portal makes it from the key. Optional; empty keeps any key already attached.'],
    ],
    steps: ['Download the sample CSV and open it in Google Sheets or Excel.', 'Replace the example rows with the client\'s mailboxes: one row per mailbox. Keep the header row.',
      'Save it as CSV (Google Sheets: File → Download → CSV. Excel: Save As → CSV UTF-8).', 'Open the client below, choose the file and click Upload. Their domains are added to Domains automatically.'],
  } : {
    title: 'How to add domains',
    file: '/api/domains-template.csv',
    cols: [['domain', 'The domain, e.g. acmegrowth.com. Required.'], ['type', 'Mailbox type on that domain. Empty: the type chosen on the form, the batch\'s, or detected from DNS.']],
    steps: ['Paste domains (one per line, optionally "domain, type"), or download the sample CSV, fill it in and upload it.',
      'Domains also come in automatically from uploaded mailboxes and from batches.', 'DNS (MX, SPF, DMARC, DKIM) is checked right away and every day.'],
  };
  return `<details class="card upload-guide"${open ? ' open' : ''}>
    <summary><span>${icon('invoices')} <strong>${g.title}</strong></span><span class="muted small">Sample CSV, columns and steps</span></summary>
    <div class="ug-body">
      <ol class="ug-steps">${g.steps.map((x) => `<li>${x}</li>`).join('')}</ol>
      <div class="ug-cols">${g.cols.map(([c, d]) => `<div><span class="mono ug-col">${c}</span><span class="small">${d}</span></div>`).join('')}</div>
      ${sample.length ? `<div class="muted small" style="margin:14px 0 6px">Sample file:</div>
      <div class="table-wrap ug-sample"><table><thead><tr>${sample[0].map((h) => `<th class="mono">${esc(h)}</th>`).join('')}</tr></thead>
        <tbody>${sample.slice(1).map((r) => `<tr>${r.map((v) => `<td class="mono">${v ? esc(v) : '<span class="muted">(empty)</span>'}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : ''}
      <div class="row" style="margin-top:14px"><a class="btn btn-primary" href="${g.file}">${icon('download')} Download sample CSV</a></div>
    </div>
  </details>`;
}

// Settings: Mithmill's Cloudflare account (owner). Clients' domains are added
// there and their nameservers switched to it.
async function cloudflareCard() {
  const box = document.getElementById('cf-card');
  if (!box || !can('settings')) return;
  let cf;
  try { cf = await api('GET', '/api/admin/cloudflare'); } catch (ex) { box.innerHTML = ''; return; }
  box.innerHTML = `<form class="card card-pad" id="cf-form">
    <div class="row" style="justify-content:space-between;align-items:flex-start;margin-bottom:12px">
      <div><h2>Cloudflare</h2><div class="muted small" style="margin-top:4px">Clients' domains are added to this account, and their nameservers are switched to it from their domain host.</div></div>
      ${cf.tokenSet ? '<span class="badge dns-st dns-ok">Connected</span>' : '<span class="badge dns-st dns-warn">Not connected</span>'}</div>
    <div class="grid-2">
      <div class="field"><label for="cf-acc">Account ID</label><input id="cf-acc" name="account_id" class="mono" required value="${esc(cf.accountId)}" placeholder="32 characters">
        <div class="hint">Cloudflare dashboard → your account → Overview (right side) → Account ID.</div></div>
      <div class="field"><label for="cf-token">API token or Global API Key</label><input id="cf-token" name="api_token" type="password" autocomplete="off" placeholder="${cf.tokenSet ? `Saved (${esc(cf.tokenHint)}). Leave empty to keep it` : 'Paste the token'}" ${cf.tokenSet ? '' : 'required'}>
        <div class="hint">My Profile → API Tokens → Create Token → Custom token with: <strong>Zone → Zone → Edit</strong> and <strong>Zone → DNS → Edit</strong>; Account resources: <strong>Include → your account</strong>; Zone resources: <strong>Include → All zones from that account</strong>.</div></div>
    </div>
    <div class="field"><label for="cf-email">Cloudflare login email <span class="muted small">(only if you use the Global API Key)</span></label><input id="cf-email" name="email" type="email" value="${esc(cf.email || '')}" placeholder="Leave empty for an API token">
      <div class="hint">API tokens work on their own. The Global API Key (My Profile → API Tokens → Global API Key → View) also needs the email you log in to Cloudflare with.</div></div>
    <div class="row"><button class="btn btn-primary" type="submit">${cf.tokenSet ? 'Save & test' : 'Connect Cloudflare'}</button>${cf.tokenSet ? '<button class="btn" type="button" id="cf-test">Test connection</button>' : ''}<span class="muted small">The token is checked first, then stored encrypted. It's never shown again.</span></div>
    <div class="error"></div>
  </form>`;
  onSubmit(document.getElementById('cf-form'), async (d) => {
    const r = await api('PUT', '/api/admin/cloudflare', d);
    toast(`Cloudflare connected: ${r.account}`);
    cloudflareCard();
  });
  const t = document.getElementById('cf-test');
  if (t) t.onclick = async () => { try { const r = await api('POST', '/api/admin/cloudflare/test'); toast(`Working: ${r.account}`); } catch (ex) { toast(ex.message); } };
}

// Settings: our Google Workspace reseller platform (owner), used by the
// automatic Workspace setup (beta clients only).
async function gwCard() {
  const box = document.getElementById('gw-card');
  if (!box || !can('settings')) return;
  let g;
  try { g = await api('GET', '/api/admin/gworkspace'); } catch { box.innerHTML = ''; return; }
  box.innerHTML = `<form class="card card-pad" id="gw-form" autocomplete="off">
    <div class="row" style="justify-content:space-between;align-items:flex-start;margin-bottom:12px">
      <div><h2>Google Workspace automation <span class="badge">Beta</span></h2><div class="muted small" style="margin-top:4px">Google Workspace orders from ${g.clients.map((c) => `<strong>${esc(c)}</strong>`).join(', ')} are created automatically on this reseller platform. Everything else (domains, sequencers like PlusVibe) is added by each client on their own portal.</div></div>
      ${g.keySet ? '<span class="badge dns-st dns-ok">Connected</span>' : '<span class="badge dns-st dns-warn">Not connected</span>'}</div>
    <div class="grid-2">
      <div class="field"><label for="gw-url">Reseller platform address</label><input id="gw-url" name="url" type="url" inputmode="url" autocomplete="off" required value="${esc(g.url)}" placeholder="https://api.mithmill.com">
        <div class="hint">The address of your Workspace reseller dashboard (not an email).</div></div>
      <div class="field"><label for="gw-key">Reseller API key</label><input id="gw-key" name="api_key" type="password" autocomplete="new-password" data-lpignore="true" data-1p-ignore placeholder="${g.keySet ? `Saved (${esc(g.keyHint)}). Leave empty to keep it` : 'gwk_…'}" ${g.keySet ? '' : 'required'}>
        <div class="hint">From the reseller dashboard → API clients. Its allowed IPs must include our server's IP (shown after testing).</div></div>
    </div>
    <div class="field"><label for="gw-plan">Plan</label><select id="gw-plan" name="plan">${['business_starter', 'business_standard', 'business_plus'].map((p) => `<option value="${p}" ${g.plan === p ? 'selected' : ''}>${p.replace('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase())}</option>`).join('')}</select></div>
    <div class="note note-info" style="margin-bottom:14px"><div><strong>Whitelist our server first:</strong> on the reseller dashboard, add our server's IP to this API key's allowed IPs.
      <div class="row" style="margin-top:8px"><button class="btn btn-sm" type="button" id="gw-our-ip">Show our server's IP</button><span class="mono" id="gw-our-ip-out"></span></div></div></div>
    <div class="row"><button class="btn btn-primary" type="submit">${g.keySet ? 'Save & test' : 'Connect'}</button>${g.keySet ? '<button class="btn" type="button" id="gw-test">Test connection</button>' : ''}<span class="muted small" id="gw-ip"></span></div>
    <div class="error"></div>
  </form>`;
  const ip = (r) => { document.getElementById('gw-ip').textContent = r.ip ? `The platform sees our server as ${r.ip}: that's the IP to whitelist.` : ''; };
  onSubmit(document.getElementById('gw-form'), async (d) => {
    const r = await api('PUT', '/api/admin/gworkspace', d);
    toast(`Connected${r.name ? `: ${r.name}` : ''}`);
    await gwCard();
    ip(r);
  });
  document.getElementById('gw-our-ip').onclick = async (e) => {
    const out = document.getElementById('gw-our-ip-out');
    e.target.disabled = true;
    out.textContent = 'Looking up…';
    try { const r = await api('GET', '/api/admin/gworkspace/our-ip'); out.textContent = r.ips.join(', '); } catch (ex) { out.textContent = ''; toast(ex.message); }
    e.target.disabled = false;
  };
  const t = document.getElementById('gw-test');
  if (t) t.onclick = async () => { try { const r = await api('POST', '/api/admin/gworkspace/test'); toast(`Working${r.name ? `: ${r.name}` : ''}`); ip(r); } catch (ex) { toast(ex.message); } };
}

const GW_STEP = { create: 'Creating the workspace', users: 'Creating users', dns: 'Setting DNS', admin: 'Verifying in the Admin console', twofa: 'Turning on 2FA', plusvibe: 'Connecting to PlusVibe', dkim: 'Setting up DKIM', verifying: 'Waiting for Google to verify', ready: 'Ready', failed: 'Failed' };
// A table of Workspace setups (order page for admins, dashboard for the client).
function gwSetupsHtml(list, { retry = false } = {}) {
  return `<div class="table-wrap"><table><thead><tr><th>Domain</th><th>Progress</th><th>Mailboxes</th></tr></thead><tbody>
    ${list.map((g) => `<tr><td><span class="mono">${esc(g.domain)}</span>${g.client ? `<div class="small muted">${esc(g.client)}</div>` : ''}${g.source === 'import' ? `<div class="small muted">Imported${g.skip && g.skip.length ? `; skipped: ${esc(g.skip.map((k) => GW_IMPORT_STEPS[k] || k).join(', '))}` : ''}</div>` : ''}</td>
      <td><span class="badge dns-st ${g.step === 'ready' ? 'dns-ok' : g.step === 'failed' ? 'dns-err' : 'dns-warn'}">${GW_STEP[g.step] || esc(g.step)}</span>
        ${retry && g.step === 'failed' ? `<div style="margin:6px 0"><button class="btn btn-sm btn-primary" type="button" data-gw-retry="${g.id}">${icon('refresh')} Retry</button></div>` : ''}
        ${g.error ? `<div class="small access-off">${esc(g.error)}</div>` : g.state && g.step !== 'ready' ? `<div class="small muted">${esc(g.state)}</div>` : ''}
        ${g.dns_done ? `<div class="small muted">DNS: ${esc(g.dns_done)}</div>` : ''}
        ${g.plusvibe_trusted_at ? '<div class="small muted">PlusVibe app trusted</div>' : ''}${g.plusvibe_note ? `<div class="small muted">${esc(g.plusvibe_note)}</div>` : ''}</td>
      <td class="small">${g.users.map((u) => `<div>${u.done ? icon('check') : '<span class="muted">…</span>'} <span class="mono">${esc(u.email)}</span>${u.is_admin ? ' <span class="muted">(admin)</span>' : ''}${u.totp ? ' <span class="badge" title="2-Step Verification on, key saved">2FA</span>' : ''}${u.error ? ` <span class="access-off">${esc(u.error)}</span>` : ''}${u.totp_error ? ` <div class="access-off">2FA: ${esc(u.totp_error)}</div>` : ''}</div>`).join('')}</td>
</tr>
      ${retry && (g.verification_code || g.diag || ['admin', 'verifying', 'failed'].includes(g.step)) ? `<tr><td colspan="3" class="small">
        ${g.verification_code ? `<div>Verification code in DNS: <span class="mono">${esc(g.verification_code)}</span></div>` : ''}
        ${g.diag ? `<details style="margin:4px 0"><summary class="muted">What was on screen when it stopped</summary><div class="mono" style="white-space:pre-wrap;font-size:11px">${esc([g.diag.url, g.diag.title, (g.diag.headings || []).join(' · '), `Buttons: ${(g.diag.buttons || []).join(' · ')}`, g.diag.text,
          ...(g.diag.trail || []).map((t) => `→ ${t.what} | ${t.url} | ${(t.h || []).join(' · ')}`)].filter(Boolean).join('\n'))}</div>${g.diag.shot ? `<img alt="Last screen" style="max-width:100%;margin-top:6px;border:1px solid var(--border-soft);border-radius:8px" src="data:image/jpeg;base64,${g.diag.shot}">` : ''}</details>` : ''}
        ${g.step !== 'ready' && ['admin', 'verifying', 'failed'].includes(g.step) ? `<form class="row gw-code" data-id="${g.id}" style="gap:6px;margin-top:6px;flex-wrap:wrap"><input name="code" placeholder="google-site-verification=…" title="The code from the Admin console" style="flex:1;min-width:180px" required><button class="btn btn-sm">Add code to DNS</button></form>` : ''}
      </td></tr>` : ''}`).join('')}
    </tbody></table></div>`;
}
// Settings: an existing Workspace (created elsewhere, or the client's own
// tenant). Its users come from a CSV; the steps still to do run in its Admin
// console signed in as the admin (no reseller platform).
const GW_IMPORT_STEPS = { users: 'create the users', dns: 'DNS (MX, SPF, DMARC)', verify: 'domain verification', twofa: '2FA', twofa_users: '2FA for the users (admin only)', sequencer: 'sequencer connection', dkim: 'DKIM' };
// Its own admin page: import an existing Google Workspace and watch its setup.
function adminWorkspaces() {
  shell(ADMIN_TABS, '#/admin/workspaces', `
    <div class="page-head"><div><h1>Workspaces</h1><p class="muted">Import an existing Google Workspace and track its setup.</p></div></div>
    <div class="stack"><div id="gw-import"></div></div>`);
  gwImportCard();
}
async function gwImportCard() {
  const box = document.getElementById('gw-import');
  if (!box || !can('settings')) return;
  let clients;
  try { clients = await api('GET', '/api/admin/gw-import/clients'); } catch { box.innerHTML = ''; return; }
  const template = 'email,first_name,last_name,password,admin,2fa_key\njohn@example.com,John,Smith,Str0ngPass!1,yes,\njane@example.com,Jane,Doe,Str0ngPass!2,,\n';
  const steps = [
    ['users', 'Create the users', 'Only the admin exists: add the other users in the Admin console'],
    ['dns', 'DNS', 'MX, SPF and DMARC in Cloudflare'],
    ['verify', 'Domain verification', 'Code from the Admin console, added to DNS, then verified'],
    ['twofa', '2FA', 'Authenticator on each mailbox, key saved in the portal'],
    ['sequencer', 'Sequencer connection', "Trust PlusVibe in the Admin console and connect each mailbox to the client's PlusVibe"],
    ['dkim', 'DKIM', 'Generate the key, add it to DNS, start authentication'],
  ];
  box.innerHTML = `<form class="card card-pad" id="gwi-form" autocomplete="off">
    <h2>Import an existing Workspace <span class="badge">Beta</span></h2>
    <div class="muted small" style="margin:4px 0 14px">For a Workspace that's already created (on another platform, or the client's own tenant). Upload its users, mark the admin, and tick what's still to do: the rest runs in its Google Admin console, signed in as the admin. The reseller platform isn't used.</div>
    <div class="grid-2">
      <div class="field"><label for="gwi-client">Client</label><select id="gwi-client" name="user_id" required><option value="">Choose…</option>${clients.map((c) => `<option value="${c.id}">${esc(c.company || c.name || c.email)}${c.company && c.email ? ` (${esc(c.email)})` : ''}</option>`).join('')}</select>
        <div class="hint">The mailboxes go to this client's Mailboxes page; DNS uses their domains on our Cloudflare, and the sequencer is their own PlusVibe.</div></div>
      <div class="field"><label for="gwi-file">Users CSV</label><input id="gwi-file" type="file" accept=".csv,text/csv,text/plain" required>
        <div class="hint">Columns: <span class="mono">email, first_name, last_name, password, admin</span> (yes for the admin, one per domain), and optionally <span class="mono">2fa_key</span>. <a href="data:text/csv;charset=utf-8,${encodeURIComponent(template)}" download="workspace-users.csv">Download a template</a></div></div>
    </div>
    <div class="field"><label>What's still to do?</label>
      <div class="row" style="gap:6px;margin-bottom:8px;flex-wrap:wrap">
        <button class="btn btn-sm" type="button" data-gwi-preset="users,dns,verify,twofa,sequencer,dkim">Only the admin is created</button>
        <button class="btn btn-sm" type="button" data-gwi-preset="dns,verify,twofa,sequencer,dkim">Users created, nothing else</button>
        <button class="btn btn-sm" type="button" data-gwi-preset="sequencer">All set up, only the sequencer is pending</button>
      </div>
      <div class="gw-steps">${steps.map(([k, t, h]) => `<label class="check-row"><input type="checkbox" name="pending" value="${k}" checked> <span><strong>${t}</strong> <span class="muted small">${h}</span></span></label>`).join('')}</div></div>
    <div class="row"><button class="btn btn-primary" type="submit">Start setup</button><span class="muted small" id="gwi-out"></span></div>
    <div class="error"></div>
  </form>
  <div class="card card-pad" id="gwi-list" hidden></div>`;
  const form = document.getElementById('gwi-form');
  form.querySelectorAll('[data-gwi-preset]').forEach((b) => {
    b.onclick = () => { const on = b.dataset.gwiPreset.split(','); form.querySelectorAll('input[name=pending]').forEach((c) => { c.checked = on.includes(c.value); }); };
  });
  form.onsubmit = async (e) => {
    e.preventDefault();
    const err = form.querySelector('.error');
    err.textContent = '';
    const file = document.getElementById('gwi-file').files[0];
    if (!file) { err.textContent = 'Choose the CSV'; return; }
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const csv = await file.text();
      const pending = [...form.querySelectorAll('input[name=pending]:checked')].map((c) => c.value);
      const r = await api('POST', '/api/admin/gw-import', { user_id: form.user_id.value, csv, pending });
      toast(`Started: ${r.domains.length} domain${r.domains.length === 1 ? '' : 's'}, ${r.users} users`);
      document.getElementById('gwi-file').value = '';
      await gwImportList();
    } catch (ex) { err.textContent = ex.message; }
    btn.disabled = false;
  };
  await gwImportList();
}
async function gwImportList() {
  const box = document.getElementById('gwi-list');
  if (!box) return;
  let list;
  try { list = await api('GET', '/api/admin/gw-setups?source=import'); } catch { return; }
  box.hidden = !list.length;
  if (!list.length) { box.innerHTML = ''; return; }
  box.innerHTML = `<h3>Imported Workspaces</h3>${gwSetupsHtml(list, { retry: true })}`;
  box.querySelectorAll('.gw-code').forEach((f) => {
    f.onsubmit = async (e) => {
      e.preventDefault();
      e.stopPropagation();
      try { await api('POST', `/api/admin/gw-setups/${f.dataset.id}/code`, { code: f.code.value.trim() }); toast('Added to DNS. Waiting for Google'); gwImportList(); } catch (ex) { toast(ex.message); }
    };
  });
  box.querySelectorAll('[data-gw-retry]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try { await api('POST', `/api/admin/gw-setups/${b.dataset.gwRetry}/retry`); toast('Retrying'); setTimeout(gwImportList, 3000); } catch (ex) { toast(ex.message); b.disabled = false; }
    };
  });
}

async function gwOrderBox(box) {
  let list;
  try { list = await api('GET', `/api/admin/gw-setups?order_id=${box.dataset.order}`); } catch { return; }
  if (!list.length) { box.innerHTML = ''; return; }
  box.innerHTML = `<h3>Automatic Workspace setup</h3>${gwSetupsHtml(list, { retry: true })}`;
  box.querySelectorAll('.gw-code').forEach((f) => {
    f.onsubmit = async (e) => {
      e.preventDefault();
      try { await api('POST', `/api/admin/gw-setups/${f.dataset.id}/code`, { code: f.code.value.trim() }); toast('Added to DNS. Waiting for Google'); gwOrderBox(box); } catch (ex) { toast(ex.message); }
    };
  });
  box.querySelectorAll('[data-gw-retry]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try { await api('POST', `/api/admin/gw-setups/${b.dataset.gwRetry}/retry`); toast('Retrying'); setTimeout(() => gwOrderBox(box), 3000); } catch (ex) { toast(ex.message); b.disabled = false; }
    };
  });
}

// Owner: the client's recent sequencer connections, with what was on screen
// when one failed (for fixing a sign-in step).
async function connectionLog(clientId) {
  const box = document.getElementById('conn-log');
  if (!box) return;
  let jobs;
  try { ({ jobs } = await api('GET', `/api/admin/clients/${clientId}/connect-jobs`)); } catch { return; }
  if (!jobs.length) return;
  box.innerHTML = `<div class="card"><div class="card-head"><div><h2>Sequencer connection log</h2><div class="muted small">The client's recent connections. Failed ones show the step and what was on screen.</div></div></div>
    <div class="table-wrap"><table><thead><tr><th>When</th><th>Mailbox</th><th>Sequencer</th><th>Result</th></tr></thead><tbody>
    ${jobs.map((j) => `<tr><td class="small nowrap">${fmtWhen(j.created_at)}</td><td class="mono small">${esc(j.email)}</td><td>${esc(j.sequencer)}</td>
      <td><span class="conn-chip conn-${j.status === 'done' ? 'connected' : j.status}">${j.status === 'done' ? 'Connected' : CONN_LABEL[j.status] || j.status}</span>
        ${j.step ? `<span class="muted small"> · ${esc(j.step)}</span>` : ''}${j.error ? `<div class="small ${j.status === 'failed' ? 'access-off' : 'muted'}">${esc(j.error)}</div>` : ''}
        ${j.diag ? `<details class="small"><summary>On screen</summary><div class="mono" style="white-space:pre-wrap;font-size:11px">${esc([
          `URL: ${j.diag.url || ''}`, `Title: ${j.diag.title || ''}`, `Headings: ${(j.diag.headings || []).join(' | ')}`,
          `Buttons: ${(j.diag.buttons || []).join(' | ')}`, `Inputs: ${(j.diag.inputs || []).join(' | ')}`, `Text: ${j.diag.text || ''}`].join('\n'))}</div></details>` : ''}</td></tr>`).join('')}
    </tbody></table></div></div>`;
}

// "Send invite" for a reseller's client (reseller's Clients page and the
// owner's reseller page): emails the invite in the reseller's brand.
function wireClientInvites() {
  document.querySelectorAll('[data-rc-invite]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        const r = await api('POST', `${isReseller() ? '/api/reseller' : '/api/admin'}/clients/${b.dataset.rcInvite}/invite`);
        if (r.emailed) toast(`${r.reset ? 'Password link' : 'Invite'} emailed to ${b.dataset.email}`);
        else prompt(`Email isn't set up, so send this link to ${b.dataset.email} yourself:`, r.link);
        route();
      } catch (ex) { toast(ex.message); b.disabled = false; }
    };
  });
}


// ------------------------------------------------------------------ motion
// The premium feel: a ripple where a button is pressed, pages that ease in on
// navigation, and headline numbers that count up. All of it is skipped when
// the person's system asks for reduced motion.
const reduceMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

document.addEventListener('pointerdown', (e) => {
  const el = e.target.closest('.btn, .type, .sb-nav a, .icon-btn, .tab, .chip-btn');
  if (!el || el.disabled || reduceMotion()) return;
  const r = el.getBoundingClientRect();
  const size = Math.max(r.width, r.height) * 2.2;
  const dot = document.createElement('span');
  dot.className = 'ripple';
  dot.style.cssText = `width:${size}px;height:${size}px;left:${e.clientX - r.left - size / 2}px;top:${e.clientY - r.top - size / 2}px`;
  el.appendChild(dot);
  dot.addEventListener('animationend', () => dot.remove());
}, { passive: true });

let enterTimer = null;
function pageEnter() {
  if (reduceMotion()) return;
  document.body.dataset.enter = '1';
  clearTimeout(enterTimer);
  enterTimer = setTimeout(() => { delete document.body.dataset.enter; }, 900);
}

// "$1,234.50", "286", "12%": counts from 0 to the value, keeping its format.
function countUp(el) {
  const text = el.textContent.trim();
  const m = text.match(/^([^\d-]*)(-?[\d,]+(?:\.\d+)?)(.*)$/);
  if (!m) return;
  const target = Number(m[2].replace(/,/g, ''));
  if (!Number.isFinite(target) || target === 0) return;
  const decimals = (m[2].split('.')[1] || '').length;
  const fmt = (n) => m[1] + n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) + m[3];
  const t0 = performance.now();
  const dur = 900;
  const tick = (t) => {
    const k = Math.min(1, (t - t0) / dur);
    const e = 1 - Math.pow(1 - k, 4);
    el.textContent = fmt(target * e);
    if (k < 1) requestAnimationFrame(tick); else el.textContent = text;
  };
  requestAnimationFrame(tick);
}
new MutationObserver(() => {
  if (!document.body.dataset.enter) return;
  document.querySelectorAll('.wv:not([data-counted]), .stat .value:not([data-counted])').forEach((el) => { el.dataset.counted = '1'; countUp(el); });
}).observe(document.getElementById('app'), { childList: true, subtree: true });
pageEnter();

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-copy-ns]');
  if (!b) return;
  navigator.clipboard.writeText(b.dataset.copyNs).then(() => { toast(`${b.dataset.copyWhat || 'Nameserver'} copied`); b.classList.add('copied'); setTimeout(() => b.classList.remove('copied'), 1200); }).catch(() => toast(b.dataset.copyNs));
});

document.addEventListener('click', (e) => {
  document.querySelectorAll('details.menu[open]').forEach((m) => { if (!m.contains(e.target) || e.target.closest('.menu-item')) m.open = false; });
});
// Menus open as a floating panel (fixed, so table scroll areas don't clip them).
document.addEventListener('toggle', (e) => {
  const m = e.target;
  if (!(m instanceof HTMLDetailsElement) || !m.classList.contains('menu') || !m.open) return;
  document.querySelectorAll('details.menu[open]').forEach((x) => { if (x !== m) x.open = false; });
  const pop = m.querySelector('.menu-pop');
  const r = m.querySelector('summary').getBoundingClientRect();
  pop.style.top = `${r.bottom + 6}px`;
  pop.style.left = '';
  pop.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
  const ph = pop.offsetHeight;
  if (r.bottom + 6 + ph > window.innerHeight - 8) pop.style.top = `${Math.max(8, r.top - ph - 6)}px`;
}, true);
window.addEventListener('scroll', () => document.querySelectorAll('details.menu[open]').forEach((x) => { x.open = false; }), { passive: true });

document.addEventListener('change', (e) => {
  const sel = e.target.closest('.unit-pick select[data-f=unit]');
  if (!sel) return;
  const on = sel.value === 'domain';
  sel.parentElement.querySelectorAll('input, span').forEach((x) => { x.hidden = !on; });
});

// ------------------------------------------------------------------ affiliates

const AFF_TABS = [['#/affiliate', 'Home'], ['#/affiliate/clients', 'My clients'], ['#/affiliate/earnings', 'Earnings'], ['#/affiliate/payouts', 'Payouts'], ['#/affiliate/refer', 'Refer a client']];
const AFF_STATUS = { pending: ['b-pending', 'On hold'], available: ['b-active', 'Available'], paid: ['b-paid', 'Paid out'] };
const affStatus = (s) => `<span class="badge ${(AFF_STATUS[s] || ['', s])[0]}">${esc((AFF_STATUS[s] || ['', s])[1])}</span>`;
const CLIENT_STATE = { live: ['b-active', 'Live'], cancelled: ['b-cancelled', 'Cancelled'], new: ['b-pending', 'Not started'] };
const clientState = (s) => `<span class="badge ${CLIENT_STATE[s][0]}">${CLIENT_STATE[s][1]}</span>`;
const pctText = (n) => `${Number(n).toLocaleString('en-US', { maximumFractionDigits: 3 })}%`;
const durationText = (d, m) => (d === 'months' ? `First ${m} month${m === 1 ? '' : 's'} of each client` : d === 'first' ? 'First paid invoice of each client' : 'For as long as the client pays');
const signed = (n) => `<span class="${n < 0 ? 'neg' : ''}">${n < 0 ? '−' : ''}${money(Math.abs(n))}</span>`;

function affTiles(t, holdDays) {
  const tile = (label, value, sub, strong) => `<div class="pay-tile${strong ? ' strong' : ''}"><div class="kpi-label">${label}</div><div class="kpi-value">${signed(value)}</div><div class="kpi-sub">${sub}</div></div>`;
  return `<div class="pay-tiles">
    ${tile('This month', t.month, 'Commission earned this month')}
    ${tile('On hold', t.pending, holdDays ? `Available ${holdDays} days after the invoice is paid` : 'Nothing is held')}
    ${tile(isOwner() ? 'Owed now' : 'Available', t.available, isOwner() ? 'Ready to pay out' : 'Ready for your next payout', true)}
    ${tile('Paid out', t.paid, 'All payouts so far')}
  </div>`;
}

function ledgerTable(rows, { owner = false, compact = false } = {}) {
  if (!rows.length) return `<div class="empty">No commission yet. It appears here when ${owner ? 'their' : 'your'} clients pay an invoice.</div>`;
  if (compact) {
    return `<div class="table-wrap"><table><tbody>${rows.map((l) => `<tr>
      <td><strong>${esc(l.client || l.note)}</strong><div class="muted small">${fmtDate(l.earned_at)}${l.client ? ` · ${esc(l.note)}` : ''}</div></td>
      <td class="num"><strong>${signed(l.amount)}</strong></td><td>${affStatus(l.status)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  return `<div class="table-wrap"><table>
    <thead><tr><th>Date</th><th>Client</th><th>What</th><th class="num">Invoice</th><th class="num">Rate</th><th class="num">Commission</th><th>Status</th>${owner ? '<th></th>' : ''}</tr></thead>
    <tbody>${rows.map((l) => `<tr>
      <td>${fmtDate(l.earned_at)}</td>
      <td>${l.client ? esc(l.client) : '<span class="muted">—</span>'}</td>
      <td>${esc(l.note)}${l.kind === 'manual' ? ` <span class="badge b-in_progress">${l.amount < 0 ? 'Deduction' : 'Bonus'}</span>` : ''}${owner && l.invoice_id ? ` <a class="small" href="#/admin/invoice/${l.invoice_id}">View</a>` : ''}</td>
      <td class="num">${l.kind === 'manual' ? '<span class="muted">—</span>' : money(l.base)}</td>
      <td class="num">${l.kind === 'manual' ? '<span class="muted">—</span>' : pctText(l.rate)}</td>
      <td class="num"><strong>${signed(l.amount)}</strong></td>
      <td>${affStatus(l.status)}${l.status === 'pending' ? `<div class="muted small">from ${fmtDate(l.available_at)}</div>` : ''}</td>
      ${owner ? `<td>${l.kind === 'manual' && l.status !== 'paid' ? `<button class="btn btn-sm btn-ghost" data-del-adj="${l.id}" title="Remove">${icon('close')}</button>` : ''}</td>` : ''}
    </tr>`).join('')}</tbody></table></div>`;
}

function payoutsTable(rows, { owner = false } = {}) {
  if (!rows.length) return '<div class="empty">No payouts yet.</div>';
  return `<div class="table-wrap"><table>
    <thead><tr><th>Paid on</th><th>Method</th><th>Reference</th><th>Note</th><th class="num">Amount</th>${owner ? '<th></th>' : ''}</tr></thead>
    <tbody>${rows.map((p) => `<tr><td>${fmtDate(String(p.paid_on).slice(0, 10))}</td><td>${esc(p.method) || '<span class="muted">—</span>'}</td>
      <td>${esc(p.reference) || '<span class="muted">—</span>'}</td><td>${esc(p.note) || '<span class="muted">—</span>'}</td><td class="num"><strong>${money(p.amount)}</strong></td>
      ${owner ? `<td><button class="btn btn-sm btn-ghost" data-del-payout="${p.id}" title="Delete this payout (its commission becomes owed again)">${icon('close')}</button></td>` : ''}</tr>`).join('')}</tbody></table></div>`;
}

function copyRow(id, value) {
  return `<div class="row" style="flex-wrap:nowrap"><input readonly id="${id}" value="${esc(value)}"><button type="button" class="btn btn-sm" data-copy-input="${id}">${icon('copy')}Copy</button></div>`;
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy-input]');
  if (!b) return;
  const input = document.getElementById(b.dataset.copyInput);
  try { await navigator.clipboard.writeText(input.value); toast('Copied'); } catch { input.select(); }
});

// Affiliate dropdown for the client forms (owner only).
function affiliateField(value) {
  const list = (state.admin && state.admin.affiliates) || [];
  if (!isOwner() || !list.length) return '';
  return `<div class="field"><label>Affiliate <span class="muted small">(owner only)</span></label>
    <select name="affiliate_id"><option value="">None</option>${list.map((a) => `<option value="${a.id}" ${Number(value) === a.id ? 'selected' : ''}>${esc(a.name)}${a.active ? '' : ' (paused)'}</option>`).join('')}</select>
    <div class="hint">They earn their commission on this client's paid invoices from now on.</div></div>`;
}
const affiliateName = (id) => ((state.admin && state.admin.affiliates) || []).find((a) => a.id === id)?.name;

function rateSummary(a, pricing) {
  const types = Object.entries(a.type_rates || {});
  const label = (k) => ((pricing || []).find((p) => p.inbox_type === k) || { label: k }).label;
  return `${pctText(a.default_rate)}${types.length ? `<div class="muted small">${types.map(([k, v]) => `${esc(label(k))} ${pctText(v)}`).join(' · ')}</div>` : ''}`;
}

// ---- owner: list
function renderAffiliates({ affiliates: list, referrals, holdDays }) {
  const sum = (k) => list.reduce((t, a) => t + Number(a[k] || 0), 0);
  const fresh = referrals.filter((r) => r.status === 'new');
  shell(ADMIN_TABS, '#/admin/affiliates', `
    <div class="page-head"><div><h1>Affiliates</h1><p class="muted">People who earn a % of what the clients they bring pay you. Only you see this page.</p></div>
      <div class="row"><button class="btn btn-primary" id="af-new">${icon('plus')}Invite affiliate</button></div></div>
    <div class="stack">
      <div class="card card-pad"><div class="pay-tiles">
        <div class="pay-tile"><div class="kpi-label">Affiliates</div><div class="kpi-value">${list.length}</div><div class="kpi-sub">${list.filter((a) => a.active).length} active</div></div>
        <div class="pay-tile strong"><div class="kpi-label">Owed now</div><div class="kpi-value">${signed(sum('available'))}</div><div class="kpi-sub">Ready to pay out</div></div>
        <div class="pay-tile"><div class="kpi-label">On hold</div><div class="kpi-value">${signed(sum('pending'))}</div><div class="kpi-sub">${holdDays}-day hold after payment</div></div>
        <div class="pay-tile"><div class="kpi-label">Paid out</div><div class="kpi-value">${money(sum('paid'))}</div><div class="kpi-sub">All time</div></div>
      </div></div>

      ${referrals.length ? `<div class="card"><div class="card-head"><div><h2>Referral requests</h2><div class="muted small">From affiliates' referral links and their "Refer a client" form. Accepting adds the person as a client linked to that affiliate.</div></div>${fresh.length ? `<span class="badge b-in_progress">${fresh.length} new</span>` : ''}</div>
        <div class="table-wrap"><table><thead><tr><th>Person</th><th>Affiliate</th><th>Message</th><th>Received</th><th></th></tr></thead><tbody>
        ${referrals.map((r) => `<tr>
          <td>${personAvatar(r.name || r.company, r.email)}<div style="display:inline-block;vertical-align:middle"><strong>${esc(r.company || r.name)}</strong><div class="muted small">${esc(r.company && r.name ? `${r.name} · ` : '')}${esc(r.email)}</div>
            ${r.existing_id ? `<div class="small ${r.existing_role === 'client' ? 'muted' : 'neg'}">${r.existing_role === 'client' ? 'Already a client: accepting links them' : `This email belongs to a ${esc(r.existing_role)}`}</div>` : ''}</div></td>
          <td>${esc(r.affiliate_name)}<div class="muted small">${r.source === 'link' ? 'Referral link' : 'Referred in portal'}</div></td>
          <td class="small">${esc(r.message) || '<span class="muted">—</span>'}</td>
          <td>${fmtDate(r.created_at)}</td>
          <td>${r.status === 'new' ? `<div class="row" style="flex-wrap:nowrap;gap:6px"><button class="btn btn-sm btn-primary" data-ref-accept="${r.id}" data-email="${esc(r.email)}">Accept &amp; invite</button><button class="btn btn-sm" data-ref-decline="${r.id}">Decline</button></div>`
            : `<span class="badge ${r.status === 'accepted' ? 'b-active' : 'b-cancelled'}">${r.status === 'accepted' ? 'Accepted' : 'Declined'}</span>`}</td>
        </tr>`).join('')}</tbody></table></div></div>` : ''}

      <div class="card"><div class="card-head"><h2>All affiliates</h2><span class="muted small">${list.length} total</span></div>
        ${list.length ? `<div class="table-wrap"><table><thead><tr><th>Affiliate</th><th>Commission</th><th>Earns</th><th class="num">Clients</th><th class="num">Earned</th><th class="num">Owed now</th><th>Status</th><th></th></tr></thead><tbody>
        ${list.map((a) => `<tr>
          <td><a href="#/admin/affiliates/${a.user_id}" class="row" style="flex-wrap:nowrap;gap:10px;color:inherit">${personAvatar(a.name, a.email)}<span><strong>${esc(a.name || a.email)}</strong><div class="muted small">${esc(a.email)}</div></span></a></td>
          <td>${rateSummary(a, state.admin && state.admin.pricing)}</td>
          <td class="small">${esc(durationText(a.duration, a.duration_months))}</td>
          <td class="num">${a.clients}</td><td class="num">${signed(a.earned)}</td><td class="num"><strong>${signed(a.available)}</strong></td>
          <td>${!a.active ? '<span class="badge b-cancelled">Paused</span>' : a.password_set ? '<span class="badge b-active">Active</span>' : '<span class="badge b-pending">Invited</span>'}</td>
          <td><div class="row" style="flex-wrap:nowrap;gap:6px"><a class="btn btn-sm" href="#/admin/affiliates/${a.user_id}">Open</a>${a.password_set ? watchBtn(a.user_id) : ''}</div></td>
        </tr>`).join('')}</tbody></table></div>` : `<div class="empty">No affiliates yet. Invite one to give them a referral link and a commission %.</div>`}
      </div>

      <form class="card card-pad" id="af-settings">
        <h2 style="margin-bottom:6px">Hold period</h2>
        <p class="muted small" style="margin:0 0 12px">New commission waits this many days after the invoice is paid before it can be paid out, in case of a refund. Changing it applies to new commission only.</p>
        <div class="row"><div class="field" style="margin:0;width:140px"><input type="number" name="hold_days" min="0" max="120" step="1" value="${holdDays}" aria-label="Hold period in days"></div><span class="muted">days</span><button class="btn btn-sm" type="submit">Save</button></div>
        <div class="error"></div>
      </form>
    </div>`);

  document.getElementById('af-new').onclick = () => openAffiliateInvite();
  onSubmit(document.getElementById('af-settings'), async (d) => {
    await api('PUT', '/api/admin/affiliates/settings', { hold_days: Number(d.hold_days) });
    toast('Hold period saved');
    route();
  });
  document.querySelectorAll('[data-ref-accept]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        const r = await api('POST', `/api/admin/referrals/${b.dataset.refAccept}/accept`);
        if (!r.joined) {
          const inv = await api('POST', '/api/admin/invites', { email: r.email });
          toast(inv.emailed ? `Client added and invited (${r.email})` : 'Client added. Email isn\'t set up, so send them the invite from Clients & invites.');
        } else toast('Linked to the affiliate');
        route();
      } catch (ex) { b.disabled = false; toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-ref-decline]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('Decline this referral request? Nothing is sent to the person.')) return;
      try { await api('POST', `/api/admin/referrals/${b.dataset.refDecline}/decline`); toast('Declined'); route(); } catch (ex) { toast(ex.message); }
    };
  });
}

function durationFields(a = {}) {
  const d = a.duration || 'lifetime';
  return `<div class="grid-2">
    <div class="field"><label>Earns commission</label><select name="duration" data-duration>
      <option value="lifetime" ${d === 'lifetime' ? 'selected' : ''}>For as long as the client pays</option>
      <option value="months" ${d === 'months' ? 'selected' : ''}>For the first months of each client</option>
      <option value="first" ${d === 'first' ? 'selected' : ''}>On the first paid invoice only</option></select></div>
    <div class="field" data-months ${d === 'months' ? '' : 'hidden'}><label>Number of months</label><input type="number" name="duration_months" min="1" max="120" step="1" value="${a.duration_months || 12}"></div>
  </div>`;
}
function wireDuration(root) {
  const sel = root.querySelector('[data-duration]');
  const months = root.querySelector('[data-months]');
  sel.onchange = () => { months.hidden = sel.value !== 'months'; };
}

function openAffiliateInvite() {
  const dlg = modalShell('Invite an affiliate', `
    <div class="grid-2">
      <div class="field"><label for="af-email">Email</label><input id="af-email" name="email" type="email" required></div>
      <div class="field"><label for="af-name">Name</label><input id="af-name" name="name" required></div>
    </div>
    <div class="field"><label for="af-rate">Commission %</label><input id="af-rate" name="default_rate" type="number" min="0" max="100" step="0.01" value="10" required>
      <div class="hint">Of what their clients pay (after any discount). You can set a different % per mailbox type or per client on their page.</div></div>
    ${durationFields()}
    <label class="sep-toggle"><span class="switch"><input type="checkbox" name="notify_commission" checked><span></span></span>
      <span><strong>Email them on each commission</strong><span class="muted small">A short email each time a client of theirs pays. They also get a monthly statement.</span></span></label>
    <div class="row"><button class="btn btn-primary" type="submit">${icon('send')}Send invite</button><button class="btn" type="button" data-close2>Cancel</button></div>`);
  dlg.querySelector('[data-close2]').onclick = () => dlg.close();
  wireDuration(dlg);
  onSubmit(dlg.querySelector('form'), async (d) => {
    const r = await api('POST', '/api/admin/affiliates', {
      ...d, default_rate: Number(d.default_rate), duration_months: Number(d.duration_months), notify_commission: d.notify_commission === 'on',
    });
    dlg.close();
    toast(r.emailed ? `Invite sent to ${d.email}` : 'Affiliate added. Email isn\'t set up: copy the invite link from their page.');
    state.affInviteLink = r.emailed ? null : r.link;
    go(`#/admin/affiliates/${r.id}`);
  });
}

// ---- owner: one affiliate
function renderAffiliateDetail({ affiliate: a, totals, clients, ledger, payouts, referrals, pricing, candidates, holdDays }) {
  const linked = new Set(clients.map((c) => c.id));
  const free = candidates.filter((c) => !linked.has(c.id));
  shell(ADMIN_TABS, '#/admin/affiliates', `
    <div class="page-head"><div><p class="small" style="margin:0 0 4px"><a href="#/admin/affiliates">← Affiliates</a></p>
      <h1>${esc(a.name || a.email)}</h1><p class="muted">${esc(a.email)} · ${!a.active ? '<span class="badge b-cancelled">Paused</span>' : a.password_set ? '<span class="badge b-active">Active</span>' : '<span class="badge b-pending">Invited, not joined yet</span>'}</p></div>
      <div class="row"><button class="btn btn-primary" id="af-pay" ${totals.available > 0 ? '' : 'disabled title="Nothing is owed right now"'}>${icon('billing')}Record payout</button>
        ${a.password_set ? watchBtn(a.user_id) : ''}
        ${moreMenu(`<button type="button" class="menu-item" id="af-invite">${icon('send')}${a.password_set ? 'Send password reset link' : 'Resend invite'}</button>
          <button type="button" class="menu-item" id="af-adj">${icon('plus')}Add bonus or deduction</button>
          <button type="button" class="menu-item" id="af-toggle">${icon(a.active ? 'pause' : 'check')}${a.active ? 'Pause (no new commission)' : 'Resume'}</button>
          <div class="menu-sep"></div><button type="button" class="menu-item menu-danger" id="af-remove">${icon('close')}Remove affiliate</button>`)}</div></div>
    <div class="stack">
      ${state.affInviteLink ? `<div class="note"><span class="note-icon">${icon('link')}</span><div style="flex:1;min-width:0"><strong>Invite link</strong> (email isn't set up, share it yourself)${copyRow('af-inv-link', state.affInviteLink)}</div></div>` : ''}
      ${!a.active ? `<div class="note"><span class="note-icon">${icon('pause')}</span><div>Paused: their clients' new payments don't earn commission. What they already earned stays, and you can still pay it out.</div></div>` : ''}
      <div class="card card-pad">${affTiles(totals, holdDays)}</div>

      <div class="charts">
        <form class="card card-pad" id="af-terms">
          <h2 style="margin-bottom:12px">Commission</h2>
          <div class="grid-2">
            <div class="field"><label>Name</label><input name="name" value="${esc(a.name)}"></div>
            <div class="field"><label>Default %</label><input name="default_rate" type="number" min="0" max="100" step="0.01" value="${Number(a.default_rate)}" required></div>
          </div>
          <div class="field"><label>% per mailbox type <span class="muted small">(optional, blank uses the default)</span></label>
            <div class="grid-2">${pricing.map((p) => `<div class="af-type"><span class="small">${esc(p.label)}</span><input type="number" min="0" max="100" step="0.01" data-type-rate="${esc(p.inbox_type)}" placeholder="${Number(a.default_rate)}" value="${(a.type_rates || {})[p.inbox_type] ?? ''}" aria-label="${esc(p.label)} %"></div>`).join('')}</div></div>
          ${durationFields(a)}
          <label class="sep-toggle"><span class="switch"><input type="checkbox" name="notify_commission" ${a.notify_commission ? 'checked' : ''}><span></span></span>
            <span><strong>Email them on each commission</strong><span class="muted small">The monthly statement is always sent.</span></span></label>
          <div class="field"><label>Private note <span class="muted small">(only you see it)</span></label><textarea name="note" style="min-height:60px">${esc(a.note)}</textarea></div>
          <p class="muted small">Rate changes apply to new commission only. What's already earned keeps its %.</p>
          <div class="row"><button class="btn btn-primary" type="submit">Save</button></div>
          <div class="error"></div>
        </form>
        <div class="stack" style="align-self:start">
          <div class="card card-pad"><h2 style="margin-bottom:6px">Referral link</h2>
            <p class="muted small" style="margin:0 0 10px">People who open it can request access. You get the request under Referral requests.</p>${copyRow('af-link', a.link)}</div>
          <div class="card card-pad"><h2 style="margin-bottom:6px">Payout details</h2>
            ${a.payout_details || a.payout_method ? `<div class="small"><strong>${esc(a.payout_method || 'Details')}</strong></div><pre class="af-details">${esc(a.payout_details)}</pre>` : '<p class="muted small" style="margin:0">They haven\'t added how they want to be paid yet. They do it in their portal under Payouts.</p>'}</div>
        </div>
      </div>

      <div class="card"><div class="card-head"><div><h2>Clients</h2><div class="muted small">Their paid invoices earn this affiliate commission. Unlinking stops new commission; earned commission stays.</div></div><span class="muted small">${clients.length} linked</span></div>
        <form class="af-link-form" id="af-link">
          <div class="field" style="flex:2;min-width:220px"><label>Client</label><select name="client_id" id="af-client" required><option value="">Choose a client…</option>
            ${free.map((c) => `<option value="${c.id}" data-name="${esc(c.company || c.name || c.email)}" data-email="${esc(c.email)}" data-extra="${esc(`${c.name} ${c.company}`)}">${esc(c.company || c.name || c.email)}${c.affiliate_name ? ` (now: ${esc(c.affiliate_name)})` : ''}</option>`).join('')}</select></div>
          <div class="field"><label>Earns from <span class="muted small">(optional)</span></label><input type="date" name="since" title="Leave blank to start from the next paid invoice. Pick an earlier date to also count invoices paid since then."></div>
          <div class="field" style="width:130px"><label>Own % <span class="muted small">(optional)</span></label><input type="number" name="rate" min="0" max="100" step="0.01" placeholder="${Number(a.default_rate)}"></div>
          <div class="field"><label>&nbsp;</label><button class="btn btn-primary" type="submit">Link client</button></div>
          <div class="error" style="flex-basis:100%"></div>
        </form>
        ${clients.length ? `<div class="table-wrap"><table><thead><tr><th>Client</th><th>Linked since</th><th>Their %</th><th>Status</th><th class="num">Active mailboxes</th><th class="num">Earned</th><th></th></tr></thead><tbody>
          ${clients.map((c) => `<tr><td>${clientCell(c)}</td><td>${fmtDate(c.affiliate_since)}</td>
            <td><button class="btn btn-sm btn-ghost" data-client-rate="${c.id}" data-rate="${c.affiliate_rate ?? ''}">${c.affiliate_rate === null ? '<span class="muted">Affiliate\'s rate</span>' : pctText(c.affiliate_rate)} ${icon('edit')}</button></td>
            <td>${clientState(c.status)}</td><td class="num">${c.mailboxes}</td><td class="num">${signed(c.earned)}</td>
            <td><button class="btn btn-sm" data-unlink="${c.id}" data-label="${esc(c.company || c.name || c.email)}">Unlink</button></td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">No clients linked yet. Link one above, or choose this affiliate on a client\'s Edit client form.</div>'}
      </div>

      <div class="card"><div class="card-head"><h2>Earnings</h2><button class="btn btn-sm" id="af-adj2">${icon('plus')}Bonus or deduction</button></div>${ledgerTable(ledger, { owner: true })}</div>
      <div class="card"><div class="card-head"><h2>Payouts</h2></div>${payoutsTable(payouts, { owner: true })}</div>
      ${referrals.length ? `<div class="card"><div class="card-head"><h2>Their referrals</h2></div><div class="table-wrap"><table><thead><tr><th>Person</th><th>From</th><th>Received</th><th>Status</th></tr></thead><tbody>
        ${referrals.map((r) => `<tr><td><strong>${esc(r.company || r.name)}</strong><div class="muted small">${esc(r.email)}</div></td><td class="small">${r.source === 'link' ? 'Referral link' : 'Portal'}</td><td>${fmtDate(r.created_at)}</td>
          <td><span class="badge ${r.status === 'accepted' ? 'b-active' : r.status === 'declined' ? 'b-cancelled' : 'b-in_progress'}">${r.status === 'new' ? 'New' : r.status === 'accepted' ? 'Accepted' : 'Declined'}</span></td></tr>`).join('')}
      </tbody></table></div></div>` : ''}
    </div>`);
  state.affInviteLink = null;

  const base = `/api/admin/affiliates/${a.user_id}`;
  const terms = document.getElementById('af-terms');
  wireDuration(terms);
  onSubmit(terms, async (d) => {
    const typeRates = {};
    terms.querySelectorAll('[data-type-rate]').forEach((i) => { if (i.value !== '') typeRates[i.dataset.typeRate] = Number(i.value); });
    await api('PUT', base, {
      name: d.name, default_rate: Number(d.default_rate), type_rates: typeRates, duration: d.duration, duration_months: Number(d.duration_months),
      notify_commission: d.notify_commission === 'on', note: d.note,
    });
    toast('Saved');
    route();
  });
  if (free.length) searchSelect(document.getElementById('af-client'), { placeholder: 'Choose a client…', search: 'Search name, company or email…' });
  onSubmit(document.getElementById('af-link'), async (d) => {
    if (!d.client_id) throw new Error('Choose a client');
    const c = candidates.find((x) => x.id === Number(d.client_id));
    if (c && c.affiliate_id && !confirm(`${c.company || c.name || c.email} is linked to ${c.affiliate_name} now. Move them to ${a.name || a.email}? Commission already earned stays with ${c.affiliate_name}.`)) return;
    await api('POST', `${base}/clients`, { client_id: Number(d.client_id), since: d.since, rate: d.rate });
    toast('Client linked');
    route();
  });
  document.querySelectorAll('[data-unlink]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm(`Unlink ${b.dataset.label}? Their future payments won't earn this affiliate commission. What's already earned stays.`)) return;
      try { await api('DELETE', `${base}/clients/${b.dataset.unlink}`); toast('Client unlinked'); route(); } catch (ex) { toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-client-rate]').forEach((b) => {
    b.onclick = async () => {
      const v = prompt(`Commission % for this client (leave blank to use the affiliate's rates). Applies to new commission only.`, b.dataset.rate);
      if (v === null) return;
      try { await api('PATCH', `${base}/clients/${b.dataset.clientRate}`, { rate: v.trim() }); toast('Saved'); route(); } catch (ex) { toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-del-payout]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('Delete this payout? Its commission goes back to owed. The affiliate isn\'t emailed.')) return;
      try { await api('DELETE', `${base}/payouts/${b.dataset.delPayout}`); toast('Payout deleted'); route(); } catch (ex) { toast(ex.message); }
    };
  });
  document.querySelectorAll('[data-del-adj]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('Remove this bonus or deduction?')) return;
      try { await api('DELETE', `${base}/adjustments/${b.dataset.delAdj}`); toast('Removed'); route(); } catch (ex) { toast(ex.message); }
    };
  });
  const adj = () => {
    const dlg = modalShell('Bonus or deduction', `
      <div class="field"><label>Amount</label><input name="amount" type="number" step="0.01" required placeholder="e.g. 50 or -20"><div class="hint">A negative amount is a deduction. It's owed (or taken off) right away.</div></div>
      <div class="field"><label>What it's for</label><input name="note" required maxlength="500" placeholder="e.g. Launch bonus"><div class="hint">The affiliate sees this note.</div></div>
      <div class="row"><button class="btn btn-primary" type="submit">Add</button><button class="btn" type="button" data-close2>Cancel</button></div>`);
    dlg.querySelector('[data-close2]').onclick = () => dlg.close();
    onSubmit(dlg.querySelector('form'), async (d) => {
      await api('POST', `${base}/adjustments`, { amount: Number(d.amount), note: d.note });
      dlg.close(); toast('Added'); route();
    });
  };
  document.getElementById('af-adj').onclick = adj;
  document.getElementById('af-adj2').onclick = adj;
  document.getElementById('af-invite').onclick = async () => {
    try {
      const r = await api('POST', `${base}/invite`);
      if (r.emailed) toast(r.reset ? 'Password reset link sent' : 'Invite sent');
      else { state.affInviteLink = r.link; route(); }
    } catch (ex) { toast(ex.message); }
  };
  document.getElementById('af-toggle').onclick = async () => {
    if (a.active && !confirm('Pause this affiliate? Their clients\' new payments stop earning commission until you resume them.')) return;
    try { await api('PUT', base, { active: !a.active }); toast(a.active ? 'Paused' : 'Resumed'); route(); } catch (ex) { toast(ex.message); }
  };
  document.getElementById('af-remove').onclick = async () => {
    if (!confirm(`Remove ${a.name || a.email}? Their login is deleted and their clients are unlinked. Only possible if they haven't earned anything.`)) return;
    try { await api('DELETE', base); toast('Affiliate removed'); go('#/admin/affiliates'); } catch (ex) { toast(ex.message); }
  };
  document.getElementById('af-pay').onclick = () => {
    if (!(totals.available > 0)) return;
    const dlg = modalShell(`Record payout to ${esc(a.name || a.email)}`, `
      <div class="af-pay-amount"><span class="muted small">Amount</span><strong>${money(totals.available)}</strong><span class="muted small">Everything owed now${totals.pending ? ` (${money(totals.pending)} still on hold isn't included)` : ''}</span></div>
      ${a.payout_details || a.payout_method ? `<div class="note" style="margin:12px 0"><span class="note-icon">${icon('billing')}</span><div><strong>${esc(a.payout_method || 'Their details')}</strong><pre class="af-details">${esc(a.payout_details)}</pre></div></div>` : ''}
      <div class="grid-2">
        <div class="field"><label>Paid on</label><input type="date" name="paid_on" value="${esc(state.admin ? state.admin.today : '')}" required></div>
        <div class="field"><label>Method</label><input name="method" list="af-methods" value="${esc(a.payout_method)}" placeholder="PayPal, Wise, bank transfer…"><datalist id="af-methods"><option value="PayPal"><option value="Wise"><option value="Bank transfer"><option value="Payoneer"><option value="Crypto"></datalist></div>
      </div>
      <div class="field"><label>Reference <span class="muted small">(optional)</span></label><input name="reference" placeholder="Transaction ID"></div>
      <div class="field"><label>Note <span class="muted small">(optional, in the email)</span></label><input name="note"></div>
      <label class="check" style="margin-bottom:14px"><input type="checkbox" name="notify" checked> Email ${esc(a.email)} that the payout was sent</label>
      <div class="row"><button class="btn btn-primary" type="submit">Record ${money(totals.available)} payout</button><button class="btn" type="button" data-close2>Cancel</button></div>`);
    dlg.querySelector('[data-close2]').onclick = () => dlg.close();
    onSubmit(dlg.querySelector('form'), async (d) => {
      const r = await api('POST', `${base}/payouts`, { ...d, notify: d.notify === 'on' });
      dlg.close();
      toast(`Payout of ${money(r.payout.amount)} recorded${r.emailed ? ' and emailed' : ''}`);
      route();
    });
  };
}

// ---- the affiliate's own portal
async function renderAffiliatePortal(page) {
  const data = await api('GET', '/api/affiliate/overview');
  const { affiliate: a, totals, clients, ledger, payouts, referrals, holdDays } = data;
  const first = (a.name || '').split(' ')[0];
  const rates = `${pctText(a.default_rate)}${a.type_rates.length ? ` (${a.type_rates.map((t) => `${esc(t.label)} ${pctText(t.rate)}`).join(', ')})` : ''}`;
  const paused = !a.active ? `<div class="note"><span class="note-icon">${icon('pause')}</span><div>Your affiliate account is paused, so new payments don't earn commission right now. Please contact MithMill.</div></div>` : '';
  const head = (title, sub, actions = '') => `<div class="page-head"><div><h1>${title}</h1><p class="muted">${sub}</p></div>${actions}</div>`;

  if (page === 'clients') {
    return shell(AFF_TABS, '#/affiliate/clients', `${head('My clients', 'The clients you brought to MithMill.')}
      <div class="card">${clients.length ? `<div class="table-wrap"><table><thead><tr><th>Client</th><th>With you since</th><th>Status</th><th class="num">Active mailboxes</th><th class="num">You earned</th></tr></thead><tbody>
        ${clients.map((c) => `<tr><td><strong>${esc(c.name)}</strong></td><td>${fmtDate(c.since)}</td><td>${clientState(c.status)}</td><td class="num">${c.mailboxes}</td><td class="num">${signed(c.earned)}</td></tr>`).join('')}
      </tbody></table></div>` : `<div class="empty">No clients yet. Share your referral link or use <a href="#/affiliate/refer">Refer a client</a>.</div>`}</div>`);
  }
  if (page === 'earnings') {
    return shell(AFF_TABS, '#/affiliate/earnings', `${head('Earnings', `${rates} of what your clients pay. Commission is ${holdDays ? `on hold for ${holdDays} days, then` : ''} available for your next payout.`,
      `<div class="row"><a class="btn" href="/api/affiliate/earnings.csv" download>${icon('download')}Download CSV</a></div>`)}
      <div class="stack"><div class="card card-pad">${affTiles(totals, holdDays)}</div><div class="card">${ledgerTable(ledger)}</div></div>`);
  }
  if (page === 'payouts') {
    shell(AFF_TABS, '#/affiliate/payouts', `${head('Payouts', 'Payouts MithMill has sent you, and where you want to be paid.')}
      <div class="stack">
        <form class="card card-pad" id="af-details" style="max-width:640px">
          <h2 style="margin-bottom:6px">How you want to be paid</h2>
          <p class="muted small" style="margin:0 0 12px">Only MithMill sees this. It's stored encrypted.</p>
          <div class="field"><label>Method</label><select name="method">${['', 'PayPal', 'Wise', 'Bank transfer', 'Payoneer', 'Crypto', 'Other'].map((m) => `<option value="${m}" ${m === a.payout_method ? 'selected' : ''}>${m || 'Choose…'}</option>`).join('')}</select></div>
          <div class="field"><label>Details</label><textarea name="details" style="min-height:90px" placeholder="e.g. your PayPal email, or account name, bank, account number and SWIFT">${esc(a.payout_details)}</textarea></div>
          <div class="row"><button class="btn btn-primary" type="submit">Save</button></div><div class="error"></div>
        </form>
        <div class="card"><div class="card-head"><h2>Payouts received</h2><span class="muted small">${money(totals.paid)} in total</span></div>${payoutsTable(payouts)}</div>
      </div>`);
    onSubmit(document.getElementById('af-details'), async (d) => { await api('PUT', '/api/affiliate/payout-details', d); toast('Payout details saved'); });
    return;
  }
  if (page === 'refer') {
    shell(AFF_TABS, '#/affiliate/refer', `${head('Refer a client', 'Tell us about someone who needs mailboxes. We reach out to them, and once they\'re a client you earn commission on what they pay.')}
      <div class="stack">${paused}
        <form class="card card-pad" id="af-refer" style="max-width:640px">
          <div class="grid-2"><div class="field"><label>Name</label><input name="name" required></div><div class="field"><label>Company</label><input name="company"></div></div>
          <div class="field"><label>Email</label><input name="email" type="email" required></div>
          <div class="field"><label>Anything we should know? <span class="muted small">(optional)</span></label><textarea name="message" style="min-height:70px" placeholder="e.g. They need about 50 Google mailboxes next month"></textarea></div>
          <div class="row"><button class="btn btn-primary" type="submit" ${a.active ? '' : 'disabled'}>${icon('send')}Send referral</button></div><div class="error"></div>
        </form>
        <div class="card"><div class="card-head"><h2>Your referrals</h2></div>${referrals.length ? `<div class="table-wrap"><table><thead><tr><th>Person</th><th>Sent</th><th>Status</th></tr></thead><tbody>
          ${referrals.map((r) => `<tr><td><strong>${esc(r.company || r.name)}</strong><div class="muted small">${esc(r.email)}</div></td><td>${fmtDate(r.created_at)}</td>
            <td><span class="badge ${r.status === 'accepted' ? 'b-active' : r.status === 'declined' ? 'b-cancelled' : 'b-in_progress'}">${r.status === 'new' ? 'With MithMill' : r.status === 'accepted' ? 'Became a client' : 'Not taken on'}</span></td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">No referrals yet.</div>'}</div>
      </div>`);
    onSubmit(document.getElementById('af-refer'), async (d) => { await api('POST', '/api/affiliate/referrals', d); toast('Thanks! We\'ll reach out to them.'); route(); });
    return;
  }
  shell(AFF_TABS, '#/affiliate', `${head(`Welcome${first ? `, ${esc(first)}` : ''}`, 'Your MithMill affiliate dashboard.')}
    <div class="stack">${paused}
      <div class="card card-pad af-hero">
        <div><h2>Your referral link</h2><p class="muted small" style="margin:4px 0 12px">Share it with anyone who needs cold email mailboxes. They fill in a short form and MithMill takes it from there.</p>${copyRow('af-mylink', a.link)}</div>
        <div class="af-terms"><div><span class="muted small">You earn</span><strong>${rates}</strong></div><div><span class="muted small">For</span><strong>${esc(durationText(a.duration, a.duration_months).toLowerCase().replace(/^./, (c) => c.toUpperCase()))}</strong></div><div><span class="muted small">Paid out</span><strong>${holdDays ? `${holdDays} days after the client pays` : 'Once the client pays'}</strong></div></div>
      </div>
      <div class="card card-pad">${affTiles(totals, holdDays)}</div>
      <div class="charts">
        <div class="card"><div class="card-head"><h2>Latest earnings</h2><a class="small" href="#/affiliate/earnings">See all</a></div>${ledgerTable(ledger.slice(0, 6), { compact: true })}</div>
        <div class="card"><div class="card-head"><h2>Your clients</h2><a class="small" href="#/affiliate/clients">See all</a></div>${clients.length ? `<div class="table-wrap"><table><tbody>
          ${clients.slice(0, 6).map((c) => `<tr><td><strong>${esc(c.name)}</strong></td><td>${clientState(c.status)}</td><td class="num">${signed(c.earned)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">No clients yet.</div>'}</div>
      </div>
    </div>`);
}

// ---- public: referral link form (/r/CODE -> #/join/CODE)
async function renderJoin(code) {
  authCard('<p class="muted" style="margin-top:16px">Loading…</p>');
  let info;
  try { info = await api('GET', `/api/join/${encodeURIComponent(code)}`); } catch (ex) {
    authCard(`<h1>Link not valid</h1><p class="muted">${esc(ex.message)}</p><a class="btn" href="https://mithmill.com">Go to mithmill.com</a>`);
    return;
  }
  authCard(`
    <h1>Get started with MithMill</h1>
    <p class="muted">${info.referrer ? `${esc(info.referrer)} recommended us. ` : ''}Tell us a little about you and we'll get in touch about your cold email mailboxes.</p>
    <form id="join">
      <div class="field"><label for="j-name">Your name</label><input id="j-name" name="name" required autocomplete="name"></div>
      <div class="field"><label for="j-company">Company</label><input id="j-company" name="company" autocomplete="organization"></div>
      <div class="field"><label for="j-email">Work email</label><input id="j-email" name="email" type="email" required autocomplete="email"></div>
      <div class="field"><label for="j-msg">What do you need? <span class="muted small">(optional)</span></label><textarea id="j-msg" name="message" style="min-height:70px" placeholder="e.g. 50 Google mailboxes"></textarea></div>
      <div class="hp-field" aria-hidden="true"><label>Website</label><input name="website" tabindex="-1" autocomplete="off"></div>
      <button class="btn btn-primary" style="width:100%" type="submit">Request access</button>
      <div class="error"></div>
    </form>`);
  onSubmit(document.getElementById('join'), async (d) => {
    await api('POST', `/api/join/${encodeURIComponent(code)}`, d);
    authCard(`<h1>Thanks, we got it</h1><p class="muted">We'll email <strong>${esc(d.email)}</strong> soon with the next steps.</p>`);
  });
}
// Admin orders: an order's Workspace setup loads when it's opened.
document.addEventListener('toggle', (e) => {
  const d = e.target;
  if (!(d instanceof HTMLDetailsElement) || !d.classList.contains('order') || !d.open) return;
  const box = d.querySelector('.gw-order');
  if (box) gwOrderBox(box);
}, true);

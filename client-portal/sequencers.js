// Cold-email sequencers a client connects, so their Google Workspace and
// Microsoft 365 mailboxes (uploaded by us) are added to the sequencer with one
// click. Mailboxes connect with the sequencer's own Google / Microsoft
// sign-in (OAuth), done in the background by a headless browser (signin.js):
// - Instantly: its API gives a sign-in link per mailbox and confirms the
//   result (developer.instantly.ai → OAuth connection flow).
// - PlusVibe: no browser. Its partner API gives a consent link per
//   mailbox that the client opens and approves; the API confirms the result.
// - Smartlead (beta): no API for this, so the browser logs in to Smartlead
//   and uses its "connect Google / Microsoft" button; the API confirms it.
// - EmailBison (beta): its OAuth Sessions API gives a sign-in link and
//   confirms the result, like Instantly.
// - ManyReach: hosted OAuth sessions API (sign-in link + status), like EmailBison.
// - Anything else: a CSV to import.
const signin = require('./signin');
const plusvibe = require('./plusvibe');

class SeqError extends Error {
  constructor(message, diag) { super(message); this.diag = diag; }
}

async function http(method, url, { headers = {}, body } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
  } catch (err) {
    throw new SeqError(`Couldn't reach the sequencer (${err.message})`);
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return { ok: res.ok, status: res.status, data, text };
}
const errOf = (r) => {
  const d = r.data || {};
  const m = d.message || d.error || d.detail || (d.errors && JSON.stringify(d.errors)) || (r.text || '').slice(0, 200);
  return (typeof m === 'string' && m) || `HTTP ${r.status}`;
};
const must = (r, what) => {
  if (!r.ok) throw new SeqError(`${what}: ${errOf(r)}`);
  return r;
};
// The first sign-in link anywhere in an API answer.
function findAuthUrl(data) {
  if (typeof data === 'string') return /^https:\/\/(accounts\.google\.com|login\.microsoftonline\.com|login\.live\.com)\//.test(data) ? data : null;
  if (data && typeof data === 'object') for (const v of Object.values(data)) { const u = findAuthUrl(v); if (u) return u; }
  return null;
}

const PROVIDERS = {
  instantly: {
    name: 'Instantly',
    fields: [{ key: 'api_key', label: 'API key (V2)', secret: true }],
    help: 'Instantly → Settings → Integrations → API Keys → Create API Key, with the "all:all" scope (or accounts:create + accounts:read).',
    headers: (c) => ({ Authorization: `Bearer ${c.api_key}` }),
    async test(c) { must(await http('GET', 'https://api.instantly.ai/api/v2/accounts?limit=1', { headers: this.headers(c) }), 'Instantly rejected the key'); },
    // Instantly account status: 1 active, 2 paused (by the client), negative = connection / sending error.
    async verify(creds, emails) {
      const out = new Map();
      for (const e of emails) {
        const r = await http('GET', `https://api.instantly.ai/api/v2/accounts/${encodeURIComponent(e)}`, { headers: this.headers(creds) });
        if (r.status === 404) continue;
        if (!r.ok) throw new SeqError(`Instantly: ${errOf(r)}`);
        const st = Number((r.data || {}).status);
        // warmup_status: 1 active, 0 paused, negative = banned / suspended by Instantly.
        out.set(e.toLowerCase(), { id: e, status: st < 0 ? 'ERROR' : 'ACTIVE', warmup: Number((r.data || {}).warmup_status) === 1 });
      }
      return out;
    },
    async enableWarmup(creds, accs) {
      for (let i = 0; i < accs.length; i += 100) {
        const r = await http('POST', 'https://api.instantly.ai/api/v2/accounts/warmup/enable', { headers: this.headers(creds), body: { emails: accs.slice(i, i + 100).map((a) => a.email) } });
        if (!r.ok) throw new SeqError(`Instantly: ${errOf(r)}`);
      }
    },
    // Hand-off (laptop worker / connect desk): the server starts the session, someone else signs in.
    async prepareOAuth({ creds, mailbox }) {
      const init = must(await http('POST', `https://api.instantly.ai/api/v2/oauth/${mailbox.provider}/init`, { headers: this.headers(creds), body: {} }), 'Instantly');
      const { auth_url: authUrl, session_id: sessionId } = init.data || {};
      if (!authUrl || !sessionId) throw new SeqError(`Instantly didn't return a sign-in link (${(init.text || '').slice(0, 150)})`);
      return { authUrl, state: { sessionId } };
    },
    async checkOAuth({ creds, state }) {
      const r = await http('GET', `https://api.instantly.ai/api/v2/oauth/session/status/${encodeURIComponent(state.sessionId)}`, { headers: this.headers(creds) });
      const st = r.data && r.data.status;
      if (r.ok && st === 'success') return { done: true, note: r.data.email ? `Connected as ${r.data.email}` : 'Connected' };
      if (r.ok && st === 'expired') throw new SeqError('Instantly: the sign-in session expired');
      if (!r.ok || st === 'error') {
        const code = errOf(r);
        if (/account_exists|already exists/i.test(`${code} ${JSON.stringify(r.data || {})}`)) throw new SeqError('Instantly: this mailbox is already connected in another Instantly workspace. Remove it there first, then retry');
        throw new SeqError(`Instantly: ${code}`);
      }
      return { pending: true };
    },
    async connect({ creds, mailbox, page, step }) {
      step('Instantly: start sign-in session');
      const init = must(await http('POST', `https://api.instantly.ai/api/v2/oauth/${mailbox.provider}/init`, { headers: this.headers(creds), body: {} }), 'Instantly');
      const { auth_url: authUrl, session_id: sessionId } = init.data || {};
      if (!authUrl || !sessionId) throw new SeqError(`Instantly didn't return a sign-in link (${(init.text || '').slice(0, 150)})`);
      await signin.completeSignIn(page, authUrl, mailbox.provider, mailbox.email, mailbox.password, step);
      step('Instantly: confirm');
      for (let i = 0; i < 20; i += 1) {
        if (signin.appBlocked(await page.evaluate(() => document.body && document.body.innerText).catch(() => ''))) throw new SeqError(signin.appBlockedMsg(page.url()), await signin.diag(page));
        if (mailbox.provider === 'google') await signin.googleConsent(page, mailbox.email).catch((e) => { if (e instanceof signin.SignInError) throw e; });
        const r = await http('GET', `https://api.instantly.ai/api/v2/oauth/session/status/${encodeURIComponent(sessionId)}`, { headers: this.headers(creds) });
        const st = r.data && r.data.status;
        if (r.ok && st === 'success') return { note: r.data.email ? `Connected as ${r.data.email}` : 'Connected' };
        if (!r.ok || st === 'error' || st === 'expired') {
          const code = errOf(r);
          const page2 = await signin.diag(page);
          // The page Instantly shows at the end says what happened (e.g. "Account already exists in another workspace").
          if (/already exists in (this|your) workspace/i.test(page2.text || '')) return { note: 'Already in this Instantly workspace' };
          const why = /account_exists|already exists/i.test(`${code} ${page2.text || ''}`)
            ? 'this mailbox is already connected in another Instantly workspace. Remove it there first (or use that workspace\'s API key), then retry'
            : st === 'expired' ? 'the sign-in session expired' : `${code}${page2.text ? ` (${page2.text.slice(0, 120)})` : ''}`;
          throw new SeqError(`Instantly: ${why}`, page2);
        }
        await signin.sleep(3000);
      }
      throw new SeqError('Instantly didn\'t confirm the connection within a minute', await signin.diag(page));
    },
  },
  smartlead: {
    name: 'Smartlead (beta)',
    fields: [
      { key: 'api_key', label: 'API key', secret: true },
      { key: 'login_email', label: 'Smartlead login email' },
      { key: 'login_password', label: 'Smartlead password', secret: true },
    ],
    help: 'Smartlead has no API for Google / Microsoft sign-in, so we log in to your Smartlead (in the background) to add each mailbox, and use the API key to confirm it. Smartlead → Settings → API Key. The login must not use 2FA.',
    async test(c) {
      must(await http('GET', `https://server.smartlead.ai/api/v1/email-accounts/?offset=0&limit=1&api_key=${encodeURIComponent(c.api_key)}`), 'Smartlead rejected the API key');
    },
    async has(c, email) {
      for (let offset = 0; offset < 2000; offset += 100) {
        const r = await http('GET', `https://server.smartlead.ai/api/v1/email-accounts/?offset=${offset}&limit=100&api_key=${encodeURIComponent(c.api_key)}`);
        if (!r.ok || !Array.isArray(r.data)) return false;
        if (r.data.some((a) => String(a.from_email || a.email || '').toLowerCase() === email.toLowerCase())) return true;
        if (r.data.length < 100) return false;
      }
      return false;
    },
    // SMTP or IMAP failing in Smartlead = disconnected.
    async verify(creds, emails) {
      const want = new Set(emails.map((e) => e.toLowerCase()));
      const out = new Map();
      for (let offset = 0; offset < 20000; offset += 100) {
        const r = await http('GET', `https://server.smartlead.ai/api/v1/email-accounts/?offset=${offset}&limit=100&api_key=${encodeURIComponent(creds.api_key)}`);
        if (!r.ok || !Array.isArray(r.data)) throw new SeqError(`Smartlead: ${errOf(r)}`);
        for (const a of r.data) {
          const e = String(a.from_email || a.email || '').toLowerCase();
          const w = a.warmup_details && a.warmup_details.status;
          if (want.has(e)) out.set(e, { id: a.id, status: a.is_smtp_success === false || a.is_imap_success === false ? 'ERROR' : 'ACTIVE', warmup: w ? String(w).toUpperCase() === 'ACTIVE' : undefined });
        }
        if (r.data.length < 100 || out.size === want.size) break;
      }
      return out;
    },
    async enableWarmup(creds, accs) {
      for (const a of accs) {
        const r = await http('POST', `https://server.smartlead.ai/api/v1/email-accounts/${encodeURIComponent(a.id)}/warmup?api_key=${encodeURIComponent(creds.api_key)}`, { body: { warmup_enabled: true } });
        if (!r.ok) throw new SeqError(`Smartlead: ${errOf(r)}`);
      }
    },
    async connect({ creds, mailbox, page, step }) {
      if (await this.has(creds, mailbox.email)) return { note: 'Already in Smartlead' };
      step('Smartlead: log in');
      await page.goto('https://app.smartlead.ai/login', { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.locator('input[type="email"], input[name="email"]').first().fill(creds.login_email, { timeout: 25000 })
        .catch(async () => { throw new SeqError('Smartlead: the login page didn\'t show an email field', await signin.diag(page)); });
      await page.locator('input[type="password"]').first().fill(creds.login_password);
      await signin.clickFirst(page, ['button[type="submit"]', 'button:has-text("Log in")', 'button:has-text("Login")', 'button:has-text("Sign in")']);
      await page.waitForURL((u) => !/\/login/.test(String(u)), { timeout: 30000 })
        .catch(async () => { throw new SeqError('Smartlead: couldn\'t log in with this email and password (or it asks for 2FA)', await signin.diag(page)); });

      step('Smartlead: add mailbox');
      await page.goto('https://app.smartlead.ai/app/email-accounts', { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      if (!(await signin.clickFirst(page, ['button:has-text("Add Account")', 'button:has-text("Connect Mailbox")', 'button:has-text("Add Email Account")', 'button:has-text("Add Mailbox")', 'text=/^\\+?\\s*Add (Account|Mailbox)/']))) {
        throw new SeqError('Smartlead: couldn\'t find the "Add Account" button', await signin.diag(page));
      }
      await signin.sleep(1500);
      // Smartlead's own (shared) infrastructure, when asked.
      await signin.clickFirst(page, ['text=/Smartlead.s Infrastructure|Smartlead Infra|One.?click/i']);
      const google = mailbox.provider === 'google';
      if (!(await signin.clickFirst(page, google
        ? ['text=/^(Google|Gmail|G ?Suite|Google Workspace)/i', 'button:has-text("Google")', '[alt*="Google" i]']
        : ['text=/^(Microsoft|Outlook|Office ?365|Microsoft 365)/i', 'button:has-text("Microsoft")', 'button:has-text("Outlook")', '[alt*="Microsoft" i]', '[alt*="Outlook" i]']))) {
        throw new SeqError(`Smartlead: couldn't find the ${google ? 'Google' : 'Microsoft'} option`, await signin.diag(page));
      }
      await signin.sleep(1200);
      // The sign-in may open in a popup or in the same tab.
      const popup = page.context().waitForEvent('page', { timeout: 20000 }).catch(() => null);
      await signin.clickFirst(page, ['button:has-text("Connect")', 'button:has-text("Login")', 'button:has-text("Sign in")', 'button:has-text("Continue")', 'text=/(Connect|Sign in|Login) with/i']);
      const target = (await Promise.race([popup, page.waitForURL(/accounts\.google\.com|login\.microsoftonline\.com|login\.live\.com/, { timeout: 20000 }).then(() => page).catch(() => null)])) || null;
      if (!target) throw new SeqError('Smartlead: the Google / Microsoft sign-in didn\'t open', await signin.diag(page));
      if (google) await signin.google(target, mailbox.email, mailbox.password, step);
      else await signin.microsoft(target, mailbox.email, mailbox.password, step);

      step('Smartlead: confirm');
      for (let i = 0; i < 8; i += 1) {
        await signin.sleep(4000);
        if (await this.has(creds, mailbox.email)) return { note: 'Connected' };
      }
      throw new SeqError('Smartlead: signed in, but the mailbox didn\'t appear in Smartlead', await signin.diag(target));
    },
  },
  plusvibe: {
    name: 'PlusVibe',
    // No browser: PlusVibe's partner API gives a Google / Microsoft consent link per mailbox, the
    // client opens it and clicks Allow, and PlusVibe's account list confirms it (plusvibe.js).
    consent: true,
    // PlusVibe's partner docs: "Infrastructure provider is required to have its own browser
    // automation". The connector signs in to the link as the mailbox with its dashboard
    // credentials, then PlusVibe's account list confirms it (connector.js autoApprove).
    autoSignIn: true,
    fields: [
      { key: 'api_key', label: 'API key', secret: true },
      { key: 'workspace_id', label: 'PlusVibe workspace', type: 'plusvibe_workspace' },
    ],
    help: 'PlusVibe → Settings → API access (Business plan). Paste the key, load your workspaces and pick one. Then connect your mailboxes: we sign each one in to Google / Microsoft for you in the background.',
    async test(c) {
      if (!/^[a-f0-9]{24}$/.test(c.workspace_id)) throw new SeqError('Load your workspaces and choose one');
      let list;
      try { list = await plusvibe.listWorkspaces(c.api_key); } catch (err) { throw new SeqError(err.message); }
      const ws = list.find((w) => w.id === c.workspace_id);
      if (!ws) throw new SeqError('That workspace isn\'t visible to this API key');
      return { label: `PlusVibe · ${ws.name}` };
    },
    // One mailbox: already there → connected; otherwise pre-check and return a consent link.
    async startConsent({ creds, mailbox, step }) {
      try {
        if (!creds.workspace_id) throw new SeqError('Remove this PlusVibe connection and add it again to choose a workspace');
        step('PlusVibe: check mailbox');
        const existing = await plusvibe.findAccount(creds.api_key, creds.workspace_id, mailbox.email);
        if (plusvibe.isActive(existing)) return { note: 'Already in this PlusVibe workspace' };
        if (!existing) {
          const chk = await plusvibe.checkEmail(creds.api_key, creds.workspace_id, mailbox.email);
          if (chk && chk.existed_in_other_ws) throw new SeqError('PlusVibe: this mailbox is already in another PlusVibe workspace. Remove it there first, then retry');
          if (chk && chk.max_allowed != null && chk.current >= chk.max_allowed) throw new SeqError(`PlusVibe: your plan has no free email-account slots (${chk.current}/${chk.max_allowed})`);
        }
        step('PlusVibe: create sign-in link');
        const url = await plusvibe.consentUrl(creds.api_key, creds.workspace_id, mailbox.provider, mailbox.email);
        // Never hand out a Microsoft sign-in for a Google mailbox (or the reverse).
        const host = (() => { try { return new URL(url).host; } catch { return ''; } })();
        const linkKind = /(^|\.)google\.com$/.test(host) ? 'google' : /microsoftonline\.com$|live\.com$|microsoft\.com$/.test(host) ? 'microsoft' : '';
        const want = mailbox.provider === 'microsoft' ? 'Microsoft' : 'Google';
        if (linkKind && linkKind !== mailbox.provider) {
          throw new SeqError(`PlusVibe returned a ${linkKind === 'google' ? 'Google' : 'Microsoft'} sign-in link for this ${want} mailbox. Check the mailbox type on Mailboxes, then retry`);
        }
        step(`PlusVibe: ${want} sign-in link ready`);
        return { authorizeUrl: url, note: `${existing ? `PlusVibe shows ${existing.status}. ` : ''}Approve with ${want}` };
      } catch (err) {
        throw err instanceof SeqError ? err : new SeqError(err.message);
      }
    },
    // Many mailboxes at once: email → PlusVibe account (or undefined). One paged call per domain.
    async verify(creds, emails) {
      const out = new Map();
      const domains = [...new Set(emails.map((e) => e.split('@')[1]))];
      for (const d of domains) {
        for (const a of await plusvibe.listDomain(creds.api_key, creds.workspace_id, d)) {
          const e = String(a.email).toLowerCase();
          if (!emails.includes(e)) continue;
          const w = a.warmup_status || (plusvibe.isActive(a) ? await plusvibe.warmupStatus(creds.api_key, creds.workspace_id, e).catch(() => '') : '');
          out.set(e, { ...a, warmup: w ? String(w).toUpperCase() === 'ACTIVE' : undefined });
        }
      }
      return out;
    },
    async enableWarmup(creds, accs) {
      for (const a of accs) await plusvibe.enableWarmup(creds.api_key, creds.workspace_id, a.email);
    },
  },
  reachinbox: {
    name: 'ReachInbox (beta)',
    // ReachInbox's API (docs.reachinbox.ai/account): POST /account/get-oauth-url returns a
    // Google ("oauth") or Microsoft ("outlookOauth") sign-in link; the connector signs in to it
    // as the mailbox (autoSignIn), and GET /account/all confirms the account.
    consent: true,
    autoSignIn: true,
    fields: [{ key: 'api_key', label: 'API key', secret: true }],
    help: 'ReachInbox → Settings → Integrations → API: copy your API key. We then sign each mailbox in to Google / Microsoft for you in the background.',
    base: 'https://api.reachinbox.ai/api/v1',
    headers: (c) => ({ Authorization: `Bearer ${c.api_key}` }),
    async test(c) {
      const r = await http('GET', `${this.base}/account/all?limit=1`, { headers: this.headers(c) });
      if (!r.ok) throw new SeqError(r.status === 401 || r.status === 403 ? 'ReachInbox rejected the API key' : `ReachInbox: ${errOf(r)}`);
    },
    async find(c, email) {
      const r = await http('GET', `${this.base}/account/all?contains=${encodeURIComponent(email)}&limit=50`, { headers: this.headers(c) });
      if (!r.ok) throw new SeqError(`ReachInbox: ${errOf(r)}`);
      const list = (r.data && r.data.data && r.data.data.emailsConnected) || [];
      return list.find((a) => String(a.email).toLowerCase() === email.toLowerCase()) || null;
    },
    // Healthy = no error and connection health at least 75 (ReachInbox's "has_error" threshold).
    statusOf: (a) => (a && !a.error && (a.statusConnection == null || Number(a.statusConnection) >= 75) ? 'ACTIVE' : a ? 'ERROR' : ''),
    async startConsent({ creds, mailbox, step }) {
      step('ReachInbox: check mailbox');
      const existing = await this.find(creds, mailbox.email);
      if (existing && this.statusOf(existing) === 'ACTIVE') return { note: 'Already in this ReachInbox account' };
      step('ReachInbox: create sign-in link');
      const r = await http('POST', `${this.base}/account/get-oauth-url`, {
        headers: this.headers(creds),
        body: { type: mailbox.provider === 'microsoft' ? 'outlookOauth' : 'oauth', redirectTo: 'https://client.mithmill.com/', ...(existing ? { updateAccount: true } : {}) },
      });
      const url = r.data && (r.data.redirectUrl || (r.data.data && r.data.data.redirectUrl));
      if (!r.ok || !url) throw new SeqError(`ReachInbox didn't return a sign-in link (${errOf(r)})`);
      return { authorizeUrl: url, note: `Approve with ${mailbox.provider === 'microsoft' ? 'Microsoft' : 'Google'}` };
    },
    async verify(creds, emails) {
      const out = new Map();
      for (const e of emails) {
        const a = await this.find(creds, e);
        if (a) out.set(e.toLowerCase(), { id: a.id, status: this.statusOf(a), warmup: typeof a.warmupEnabled === 'boolean' ? a.warmupEnabled : undefined });
      }
      return out;
    },
    async enableWarmup(creds, accs) {
      const r = await http('POST', `${this.base}/account/warmup/enable`, { headers: this.headers(creds), body: { ids: accs.map((a) => a.id) } });
      if (!r.ok) throw new SeqError(`ReachInbox: ${errOf(r)}`);
    },
  },
  emailbison: {
    name: 'EmailBison (beta)',
    // EmailBison's OAuth Sessions API (docs.emailbison.com/oauth-sessions):
    // POST /api/oauth-sessions/{google|microsoft} gives a sign-in link, the
    // browser signs in as the mailbox, GET /api/oauth-sessions/{id} confirms.
    // Each EmailBison workspace has its own address (e.g. dedi.emailbison.com).
    fields: [
      { key: 'base_url', label: 'EmailBison address (e.g. https://dedi.emailbison.com)', type: 'url' },
      { key: 'api_key', label: 'API token', secret: true },
    ],
    help: 'EmailBison → Settings → Developer API → New API Token (an "api-user" token for the workspace you want the mailboxes in). The address is the one you open EmailBison on, e.g. https://dedi.emailbison.com or your own domain.',
    base(c) {
      let u;
      try { u = new URL(/^https?:\/\//i.test(c.base_url) ? c.base_url : `https://${c.base_url}`); } catch { throw new SeqError('Enter your EmailBison address, e.g. https://dedi.emailbison.com'); }
      if (u.protocol !== 'https:' || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) || /^(localhost|.*\.local|.*\.internal)$/i.test(u.hostname)) {
        throw new SeqError('Enter your EmailBison address, e.g. https://dedi.emailbison.com');
      }
      return `https://${u.hostname}`;
    },
    headers: (c) => ({ Authorization: `Bearer ${c.api_key}` }),
    // Answers may be wrapped in { data: … } (and oauth_session); this unwraps them.
    unwrap(d) {
      let o = d;
      for (let i = 0; i < 3 && o && typeof o === 'object' && !Array.isArray(o); i += 1) {
        if (o.oauth_session) o = o.oauth_session; else if (o.data !== undefined) o = o.data; else break;
      }
      return o;
    },
    async test(c) {
      const r = await http('GET', `${this.base(c)}/api/sender-emails`, { headers: this.headers(c) });
      if (!r.ok) throw new SeqError(r.status === 401 || r.status === 403 ? 'EmailBison rejected the API token' : `EmailBison: ${errOf(r)}`);
    },
    async find(c, email) {
      const r = await http('GET', `${this.base(c)}/api/sender-emails?search=${encodeURIComponent(email)}`, { headers: this.headers(c) });
      if (!r.ok) throw new SeqError(`EmailBison: ${errOf(r)}`);
      const list = this.unwrap(r.data);
      return (Array.isArray(list) ? list : []).find((a) => String(a.email || '').toLowerCase() === email.toLowerCase()) || null;
    },
    statusOf: (a) => (!a ? '' : /disconnect|error|fail|invalid/i.test(String(a.status || '')) ? 'ERROR' : 'ACTIVE'),
    async verify(creds, emails) {
      const out = new Map();
      for (const e of emails) {
        const a = await this.find(creds, e);
        if (a) out.set(e.toLowerCase(), { id: a.id, status: this.statusOf(a), warmup: typeof a.warmup_enabled === 'boolean' ? a.warmup_enabled : undefined });
      }
      return out;
    },
    async enableWarmup(creds, accs) {
      const r = await http('PATCH', `${this.base(creds)}/api/warmup/sender-emails/enable`, { headers: this.headers(creds), body: { sender_email_ids: accs.map((a) => a.id) } });
      if (!r.ok) throw new SeqError(`EmailBison: ${errOf(r)}`);
    },
    async connect({ creds, mailbox, page, step }) {
      step('EmailBison: check mailbox');
      const existing = await this.find(creds, mailbox.email).catch(() => null);
      if (existing && this.statusOf(existing) === 'ACTIVE') return { note: 'Already in this EmailBison workspace' };
      step('EmailBison: start sign-in session');
      const init = must(await http('POST', `${this.base(creds)}/api/oauth-sessions/${mailbox.provider}`, { headers: this.headers(creds), body: {} }), 'EmailBison');
      const sess = this.unwrap(init.data) || {};
      const authUrl = sess.url || findAuthUrl(init.data);
      if (!authUrl || !sess.id) throw new SeqError(`EmailBison didn't return a sign-in link (${(init.text || '').slice(0, 150)})`);
      await signin.completeSignIn(page, authUrl, mailbox.provider, mailbox.email, mailbox.password, step);
      step('EmailBison: confirm');
      for (let i = 0; i < 20; i += 1) {
        const r = await http('GET', `${this.base(creds)}/api/oauth-sessions/${encodeURIComponent(sess.id)}`, { headers: this.headers(creds) });
        const st = String((this.unwrap(r.data) || {}).status || '').toLowerCase();
        if (r.ok && st === 'success') return { note: 'Connected' };
        if (!r.ok || st === 'failure' || st === 'expired') {
          const page2 = await signin.diag(page);
          throw new SeqError(`EmailBison: ${st === 'expired' ? 'the sign-in session expired' : `the sign-in didn't complete (${r.ok ? st : errOf(r)})`}${page2.text ? ` (${page2.text.slice(0, 120)})` : ''}`, page2);
        }
        await signin.sleep(5000);
      }
      throw new SeqError('EmailBison didn\'t confirm the connection within 2 minutes', await signin.diag(page));
    },
  },
  manyreach: {
    name: 'ManyReach',
    // ManyReach's hosted OAuth sessions (api.manyreach.com/swagger → /api/v2/oauth/sessions):
    // POST gives a sign-in link bound to the mailbox, the browser signs in as it, and
    // GET /api/v2/oauth/sessions/{id} confirms (Connected / Failed / Expired).
    fields: [{ key: 'api_key', label: 'API key', secret: true }],
    help: 'ManyReach → Settings → API → create an API key. We then sign each mailbox in to Google / Microsoft for you in the background and add it as a sender with warm-up on (30 emails a day to start; change it in ManyReach).',
    base: 'https://api.manyreach.com/api/v2',
    headers: (c) => ({ 'X-API-Key': c.api_key }),
    // ManyReach errors come as { Title, Detail } (sometimes camelCase).
    err(r) {
      const d = r.data || {};
      return d.detail || d.Detail || d.title || d.Title || errOf(r);
    },
    async test(c) {
      const r = await http('GET', `${this.base}/senders?limit=1`, { headers: this.headers(c) });
      if (!r.ok) throw new SeqError(r.status === 401 || r.status === 403 ? 'ManyReach rejected the API key' : `ManyReach: ${this.err(r)}`);
    },
    async find(c, email) {
      const r = await http('GET', `${this.base}/senders?search=${encodeURIComponent(email)}&limit=50`, { headers: this.headers(c) });
      if (!r.ok) throw new SeqError(`ManyReach: ${this.err(r)}`);
      const list = (r.data && (r.data.items || r.data.Items)) || [];
      return list.find((a) => String(a.email || a.Email || '').toLowerCase() === email.toLowerCase()) || null;
    },
    statusOf: (a) => (!a ? '' : (a.disconnected || a.Disconnected) ? 'ERROR' : 'ACTIVE'),
    async verify(creds, emails) {
      const out = new Map();
      for (const e of emails) {
        const a = await this.find(creds, e);
        // Warm-up is off when it's switched off, or ManyReach removed the sender from its warmup network.
        const on = Boolean(a && a.warmup) && !(a && a.dateWarmupDisconnected);
        if (a) out.set(e.toLowerCase(), { id: a.senderId || a.SenderId, status: this.statusOf(a), warmup: on, kicked: Boolean(a && a.dateWarmupDisconnected) });
      }
      return out;
    },
    async enableWarmup(creds, accs) {
      for (const a of accs) {
        const url = `${this.base}/senders/${encodeURIComponent(a.id)}`;
        // Taken off the warmup network: switch it off and on again to rejoin.
        if (a.kicked) await http('PATCH', url, { headers: this.headers(creds), body: { warmup: false } });
        const r = await http('PATCH', url, { headers: this.headers(creds), body: { warmup: true } });
        if (!r.ok) throw new SeqError(`ManyReach: ${this.err(r)}`);
      }
    },
    async connect({ creds, mailbox, page, step }) {
      step('ManyReach: check mailbox');
      const existing = await this.find(creds, mailbox.email).catch(() => null);
      if (existing && this.statusOf(existing) === 'ACTIVE') return { note: 'Already in this ManyReach account' };
      step('ManyReach: start sign-in session');
      const local = mailbox.email.split('@')[0].replace(/[._-]+/g, ' ').trim().split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
      const init = await http('POST', `${this.base}/oauth/sessions`, {
        headers: this.headers(creds),
        body: { provider: mailbox.provider === 'microsoft' ? 'Microsoft' : 'Google', email: mailbox.email, dailyLimit: 30, fromName: local.slice(0, 128), warmup: true, expiresInMinutes: 30 },
      });
      if (!init.ok) {
        if (init.status === 409) {
          const inAccount = (init.data || {}).senderId || (init.data || {}).SenderId;
          if (inAccount) return { note: 'Already in this ManyReach account (as a non-OAuth sender)' };
          throw new SeqError('ManyReach: this mailbox is already a sender in another ManyReach account. Remove it there first, then retry');
        }
        throw new SeqError(`ManyReach: ${this.err(init)}`);
      }
      const sess = init.data || {};
      const id = sess.sessionId || sess.SessionId;
      const authUrl = sess.authUrl || sess.AuthUrl;
      if (!authUrl || !id) throw new SeqError(`ManyReach didn't return a sign-in link (${(init.text || '').slice(0, 150)})`);
      await signin.completeSignIn(page, authUrl, mailbox.provider, mailbox.email, mailbox.password, step);
      step('ManyReach: confirm');
      let last = '';
      for (let i = 0; i < 24; i += 1) {
        const r = await http('GET', `${this.base}/oauth/sessions/${encodeURIComponent(id)}`, { headers: this.headers(creds) });
        const d = r.data || {};
        const st = String(d.status || d.Status || '').toLowerCase();
        last = d.error || d.Error || last;
        if (r.ok && st === 'connected') return { note: 'Connected' };
        if (!r.ok || st === 'failed' || st === 'expired') {
          const page2 = await signin.diag(page);
          throw new SeqError(`ManyReach: ${st === 'expired' ? 'the sign-in session expired' : `the sign-in didn't complete (${r.ok ? last || st : this.err(r)})`}`, page2);
        }
        await signin.sleep(5000);
      }
      throw new SeqError(`ManyReach didn't confirm the connection within 2 minutes${last ? ` (${last})` : ''}`, await signin.diag(page));
    },
  },
  other: {
    name: 'Other sequencer (CSV)',
    fields: [{ key: 'name', label: 'Sequencer name (e.g. SendKit)' }],
    csvOnly: true,
    help: 'For sequencers without a connection here: download your mailboxes as a CSV (email, password, provider, IMAP / SMTP settings) and use the sequencer\'s bulk import.',
    async test() {},
  },
};

// What the client's browser sees. Restricted providers show as "Coming soon"
// unless the client's email is allowed.
const allowed = (key, email) => !PROVIDERS[key] || !PROVIDERS[key].restricted || plusvibe.allowedFor(email);
const publicList = (email) => Object.entries(PROVIDERS).map(([key, p]) => ({
  key, name: p.name, help: p.help, csvOnly: Boolean(p.csvOnly), consent: Boolean(p.consent),
  comingSoon: !allowed(key, email),
  fields: p.fields.map((f) => ({ key: f.key, label: f.label, secret: Boolean(f.secret), type: f.type || '' })),
}));

function cleanCreds(provider, input) {
  const p = PROVIDERS[provider];
  if (!p) throw new SeqError('Choose a sequencer');
  const out = {};
  for (const f of p.fields) {
    const v = String((input || {})[f.key] || '').trim().slice(0, 500);
    if (!v) throw new SeqError(`Enter the ${f.label}`);
    out[f.key] = v;
  }
  return out;
}

const SERVERS = {
  google: ['imap.gmail.com', 993, 'smtp.gmail.com', 587],
  microsoft: ['outlook.office365.com', 993, 'smtp.office365.com', 587],
};
const CSV_HEADER = ['Email', 'Password', 'Provider', 'First Name', 'Last Name', 'IMAP Host', 'IMAP Port', 'SMTP Host', 'SMTP Port'];
function csvRow(m) {
  const local = m.email.split('@')[0].replace(/[._-]+/g, ' ').trim().split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1));
  const s = SERVERS[m.provider] || ['', '', '', ''];
  return [m.email, m.password, m.provider === 'google' ? 'Google Workspace' : m.provider === 'microsoft' ? 'Microsoft 365' : '', local[0] || '', local.slice(1).join(' '), ...s];
}

module.exports = { PROVIDERS, publicList, allowed, cleanCreds, csvRow, CSV_HEADER, SeqError, findAuthUrl };

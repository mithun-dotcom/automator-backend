// Background sign-in to Google / Microsoft in a headless browser, for
// connecting mailboxes to sequencers (they hand us a sign-in link; we sign in
// as the mailbox and approve access, like a person would, with no window).
// Every failure says which screen stopped it and why.
const { chromium } = require('playwright-core');

class SignInError extends Error {
  constructor(message, diag) { super(message); this.diag = diag; }
}

// Production (Render): the compact Chromium from @sparticuz/chromium.
// Elsewhere CHROMIUM_PATH can point at a local Chromium.
// Several runs at once: start browsers one after another (unpacking the compact
// Chromium while another start runs it fails with ETXTBSY), and unpack it once.
let exePath = null;
let starting = Promise.resolve();
async function launchNow() {
  if (process.env.CHROMIUM_PATH) {
    return chromium.launch({ executablePath: process.env.CHROMIUM_PATH, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  }
  const mod = require('@sparticuz/chromium');
  const sparticuz = mod.default || mod;
  if (!exePath) exePath = sparticuz.executablePath().catch((e) => { exePath = null; throw e; });
  return chromium.launch({ executablePath: await exePath, headless: true, args: sparticuz.args });
}
async function launch() {
  const run = starting.then(async () => {
    for (let k = 0; ; k += 1) {
      try { return await launchNow(); } catch (err) {
        if (k >= 2 || !/ETXTBSY/.test(err.message)) throw err;
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  });
  starting = run.catch(() => {});
  return run;
}

async function newPage(browser) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 860 },
    locale: 'en-US',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  return page;
}

// What's on screen: for diagnosing a failed run.
async function diag(page) {
  try {
    const info = await page.evaluate(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const txt = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ').slice(0, 80);
      const pick = (sel) => [...document.querySelectorAll(sel)].filter(vis).map(txt).filter(Boolean).slice(0, 25);
      return {
        title: document.title,
        headings: pick('h1, h2, h3'),
        buttons: pick('button, [role=button], input[type=submit], input[type=button]'),
        links: pick('a'),
        inputs: [...document.querySelectorAll('input, select, textarea')].filter(vis).map((i) => `${i.tagName.toLowerCase()}[${i.type || ''}] ${i.name || i.id || ''} ${i.getAttribute('placeholder') || ''}`.trim()).slice(0, 15),
        text: (document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 600),
      };
    });
    return { url: page.url(), ...info };
  } catch (err) {
    return { url: (() => { try { return page.url(); } catch { return ''; } })(), error: err.message };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bodyText = (page) => page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
// Clicks the first of these that's visible; false if none is.
async function clickFirst(page, selectors) {
  for (const sel of selectors) {
    const el = page.locator(sel).filter({ visible: true }).first();
    if (await el.isVisible().catch(() => false)) {
      await el.click({ timeout: 10000 }).catch(() => {});
      return true;
    }
  }
  return false;
}
async function fail(page, message) { throw new SignInError(message, await diag(page)); }

const onGoogle = (url) => /^https:\/\/accounts\.google\.com\//.test(url);
const onMicrosoft = (url) => /^https:\/\/(login\.microsoftonline\.com|login\.live\.com|account\.live\.com|login\.microsoft\.com)\//.test(url);

// email -> { code, remaining } for mailboxes with an authenticator attached
// (set by server.js, which holds the encrypted secrets).
let codeLookup = async () => null;
function setCodeLookup(fn) { codeLookup = fn; }
const totpTried = new WeakMap(); // page -> codes already typed
const typedAt = new WeakMap(); // page -> when a code was last typed
const usedCodes = new Map(); // email -> last code typed anywhere (Google rejects a reused code)
// Recovery emails we put on the users we create (see gwbrowser RECOVERY_EMAIL).
const RECOVERY = [process.env.GW_RECOVERY_EMAIL || 'team@mithmill.com'].map((x) => x.toLowerCase());
const recTried = new WeakMap(); // page -> times
const hintMatches = (hint, addr) => {
  const m = /^([^•*]*)[•*]+([^•*]*)@([^•*]*)[•*]+(\.[a-z.]+)$/i.exec(hint.trim());
  if (!m) return false;
  const [local, dom] = addr.split('@');
  return local.startsWith(m[1].toLowerCase()) && local.endsWith(m[2].toLowerCase()) && dom.startsWith(m[3].toLowerCase()) && dom.endsWith(m[4].toLowerCase());
};
const challengeSince = new WeakMap();
async function recoveryStep(page, url, text, step) {
  if (!/\/challenge\//.test(url) || (recTried.get(page) || 0) >= 2) return false;
  // The box for the recovery email is already showing.
  const box = page.locator('input[type="email"]:visible, input[name="knowledgePreregisteredEmailResponse"]:visible').first();
  const hint = (/([a-z0-9]?[•*]+[a-z0-9]?@[a-z0-9]{0,3}[•*]+\.[a-z.]+)/i.exec(text) || [])[1] || '';
  const addr = RECOVERY.find((r) => hint && hintMatches(hint, r));
  if (!addr) return false;
  if (await box.isVisible().catch(() => false)) {
    recTried.set(page, (recTried.get(page) || 0) + 1);
    step('Google: confirm the recovery email');
    await box.fill(addr, { timeout: 10000 }).catch(() => {});
    await clickFirst(page, ['button:has-text("Next")', '#next button', 'div[role="button"]:has-text("Next")']);
    return true;
  }
  if (/Confirm your recovery email/i.test(text)) {
    step('Google: choose "Confirm your recovery email"');
    await clickFirst(page, ['[role="link"]:has-text("Confirm your recovery email")', 'li:has-text("Confirm your recovery email") [role="link"]', 'text=/Confirm your recovery email/i']);
    await sleep(2500);
    return true;
  }
  return false;
}
const pwAgain = new WeakMap(); // page -> times the password was typed again

// Google's authenticator challenge (/challenge/totp), or the "Try another
// way" list when Google offers something else first. true when it acted.
async function authenticatorStep(page, email, url, text, step) {
  if (!/\/challenge\/(?!pwd)/.test(url) && !/2-Step Verification|Verify it.s you|Try another way|Authenticator/i.test(text)) return false;
  const otp = await codeLookup(email).catch(() => null);
  if (!otp) return false;
  const box = page.locator('input[name="totpPin"], #totpPin, input[autocomplete="one-time-code"]').first();
  if (/\/challenge\/totp/.test(url) || await box.isVisible().catch(() => false)) {
    const tried = totpTried.get(page) || [];
    if (/Wrong code|Wrong number|incorrect/i.test(text) && tried.length >= 2) await fail(page, 'Google: the authenticator code was rejected twice. Check the 2FA key attached to this mailbox');
    // A code about to expire may arrive late: wait for the next one.
    let cur = otp;
    if (cur.remaining < 4) { await sleep(cur.remaining * 1000 + 500); cur = (await codeLookup(email)) || cur; }
    // Google won't take a code twice (one already used in this window, here or by
    // the 2FA enrollment just before): wait for the next one.
    for (let k = 0; k < 2 && (tried.includes(cur.code) || usedCodes.get(String(email).toLowerCase()) === cur.code); k += 1) {
      await sleep((cur.remaining || 30) * 1000 + 1500);
      // Google may have taken the last code and moved on while we waited.
      if (!/\/challenge\/totp/.test(page.url()) && !(await box.isVisible().catch(() => false))) return true;
      cur = (await codeLookup(email).catch(() => null)) || cur;
    }
    if (tried.includes(cur.code) || usedCodes.get(String(email).toLowerCase()) === cur.code) return false;
    usedCodes.set(String(email).toLowerCase(), cur.code);
    step('Google: authenticator code');
    if (!(await box.isVisible().catch(() => false))) return true;
    await box.fill(cur.code, { timeout: 10000 }).catch(() => {});
    totpTried.set(page, [...tried, cur.code]);
    typedAt.set(page, Date.now());
    await clickFirst(page, ['#totpNext button', '#totpNext', 'button:has-text("Next")']);
    return true;
  }
  if (/\/challenge\/(selection|ipp|dp|ootp|az)/.test(url) || /Try another way|Choose how you want to sign in/i.test(text)) {
    if (await clickFirst(page, ['[data-challengetype="6"]', 'text=/Google Authenticator/i', 'text=/authenticator app/i'])) return true;
    if (/Try another way/i.test(text) && !/Choose how you want to sign in/i.test(text)) return clickFirst(page, ['button:has-text("Try another way")', 'text=Try another way']);
  }
  return false;
}

// Signs in to Google as the mailbox on the page that's at a Google sign-in
// link, approves the app, and returns once Google sends the browser back to
// the sequencer.
// opts.newPassword(): when Google insists on a new password at first sign-in
// (new Workspace users), returns the one to set; without it that's an error.
// opts.until(url): the sign-in is over once this is true (default: off Google).
// The Workspace admin's API controls block the sequencer's Google app (sign-in itself worked).
const appBlocked = (text) => /This app is blocked|has blocked access to this app|Access blocked: .* hasn.t been granted/i.test(text || '');
const appBlockedMsg = (url) => {
  const id = (/[?&]client_id=([^&#]+)/.exec(url || '') || [])[1];
  return `Google Workspace blocks this sequencer's app ("This app is blocked"). In the domain's Google Admin console go to Security > Access and data control > API controls > Manage third-party app access, add the app${id ? ` (client ID ${decodeURIComponent(id)})` : ''} and set it to Trusted, then retry`;
};
async function google(page, email, password, step = () => {}, opts = {}) {
  const done = opts.until || ((u) => !onGoogle(u));
  step('Google: email');
  await page.waitForLoadState('domcontentloaded');
  if (!onGoogle(page.url())) await page.waitForURL(onGoogle, { timeout: 30000 }).catch(() => {});
  // An account chooser can come first.
  await clickFirst(page, ['text=Use another account']);
  // Google's current page uses a text field named "identifier"; older ones type="email" / #identifierId.
  const emailBox = page.locator('input[name="identifier"], #identifierId, input[type="email"], input[autocomplete="username"]').first();
  if (!(await emailBox.waitFor({ state: 'visible', timeout: 30000 }).then(() => true).catch(() => false))) {
    await fail(page, 'Google: the sign-in page didn\'t show an email field');
  }
  await emailBox.fill(email);
  await clickFirst(page, ['#identifierNext button', '#identifierNext', 'button:has-text("Next")']);

  step('Google: password');
  const pw = page.locator('input[type="password"][name="Passwd"], input[type="password"]').first();
  const t0 = Date.now();
  while (!(await pw.isVisible().catch(() => false))) {
    const text = await bodyText(page);
    if (/Couldn.t find your Google Account/i.test(text)) await fail(page, 'Google: no Google account with this email');
    if (/captcha|Type the text you hear or see/i.test(text) || await page.locator('#captchaimg').isVisible().catch(() => false)) await fail(page, 'Google showed a captcha before the password');
    if (/This browser or app may not be secure/i.test(text)) await fail(page, 'Google blocked the sign-in ("This browser or app may not be secure")');
    if (Date.now() - t0 > 25000) await fail(page, 'Google: the password field didn\'t appear');
    await sleep(800);
  }
  await pw.fill(password);
  await clickFirst(page, ['#passwordNext button', '#passwordNext', 'button:has-text("Next")']);

  step('Google: approve access');
  const end = Date.now() + 150000; // room to wait for a fresh authenticator code
  while (Date.now() < end) {
    await sleep(1500);
    const url = page.url();
    if (done(url)) { step('Google: done'); return; }
    const text = await bodyText(page);
    if (/Wrong password|Your password was changed/i.test(text)) await fail(page, 'Google: wrong password for this mailbox');
    if (appBlocked(text)) await fail(page, appBlockedMsg(url));
    // 2-Step Verification with an authenticator: type the mailbox's current code.
    if (await authenticatorStep(page, email, url, text, step)) continue;
    // "To continue, first verify it's you" with a password box: type the password again (twice at most).
    const again = page.locator('input[type="password"]:visible').first();
    if (/\/challenge\/pwd/.test(url) && (pwAgain.get(page) || 0) < 2 && await again.isVisible().catch(() => false)) {
      pwAgain.set(page, (pwAgain.get(page) || 0) + 1);
      step('Google: password again');
      const typed = await again.fill(password, { timeout: 10000 }).then(() => true)
        .catch(() => page.locator('input[name="Passwd"]').first().fill(password, { timeout: 10000 }).then(() => true).catch(() => false));
      if (!typed) { await sleep(3000); continue; }
      await clickFirst(page, ['#passwordNext button', '#passwordNext', 'button:has-text("Next")']);
      continue;
    }
    // First sign-in: "Welcome to your new account" (Workspace terms). Its text can read like a
    // security check, so take it before that test. "I understand" may wait for "Scroll down".
    if ((/speedbump/.test(url) && !/changepassword/.test(url)) || /Welcome to your new account/i.test(text)) {
      step('Google: accept the Workspace terms');
      const scroll = page.getByRole('button', { name: /Scroll down/i }).first();
      for (let k = 0; k < 6 && await scroll.isVisible().catch(() => false); k += 1) { await scroll.click({ timeout: 5000 }).catch(() => {}); await sleep(400); }
      await page.mouse.wheel(0, 5000).catch(() => {});
      const ok = page.getByRole('button', { name: /^I understand$/i }).first();
      if (await ok.isVisible().catch(() => false)) {
        await ok.click({ timeout: 8000 }).catch(() => ok.evaluate((b) => b.click()).catch(() => {}));
      } else {
        await clickFirst(page, ['#confirm', 'input#confirm', 'button:has-text("I understand")', 'text=I understand']);
      }
      await sleep(2500);
      continue;
    }
    // "Verify it's you" -> "Confirm your recovery email": type the account's recovery email,
    // when Google's hint (t•••@mi••••••.com) matches one we set on our users.
    if (await recoveryStep(page, url, text, step)) continue;
    // The password page itself is /challenge/pwd; any other challenge is a security check.
    // Google takes a few seconds to move on after a good code: not a block yet.
    if (Date.now() - (typedAt.get(page) || 0) < 25000 && !/Wrong code|Wrong number|incorrect/i.test(text)) continue;
    if (/\/challenge\/(?!pwd)/.test(url) || /Verify it.s you|Confirm it.s you|2-Step Verification|Get a verification code/i.test(text)) {
      // Google changes the address before the page: give it ~12 s to settle (and the
      // recovery-email step a chance) before calling it a security check.
      if (!challengeSince.has(page)) challengeSince.set(page, Date.now());
      if (Date.now() - challengeSince.get(page) < 12000) continue;
      await fail(page, 'Google asked to verify it\'s you (2-Step Verification or a security check). Attach the mailbox\'s authenticator key (2FA) on its Mailboxes page, or turn 2-Step Verification off for it, and retry');
    }
    if (opts.newPassword && (/changepassword/.test(url) || /Change password|Create a strong password/i.test(text))) {
      const boxes = page.locator('input[type="password"]');
      if (await boxes.count() >= 2) {
        step('Google: set a new password');
        const next = await opts.newPassword();
        await boxes.nth(0).fill(next);
        await boxes.nth(1).fill(next);
        await clickFirst(page, ['button:has-text("Change password")', 'button:has-text("Next")', 'button:has-text("Save")', 'input[type="submit"]']);
        await sleep(3000);
        continue;
      }
    }
    if (/changepassword|\/speedbump\/changepassword/.test(url) || /Change password|Create a strong password/i.test(text)) {
      await fail(page, 'Google wants a new password set on first sign-in. Sign in once and set it (or turn off "ask for a password change"), update the mailbox password here, and retry');
    }
    if (/This account has been disabled|Account disabled/i.test(text)) await fail(page, 'Google: this account is disabled');
    if (/isn.t verified|hasn.t verified this app/i.test(text)) {
      await clickFirst(page, ['text=Advanced', 'button:has-text("Advanced")']);
      await sleep(500);
      await clickFirst(page, ['a:has-text("unsafe")', 'text=/Go to .*\\(unsafe\\)/']);
      continue;
    }
    if (/Choose an account/i.test(text) && text.includes(email)) { await clickFirst(page, [`[data-identifier="${email}"]`, `text=${email}`]); continue; }
    // Consent: tick every permission, then Continue / Allow.
    const boxes = page.locator('input[type="checkbox"]:not(:checked)');
    for (let i = 0, n = await boxes.count(); i < n; i += 1) await boxes.nth(0).check({ force: true }).catch(() => {});
    if (await clickFirst(page, ['button:has-text("Continue")', 'button:has-text("Allow")', '#submit_approve_access', 'text=/^(Continue|Allow)$/'])) continue;
  }
  await fail(page, 'Google: the sign-in didn\'t finish in time');
}

// Same for Microsoft (Microsoft 365 / Outlook).
// Microsoft doesn't know this email (wrong address, a new account or domain
// that hasn't reached Microsoft yet, or a domain that's on Google).
const notFound = (text) => /couldn.t find an account|doesn.t exist|isn.t in our system|username may be incorrect/i.test(text);
const NOT_FOUND = 'Microsoft doesn\'t recognise this email ("username may be incorrect"). Check the address exists in the Microsoft 365 tenant (new users and domains can take a few hours to reach Microsoft sign-in), then retry';

async function microsoft(page, email, password, step = () => {}) {
  step('Microsoft: email');
  await page.waitForLoadState('domcontentloaded');
  if (!onMicrosoft(page.url())) await page.waitForURL(onMicrosoft, { timeout: 30000 }).catch(() => {});
  // Microsoft shows either the email box or, when the sequencer passes a login hint
  // (ManyReach, …), "Pick an account" with the mailbox as a tile. Click the mailbox's
  // tile when it's there (that goes straight to the password), else "Use another account".
  const emailBox = page.locator('input[name="loginfmt"], input[type="email"]').first();
  const t1 = Date.now();
  let picked = false;
  for (;;) {
    if (await emailBox.isVisible().catch(() => false)) break;
    const tile = page.locator(`[data-test-id="${email}"]`).or(page.locator('[role="button"], button').filter({ hasText: email })).first();
    if (await tile.isVisible().catch(() => false)) { await tile.click().catch(() => {}); picked = true; break; }
    const other = page.locator('#otherTile').or(page.getByText('Use another account', { exact: true })).first();
    if (await other.isVisible().catch(() => false)) await other.click().catch(() => {});
    if (Date.now() - t1 > 30000) await fail(page, 'Microsoft: the sign-in page didn\'t show an email field');
    await sleep(800);
  }
  if (!picked) {
    await emailBox.fill(email);
    await clickFirst(page, ['#idSIButton9', 'input[type="submit"]', 'button:has-text("Next")']);
  }

  step('Microsoft: password');
  const pw = page.locator('input[name="passwd"], input[type="password"]').first();
  // Microsoft's email page already has a (hidden) password box, so wait for
  // the real password step ("Enter password") or Microsoft's answer.
  const t0 = Date.now();
  for (;;) {
    const text = await bodyText(page);
    if (notFound(text)) await fail(page, NOT_FOUND);
    if (/Enter password|Enter your password/i.test(text) && await pw.isVisible().catch(() => false)) break;
    if (Date.now() - t0 > 25000) {
      if (await pw.isVisible().catch(() => false)) break;
      await fail(page, 'Microsoft: the password field didn\'t appear');
    }
    await sleep(800);
  }
  await pw.fill(password);
  await clickFirst(page, ['#idSIButton9', 'input[type="submit"]', 'button:has-text("Sign in")']);

  step('Microsoft: approve access');
  const end = Date.now() + 90000;
  while (Date.now() < end) {
    await sleep(1500);
    const url = page.url();
    if (!onMicrosoft(url)) { step('Microsoft: done'); return; }
    const text = await bodyText(page);
    if (/password is incorrect|account or password is incorrect/i.test(text)) await fail(page, 'Microsoft: wrong password for this mailbox');
    if (notFound(text)) await fail(page, NOT_FOUND);
    if (/Update your password|password has expired/i.test(text)) await fail(page, 'Microsoft wants the password changed. Change it, update it here, and retry');
    if (/Approve sign in request|Enter code|Verify your identity|Authenticator/i.test(text)) await fail(page, 'Microsoft asked for MFA (Authenticator / code). Turn off MFA / Security defaults for this mailbox and retry');
    if (/Need admin approval|Approval required|requires admin approval/i.test(text)) await fail(page, 'Microsoft: the tenant admin must approve the sequencer\'s app (Entra ID → Enterprise applications → consent)');
    if (/Your account has been locked|account is locked|sign-in was blocked/i.test(text)) await fail(page, 'Microsoft: this account is locked or sign-in is blocked');
    if (/More information required|Let.s keep your account secure|Protect your account/i.test(text)) {
      if (await clickFirst(page, ['#btnAskLater', 'a:has-text("Skip setup")', 'text=Skip for now', 'a:has-text("Ask later")'])) continue;
      await fail(page, 'Microsoft requires MFA setup for this mailbox. Turn off Security defaults / MFA registration for it and retry');
    }
    if (/Pick an account/i.test(text) && text.toLowerCase().includes(email.toLowerCase())) { await clickFirst(page, [`[data-test-id="${email}"]`, `text=${email}`]); continue; }
    if (/Stay signed in\?/i.test(text)) { await clickFirst(page, ['#idBtn_Back', '#declineButton', 'button:has-text("No")', 'input[value="No"]']); continue; }
    if (/Permissions requested|wants to|Accept/i.test(text)) {
      const consent = page.locator('input[type="checkbox"]:not(:checked)');
      for (let i = 0, n = await consent.count(); i < n; i += 1) await consent.nth(0).check({ force: true }).catch(() => {});
      if (await clickFirst(page, ['#idSIButton9', 'input[value="Accept"]', 'button:has-text("Accept")'])) continue;
    }
    await clickFirst(page, ['#idSIButton9']);
  }
  await fail(page, 'Microsoft: the sign-in didn\'t finish within 90 seconds');
}

// Opens a sign-in link and signs in as the mailbox; returns where the
// browser ended up (the sequencer's page).
// A later Google consent page after the sign-in (e.g. Instantly's own "Sign in to instantly.ai /
// You'll share this info" step once Gmail access is granted): pick the account, tick, Continue.
// Returns true when it clicked something.
async function googleConsent(page, email) {
  const url = page.url();
  if (!onGoogle(url) || !/\/signin\/oauth|\/o\/oauth2|consent|accountchooser/.test(url)) return false;
  const text = await bodyText(page);
  if (appBlocked(text)) await fail(page, appBlockedMsg(url));
  if (email && /Choose an account/i.test(text) && text.includes(email)) return clickFirst(page, [`[data-identifier="${email}"]`, `text=${email}`]);
  const boxes = page.locator('input[type="checkbox"]:not(:checked)');
  for (let i = 0, n = await boxes.count(); i < n; i += 1) await boxes.nth(0).check({ force: true }).catch(() => {});
  return clickFirst(page, ['button:has-text("Continue")', 'button:has-text("Allow")', '#submit_approve_access', 'text=/^(Continue|Allow)$/']);
}

async function completeSignIn(page, url, provider, email, password, step) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  if (provider === 'google') {
    await google(page, email, password, step);
    // The sequencer may send the browser back to Google for a second consent: take it.
    for (let i = 0; i < 12; i += 1) {
      await sleep(1500);
      if (await googleConsent(page, email)) { step('Google: second consent'); await sleep(2500); }
      else if (!onGoogle(page.url())) break;
    }
  } else await microsoft(page, email, password, step);
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
  return { url: page.url(), text: (await bodyText(page)).slice(0, 400) };
}

module.exports = { appBlocked, appBlockedMsg, googleConsent,
  usedCodes, launch, newPage, diag, clickFirst, completeSignIn, google, microsoft, SignInError, sleep, bodyText, fail, setCodeLookup };

// The browser part of the automatic Google Workspace setup: signs in to the
// Admin console as the domain's admin (headless, on our server), gets through
// the first-sign-in screens (welcome, terms), opens the domain verification
// page and reads the TXT code Google shows there. Once the code is in DNS
// (addTxt), it clicks Verify. Every failure keeps what was on screen.
const signin = require('./signin');
const totp = require('./totp');

const { sleep, bodyText, clickFirst, diag, SignInError } = signin;
const ADMIN = 'https://admin.google.com';
// Never let one browser call stall the whole walk: give up on it after ms.
const within = (p, ms, fallback) => Promise.race([
  Promise.resolve(p).catch(() => fallback),
  new Promise((r) => setTimeout(() => r(fallback), ms)),
]);
const onAdmin = (u) => /^https:\/\/admin\.google\.com\//.test(u);
const TOKEN = /google-site-verification=[A-Za-z0-9_-]{20,}/;

// Screens that come once on a new account or console: accept and move on.
// Google's buttons are often <div role="button"> (e.g. "ACCEPT TERMS OF SERVICE" on a
// reseller-created workspace's first sign-in), so each wording is tried both ways.
const ACCEPT_WORDS = ['Accept terms of service', 'Accept Terms', 'I understand', 'Accept', 'I agree', 'Agree', 'I accept',
  'Get started', 'Got it', 'Not now', 'Skip', 'No thanks', 'Dismiss', 'Done'];
const ACCEPT = ['#confirm', ...ACCEPT_WORDS.flatMap((w) => [`button:has-text("${w}")`, `[role="button"]:has-text("${w}")`])];

async function findToken(page) {
  const text = await bodyText(page);
  const m = text.match(TOKEN);
  if (m) return m[0];
  // The code can sit in an input or a copy box rather than in the text.
  return page.evaluate((src) => {
    const re = new RegExp(src);
    for (const el of document.querySelectorAll('input, textarea, [data-value], code, pre')) {
      const v = el.value || el.getAttribute('data-value') || el.textContent || '';
      const m2 = v.match(re);
      if (m2) return m2[0];
    }
    return null;
  }, TOKEN.source).catch(() => null);
}

// Google's controls are often <div role="button|link|tab"> or spans inside one:
// match the wording on any of them.
const clickable = (words) => words.flatMap((w) => [
  `button:has-text("${w}")`, `[role="button"]:has-text("${w}")`, `[role="link"]:has-text("${w}")`,
  `a:has-text("${w}")`, `[role="menuitem"]:has-text("${w}")`, `[role="tab"]:has-text("${w}")`,
]);

// What each screen looked like, so a failure shows the whole path (and a screenshot).
async function snap(page) {
  return page.evaluate(() => {
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const txt = (el) => (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    const pick = (sel, n) => [...new Set([...document.querySelectorAll(sel)].filter(vis).map(txt).filter(Boolean))].slice(0, n);
    return {
      url: location.href.replace(/[?#].*$/, ''),
      h: pick('h1, h2, h3, [role="heading"]', 8),
      b: pick('button, [role="button"], [role="link"], a, [role="tab"]', 30),
    };
  }).catch(() => ({ url: page.url() }));
}
// Clicks a visible button by its exact name and says how it went: a normal
// click, then clicking the button itself (something may be covering it), then Enter.
async function press(page, names) {
  for (const name of names) {
    const el = page.getByRole('button', { name, exact: true }).filter({ visible: true }).last();
    if (!(await within(el.isVisible(), 4000, false))) continue;
    const disabled = await el.evaluate((b) => b.disabled || b.getAttribute('aria-disabled') === 'true').catch(() => null);
    let err = '';
    if (await el.click({ timeout: 5000 }).then(() => true).catch((e) => { err = String(e.message).split('\n').slice(0, 3).join(' ').slice(0, 300); return false; })) return { name, how: 'click', disabled };
    // Something covers it (an open drop-down, a banner): click the button itself.
    if (await el.evaluate((b) => { b.click(); return true; }).catch(() => false)) return { name, how: 'direct', disabled, err };
    if (await el.focus({ timeout: 3000 }).then(() => page.keyboard.press('Enter')).then(() => true).catch(() => false)) return { name, how: 'enter', disabled, err };
    return { name, how: 'failed', disabled, err };
  }
  return null;
}

async function failWith(page, message, trail) {
  let d;
  for (let k = 0; k < 3; k += 1) { d = await within(diag(page), 15000, { error: 'the page didn\'t answer' }); if (!d.error) break; await sleep(2000); }
  const shot = await within(page.screenshot({ type: 'jpeg', quality: 45, timeout: 15000, animations: 'disabled' }).then((b) => b.toString('base64')), 20000, null);
  throw new SignInError(message, { ...d, trail: trail.slice(-25), shot });
}

// After the TXT record is in DNS: on Google's setup wizard, tick "I added the
// record" (a checkbox) and Continue; in the older Admin console flow, click Verify.
async function clickVerify(page) {
  const done = async () => {
    const text = await within(bodyText(page), 8000, '');
    return /\bverified\b|Verification successful|You.ve verified|domain is verified/i.test(text)
      && !/couldn.t verify|not verified|unverified|verify you own/i.test(text);
  };
  for (let k = 0; k < 6; k += 1) {
    // The confirmation tick box ("I added the verification record" or similar).
    for (const sel of ['[role="checkbox"][aria-checked="false"]', 'input[type="checkbox"]:not(:checked)',
      'label:has-text("added")', 'text=/I.ve added|I have added|I added/i']) {
      const el = page.locator(sel).filter({ visible: true }).first();
      if (await within(el.isVisible(), 5000, false)) { await within(el.click({ timeout: 10000 }), 15000); await sleep(1500); break; }
    }
    if (await clickFirst(page, clickable(['Continue', 'Verify my domain', 'Verify domain', 'Confirm', 'Verify', 'Next']))) {
      await sleep(10000);
      if (await done()) return true;
      // The wizard moved on to the Gmail (MX) step: verification went through.
      const now = await within(bodyText(page), 8000, '');
      if (/activate Gmail|Set up Gmail|MX record/i.test(now) && !TOKEN.test(now) && !/Verify you own/i.test(now)) return true;
    }
    await sleep(5000);
  }
  return false;
}

// Walks from the Admin console to the verification code, up to ~5 minutes.
async function reachToken(page, domain, step, { trustVerified = true, out = {} } = {}) {
  // The Domains page's "Verify domain" opens Google's setup wizard on
  // workspace.google.com/u/0/getsetup, which offers "Sign in to Cloudflare" or
  // "Other verification options" (the manual TXT record we want).
  const tries = [
    `${ADMIN}/ac/domains/manage`,
    'https://workspace.google.com/u/0/getsetup',
    `${ADMIN}/ac/signup/setup/v2/verify`,
    `${ADMIN}/ac/home`,
  ];
  const trail = [];
  const t0 = Date.now();
  out.trail = trail;
  const note = async (what) => { trail.push({ ...(await within(snap(page), 8000, { url: page.url() })), what, t: Math.round((Date.now() - t0) / 1000) }); };
  const end = Date.now() + 300000;
  let i = 0;
  let lastGo = 0;
  let lastUrl = '';
  let lastNote = Date.now();
  const clicks = new Map(); // selector+url -> times clicked, so one control isn't clicked forever
  const click = async (list, what) => {
    for (const sel of list) {
      const key = `${page.url()} ${sel}`;
      if ((clicks.get(key) || 0) >= 3) continue;
      // The first *visible* match: a hidden copy earlier in the page mustn't hide the real one.
      const el = page.locator(sel).filter({ visible: true }).first();
      if (await within(el.isVisible(), 5000, false)) {
        clicks.set(key, (clicks.get(key) || 0) + 1);
        await note(`${what}: ${sel}`);
        await within(el.click({ timeout: 10000 }), 15000);
        return true;
      }
    }
    return false;
  };
  await sleep(3000);
  // Straight to the Domains page; the home page and setup tool are the fallbacks.
  await note(`goto ${tries[0]}`);
  await within(page.goto(tries[0], { waitUntil: 'domcontentloaded' }), 45000);
  i = 1;
  lastGo = Date.now();
  await sleep(6000);
  while (Date.now() < end) {
    // A new page is progress: give it time before trying the next known page.
    if (page.url() !== lastUrl) { lastUrl = page.url(); lastGo = Math.max(lastGo, Date.now() - 5000); await sleep(2500); await note('page'); }
    if (Date.now() - lastNote > 30000) { lastNote = Date.now(); await note('still looking'); }
    const token = await within(findToken(page), 10000, null);
    if (token) { await note('code found'); return token; }
    const text = await within(bodyText(page), 8000, '');
    // "Verified" on a page is only a hint (the reseller platform's status confirms it), and
    // it's ignored when an earlier run trusted it and the domain still wasn't verified.
    // Google's own setup page says it outright: "You verified example.com".
    if (new RegExp(`You verified ${domain.replace(/\./g, '\\.')}`, 'i').test(text)) {
      await note('Google says: You verified the domain');
      return 'verified';
    }
    if (trustVerified && new RegExp(`${domain.replace(/\./g, '\\.')}[^\\n]{0,80}\\bVerified\\b`, 'i').test(text) && !/unverified|not verified|verify your domain/i.test(text)) {
      await note('looks verified');
      return 'verified';
    }
    // First-run screens and terms
    if (await click(ACCEPT, 'accept')) { await sleep(3000); continue; }
    // The way to the code: "Verify domain" next to the domain (Domains page, home
    // banner or the setup tool), then the manual TXT method rather than signing in
    // to the DNS host ("Switch verification method", "verify manually", "TXT").
    step('Admin console: open domain verification');
    if (await click([
      ...clickable(['Switch to manual', 'Other verification options', 'Other options', 'Switch verification method', 'Verify manually', 'Use a different method',
        'Manual verification', 'Add a TXT record', 'TXT record', 'Verify with a TXT record', 'Use a TXT record']),
      ...['TXT record', 'TXT'].flatMap((w) => [`[role="radio"]:has-text("${w}")`, `label:has-text("${w}")`, `[role="option"]:has-text("${w}")`]),
      'text=/Switch to manual/i',
      `text=/Verify ${domain.replace(/\./g, '\\.')}/i`,
      ...clickable(['Verify domain', 'Verify your domain', 'Protect', 'Verify']),
      ...clickable(['Get started', 'Continue', 'Next']),
    ], 'click')) { await sleep(3500); continue; }
    // Nothing to click: try the next known page.
    if (Date.now() - lastGo > 20000 && i < tries.length) {
      await note(`goto ${tries[i]}`);
      await within(page.goto(tries[i], { waitUntil: 'domcontentloaded' }), 45000);
      i += 1;
      lastGo = Date.now();
      await sleep(6000);
      continue;
    }
    if (i >= tries.length && Date.now() - lastGo > 30000) break;
    await sleep(2000);
  }
  return await failWith(page, 'Admin console: couldn\'t find the domain verification code', trail);
}

// -> { token, clicked, newPassword? } (token 'verified' when Google already says so)
async function verifyDomain({ email, password, domain, addTxt, newPassword, trustVerified = true, step = () => {} }) {
  const browser = await launchGuarded(12);
  step = trackStep(browser, step);
  let changed = null;
  try {
    const page = await signin.newPage(browser);
    step('Admin console: sign in');
    await page.goto(`${ADMIN}/`, { waitUntil: 'domcontentloaded' });
    await signin.google(page, email, password, step, {
      until: onAdmin,
      newPassword: async () => { changed = await newPassword(); return changed; },
    });
    await sleep(4000);
    const seen = {};
    const token = await reachToken(page, domain, step, { trustVerified, out: seen });
    if (token === 'verified') return { token, clicked: false, newPassword: changed, trail: seen.trail.slice(-25) };
    step('Cloudflare: verification TXT');
    await addTxt(token);
    // Give DNS a moment, then ask Google to check.
    await sleep(20000);
    step('Admin console: Verify');
    const confirmed = await clickVerify(page);
    // Keep what the last screen showed (and a picture when Google didn't confirm).
    const last = { ...(await within(snap(page), 8000, { url: page.url() })), what: confirmed ? 'confirmed' : 'not confirmed after Continue' };
    let shot = null;
    if (!confirmed) shot = await within(page.screenshot({ type: 'jpeg', quality: 45 }).then((b) => b.toString('base64')), 15000, null);
    const text = confirmed ? '' : (await within(bodyText(page), 8000, '')).slice(0, 3000);
    return { token, clicked: true, confirmed, newPassword: changed, trail: [...seen.trail.slice(-24), last], shot, text };
  } finally {
    await closeGuarded(browser);
  }
}


// Each browser run has a time limit: past it the browser is closed (every
// pending step then fails) and the run ends with a clear error, so one stuck
// page can't hold up the setups queued behind it.
async function launchGuarded(minutes) {
  const browser = await signin.launch();
  browser.guard = setTimeout(() => {
    browser.timedOut = minutes;
    console.warn(`[gwbrowser] run took over ${minutes} minutes: closing the browser`);
    browser.close().catch(() => {});
  }, minutes * 60e3);
  // A frozen browser (out of memory) stops making progress: close it after 12 quiet minutes.
  browser.lastAt = Date.now();
  browser.idleGuard = setInterval(() => {
    if (Date.now() - browser.lastAt < 12 * 60e3) return;
    clearInterval(browser.idleGuard);
    browser.timedOut = `${minutes} (no progress for 12 minutes)`;
    console.warn(`[gwbrowser] no progress for 12 minutes${browser.lastStep ? ` (last step: ${browser.lastStep})` : ''}: closing the browser`);
    browser.close().catch(() => {});
  }, 60e3);
  return browser;
}
const trackStep = (browser, step) => (t) => { browser.lastStep = t; browser.lastAt = Date.now(); step(t); };
async function closeGuarded(browser) {
  clearTimeout(browser.guard);
  clearInterval(browser.idleGuard);
  await browser.close().catch(() => {});
  if (browser.timedOut) throw new SignInError(`Timed out: the Admin console run took over ${browser.timedOut} minutes${browser.lastStep ? ` (last step: ${browser.lastStep})` : ''}`, {});
}

// ------------------------------------------------------------- 2FA

const MYACCOUNT = 'https://myaccount.google.com';
const onMyAccount = (u) => /^https:\/\/myaccount\.google\.com\//.test(u);
// Google's setup key: 32 letters in groups of 4 ("abcd efgh …").
const KEY = /\b(?:[a-z2-7]{4}\s){7}[a-z2-7]{4}/i;

// Google asks for the password again before security settings.
async function reauth(page, password) {
  const pw = page.locator('input[type="password"]').first();
  if (/accounts\.google\.com/.test(page.url()) && await pw.isVisible().catch(() => false)) {
    const ok = await pw.fill(password, { timeout: 10000 }).then(() => true).catch(() => false);
    if (!ok) return false;
    await clickFirst(page, ['#passwordNext button', '#passwordNext', 'button:has-text("Next")']);
    await sleep(4000);
    return true;
  }
  return false;
}

async function signedIn(page, url, { email, password, step, newPassword, until }) {
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await sleep(2000);
  if (/accounts\.google\.com/.test(page.url())) {
    await signin.google(page, email, password, step, { until, newPassword });
    await sleep(3000);
  }
}

// Adds an authenticator app to the account (through "Can't scan it?") and turns
// 2-Step Verification on. -> { cfg (the TOTP secret), newPassword? }
// saveSecret(cfg) runs as soon as Google accepts the first code.
async function enroll2fa({ email, password, newPassword, saveSecret, step = () => {} }) {
  const browser = await launchGuarded(10);
  step = trackStep(browser, step);
  let pass = password;
  let changed = null;
  try {
    const page = await signin.newPage(browser);
    step('2FA: sign in');
    await signedIn(page, `${MYACCOUNT}/two-step-verification/authenticator`, {
      email, password, step, until: onMyAccount,
      newPassword: async () => { changed = await newPassword(); pass = changed; return changed; },
    });
    let cfg = null;
    let codeSent = false;
    const end = Date.now() + 180000;
    while (Date.now() < end && !codeSent) {
      if (await reauth(page, pass)) continue;
      const text = await bodyText(page);
      if (!cfg) {
        // The key sits in its own element; the page text is the fallback.
        const own = await page.evaluate(() => {
          for (const el of document.querySelectorAll('strong, b, span, div, code, p, li')) {
            const t = (el.textContent || '').trim();
            if (/^(?:[a-z2-7]{4}\s){7}[a-z2-7]{4}$/i.test(t) && el.getBoundingClientRect().width > 0) return t;
          }
          return null;
        }).catch(() => null);
        const m = own ? [own] : text.match(KEY);
        if (m) {
          cfg = { secret: totp.base32Encode(totp.base32Decode(m[0])), digits: 6, period: 30, algorithm: 'SHA1' };
          step('2FA: key read');
          await clickFirst(page, ['button:has-text("Next")', 'text=/^Next$/']);
          await sleep(2000);
          continue;
        }
        if (await clickFirst(page, ['text=/Can.t scan it/i', 'button:has-text("Can\'t scan")'])) { await sleep(2000); continue; }
        if (await clickFirst(page, ['button:has-text("Set up authenticator")', 'text=/^Set up authenticator$/', 'button:has-text("Add authenticator app")',
          'button:has-text("Get started")', 'button:has-text("Set up")'])) { await sleep(3000); continue; }
        if (/Change authenticator app/i.test(text)) {
          throw new SignInError('2FA: this account already has an authenticator app. Attach its key on the Mailboxes page instead', await diag(page));
        }
      } else {
        const box = page.locator('input[type="text"]:visible, input[type="tel"]:visible, input[autocomplete="one-time-code"]:visible').first();
        if (await box.isVisible().catch(() => false)) {
          step('2FA: confirm code');
          const c = totp.current(cfg);
          if (c.remaining < 5) await sleep(c.remaining * 1000 + 500);
          const typed = totp.code(cfg);
          await box.fill(typed);
          signin.usedCodes.set(String(email).toLowerCase(), typed);
          await clickFirst(page, ['button:has-text("Verify")', 'button:has-text("Next")', 'text=/^Verify$/']);
          await sleep(5000);
          const after = await bodyText(page);
          if (/Wrong code|incorrect|Try again/i.test(after)) throw new SignInError('2FA: Google refused the authenticator code', await diag(page));
          codeSent = true;
          break;
        }
        await clickFirst(page, ['button:has-text("Next")']);
      }
      await sleep(2000);
    }
    if (!codeSent) throw new SignInError('2FA: couldn\'t get through the authenticator setup', await diag(page));
    await saveSecret(cfg, changed);

    // Turn 2-Step Verification on (the authenticator is the second step).
    step('2FA: turn on 2-Step Verification');
    await page.goto(`${MYACCOUNT}/signinoptions/twosv`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    const end2 = Date.now() + 120000;
    while (Date.now() < end2) {
      await sleep(2500);
      if (await reauth(page, pass)) continue;
      const text = await bodyText(page);
      if (/2-Step Verification is on|Turn off 2-Step Verification|^\s*Turn off\s*$/im.test(text) && !/Turn on 2-Step Verification/i.test(text)) return { cfg, newPassword: changed };
      if (/phone number|Add a phone/i.test(text) && !/Authenticator/i.test(text)) {
        throw new SignInError('2FA: the authenticator is added, but Google wants a phone number before turning 2-Step Verification on', await diag(page));
      }
      if (await clickFirst(page, ['button:has-text("Turn on 2-Step Verification")', 'button:has-text("Turn on")', 'button:has-text("Done")',
        'button:has-text("Got it")', 'button:has-text("Skip")'])) continue;
    }
    throw new SignInError('2FA: the authenticator is added, but 2-Step Verification didn\'t turn on', await diag(page));
  } finally {
    await closeGuarded(browser);
  }
}

// ------------------------------------------------------------- DKIM

class NotYet extends Error {}
const DKIM = /v=DKIM1;\s*k=rsa;\s*p=[A-Za-z0-9+/=]{100,}/;

// Admin console → Apps → Google Workspace → Gmail → Authenticate email:
// generates the DKIM key, adds it in DNS (addTxt(name, value)), starts
// authentication. NotYet when Google doesn't offer DKIM yet (new domains
// wait up to 48 hours after Gmail is on).
async function setupDkim({ email, password, domain, addTxt, step = () => {} }) {
  const browser = await launchGuarded(10);
  step = trackStep(browser, step);
  try {
    const page = await signin.newPage(browser);
    step('DKIM: sign in');
    await signedIn(page, `${ADMIN}/ac/apps/gmail/authenticateemail`, { email, password, step, until: onAdmin });
    if (!/authenticateemail/.test(page.url())) await page.goto(`${ADMIN}/ac/apps/gmail/authenticateemail`, { waitUntil: 'domcontentloaded' }).catch(() => {});
    let added = false;
    let generated = 0;
    let accepts = 0;
    let started = 0;
    const trail = [];
    const note = async (what) => { trail.push({ ...(await within(snap(page), 8000, { url: page.url() })), what }); };
    const end = Date.now() + 240000;
    while (Date.now() < end) {
      await sleep(3000);
      const text = await within(bodyText(page), 8000, '');
      if (/Authenticating email with DKIM|Status:\s*Authenticating/i.test(text) && !/Not authenticating/i.test(text)) {
        step('DKIM: authenticating');
        return { added };
      }
      const m = text.match(DKIM) || [await page.evaluate((src) => {
        const re = new RegExp(src);
        for (const el of document.querySelectorAll('input, textarea, [data-value]')) {
          if (!(el.getBoundingClientRect().width > 0)) continue; // only what's on screen
          const v = (el.value || el.getAttribute('data-value') || '').replace(/\s+/g, '');
          const x = v.match(re);
          if (x) return x[0];
        }
        return null;
      }, DKIM.source).catch(() => null)].filter(Boolean)[0];
      if (m && !added) {
        const value = (Array.isArray(m) ? m[0] : m).replace(/\s+/g, '');
        const sel = (text.match(/\b([a-z0-9-]+)\._domainkey\b/i) || [null, 'google'])[1];
        step('DKIM: add to DNS');
        await note('key shown');
        await addTxt(`${sel}._domainkey.${domain}`, value, sel);
        added = true;
        await sleep(20000);
        continue;
      }
      if (added) {
        const r = await press(page, ['Start authentication', 'START AUTHENTICATION']);
        if (r || await clickFirst(page, ['button:has-text("Start authentication")', '[role="button"]:has-text("Start authentication")', 'text=/^Start authentication$/i'])) {
          started += 1; await note(`pressed Start authentication (${started})`); await sleep(10000);
          if (started >= 2) await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
          continue;
        }
      }
      // No key on screen yet: "Generate new record" -> the dialog's "Generate" (2048 bits, selector google).
      if (!added && generated < 4) {
        const dialog = page.locator('[role="dialog"], [role="alertdialog"]').filter({ visible: true }).last();
        if (await within(dialog.isVisible(), 2000, false)) {
          const g = dialog.getByRole('button', { name: /^generate$/i }).first();
          if (await within(g.isVisible(), 3000, false)) {
            await g.click({ timeout: 10000 }).catch(() => g.evaluate((x) => x.click()).catch(() => {}));
            generated += 1; step('DKIM: generating the key'); await note('pressed Generate in the dialog'); await sleep(6000);
            continue;
          }
        }
        const r = await press(page, ['Generate new record', 'GENERATE NEW RECORD']);
        if (r || await clickFirst(page, ['button:has-text("Generate new record")', '[role="button"]:has-text("Generate new record")', 'text=/Generate new record/i'])) {
          step('DKIM: generate new record'); await note('pressed Generate new record'); await sleep(3000);
          continue;
        }
      }
      if (/48 hours|72 hours|not available yet|isn.t available/i.test(text) && !added) {
        await note('not offered');
        throw Object.assign(new NotYet('Google doesn\'t offer DKIM for this domain yet (new domains wait up to 48 hours)'), { diag: { ...(await diag(page)), trail } });
      }
      // Banners and first-visit dialogs, a few times only (they mustn't block Generate).
      if (accepts < 4 && await clickFirst(page, ACCEPT)) { accepts += 1; continue; }
    }
    if (!added) throw Object.assign(new NotYet('The DKIM page didn\'t offer a key yet'), { diag: { ...(await diag(page)), trail } });
    throw new SignInError('DKIM: the key is in DNS but "Start authentication" didn\'t go through', { ...(await diag(page)), trail });
  } finally {
    await closeGuarded(browser);
  }
}

// ------------------------------------------------------- app access

// Admin console → Security → API controls → Manage Third-Party App Access:
// adds the app by its OAuth client ID and marks it Trusted for the whole
// domain, so its Google sign-in isn't blocked. -> { already }
async function trustApp({ email, password, clientId, step = () => {} }) {
  const browser = await launchGuarded(10);
  step = trackStep(browser, step);
  const LIST = `${ADMIN}/ac/owl/list?tab=configuredApps`;
  try {
    const page = await signin.newPage(browser);
    step('App access: sign in');
    await signedIn(page, LIST, { email, password, step, until: onAdmin });
    if (!/\/ac\/owl/.test(page.url())) await page.goto(LIST, { waitUntil: 'domcontentloaded' }).catch(() => {});
    let searched = false;
    let picked = false;
    let trusted = false;
    const end = Date.now() + 180000;
    while (Date.now() < end) {
      await sleep(2500);
      const text = await bodyText(page);
      if (await clickFirst(page, ACCEPT.filter((x) => !/Done/.test(x)))) continue;
      // The search box in the "Configure new app" dialog.
      const box = page.locator('input[type="search"]:visible, input[aria-label*="Search" i]:visible, input[placeholder*="client ID" i]:visible, input[placeholder*="Search" i]:visible').first();
      if (!searched && await box.isVisible().catch(() => false)) {
        step('App access: search the client ID');
        await box.fill(clientId);
        await box.press('Enter').catch(() => {});
        await clickFirst(page, ['button:text-is("Search")', '[aria-label="Search"]']);
        searched = true;
        continue;
      }
      if (!searched) {
        if (await clickFirst(page, ['button:has-text("Configure new app")', 'text=/Configure new app/i', 'button:has-text("Add app")'])) {
          await sleep(1500);
          await clickFirst(page, ['text=/OAuth App Name Or Client ID/i', '[role="menuitem"]:has-text("Client ID")']);
          continue;
        }
        continue;
      }
      if (!picked) {
        // A search result row, then "Select".
        if (await clickFirst(page, [`text=${clientId}`, '[role="dialog"] [role="row"] >> nth=1', '[role="dialog"] [role="listitem"]'])) {
          await sleep(1500);
          picked = await clickFirst(page, ['button:text-is("Select")', 'button:has-text("Select")']) || true;
          continue;
        }
        if (/No results|not found/i.test(text)) throw new SignInError('App access: Google found no app with this client ID', await diag(page));
        continue;
      }
      // Scope (whole domain) → Continue, access → Trusted → Continue → Finish.
      if (await clickFirst(page, ['button:has-text("Finish")'])) { step('App access: trusted'); await sleep(4000); return { already: false }; }
      if (!trusted && await clickFirst(page, ['[role="radio"]:has-text("Trusted")', 'label:has-text("Trusted")', 'text=/^Trusted/'])) { trusted = true; await sleep(800); }
      if (await clickFirst(page, ['button:text-is("Continue")', 'button:has-text("Continue")'])) continue;
      if (trusted && !/Continue|Finish/i.test(text)) return { already: false };
    }
    throw new SignInError('App access: couldn\'t finish marking the app Trusted', await diag(page));
  } finally {
    await closeGuarded(browser);
  }
}


// ------------------------------------------------------------- users

// Admin console → Directory → Users → Add new user, once per user, signed in
// as the domain's admin. created(u) is called after each one Google accepts
// (or that already exists). Up to `max` users per run.
// Recovery (secondary) email put on every user we add.
const RECOVERY_EMAIL = process.env.GW_RECOVERY_EMAIL || 'team@mithmill.com';

// Turns off "Ask for a password change at the next sign-in" wherever it shows.
async function noForcedChange(page) {
  for (const sw of [page.getByRole('switch', { name: /password change|change password/i }), page.getByRole('checkbox', { name: /password change|change password/i })]) {
    const el = sw.filter({ visible: true }).first();
    if (await within(el.isVisible(), 3000, false)) {
      const on = await el.getAttribute('aria-checked', { timeout: 5000 }).catch(() => null);
      if (on === 'true' || (on === null && await el.isChecked({ timeout: 5000 }).catch(() => false))) await el.click({ timeout: 10000 }).catch(() => el.evaluate((x) => x.click()).catch(() => {}));
    }
  }
}

// Users -> the user -> Reset password: "Create password", type it, no forced change, Reset.
async function resetPassword(page, { addr, name, password, adminPassword, note, step, wait = 480000, trail = [] }) {
  const USERS = `${ADMIN}/ac/users`;
  step(`Users: ${addr}: setting the password`);
  await within(page.goto(USERS, { waitUntil: 'domcontentloaded' }), 45000);
  await sleep(5000);
  let typed = false;
  let pressed = false;
  let lastLoad = Date.now();
  let tries = 0;
  let opened = false;
  let resets = 0;
  let nameTry = 0;
  let openedAt = 0;
  const end = Date.now() + wait;
  while (Date.now() < end) {
    if (await reauth(page, adminPassword)) continue;
    const text = await within(bodyText(page), 8000, '');
    if (pressed && /password (has been |was )?(reset|changed|updated)|reset (the )?password for|new password|Copy password/i.test(text)) {
      await note(`${addr}: password set`);
      await press(page, ['Done', 'Close', 'Dismiss', 'OK']);
      return true;
    }
    // The Reset password dialog.
    const create = page.locator('[role="radio"]:has-text("Create password"), label:has-text("Create password"), [role="radio"]:has-text("Create a password")').filter({ visible: true }).first();
    const box = page.locator('input[type="password"]').filter({ visible: true }).first();
    if (!typed && (await within(create.isVisible(), 3000, false) || await within(box.isVisible(), 3000, false))) {
      if (await within(create.isVisible(), 2000, false)) { await create.click({ timeout: 10000 }).catch(() => create.evaluate((x) => x.click()).catch(() => {})); await sleep(1000); }
      if (await within(box.isVisible(), 5000, false)) {
        await box.fill(password, { timeout: 10000 }).catch(() => {});
        await noForcedChange(page);
        typed = true;
        await note(`${addr}: new password typed`);
      }
      continue;
    }
    if (typed && !pressed) {
      const r = await press(page, ['Reset', 'Reset password', 'Save', 'Change password']);
      await note(`${addr}: pressed ${JSON.stringify(r)}`);
      if (r) { pressed = true; await sleep(5000); continue; }
    }
    // Opened another account (same name): back to the list, the next one is tried.
    if (!typed && opened && Date.now() - openedAt > 15000 && !(text.toLowerCase().includes(addr.toLowerCase()) || new RegExp(`(^|[^a-z0-9.])${addr.split('@')[0].replace(/[.+]/g, '\\$&')}([^a-z0-9]|$)`, 'i').test(text))) {
      opened = false; await note(`${addr}: that was another account; back to the list`);
      await within(page.goto(USERS, { waitUntil: 'domcontentloaded' }), 45000); await sleep(5000); lastLoad = Date.now(); continue;
    }
    // On the user's own page (never the list's or Home's "Reset password"): "Reset password".
    if (!typed && opened && (text.toLowerCase().includes(addr.toLowerCase()) || new RegExp(`(^|[^a-z0-9.])${addr.split('@')[0].replace(/[.+]/g, '\\$&')}([^a-z0-9]|$)`, 'i').test(text)) && await clickFirst(page, clickable(['Reset password', 'RESET PASSWORD']))) {
      resets += 1; await note(`${addr}: pressed Reset password (${resets})`); await sleep(3000);
      if (resets >= 4) { opened = false; resets = 0; }
      continue;
    }
    // In the Users list: open the user.
    if (!typed) {
      tries += 1;
      // The user's name or address as a link first, then its row, then the bare text.
      // Only the exact address: another account can carry the same name.
      const picks = [page.locator('tr, [role="row"]').filter({ hasText: addr }).getByRole('link'), page.getByRole('link', { name: addr }), page.locator('tr, [role="row"]').filter({ hasText: addr }),
        page.getByText(addr, { exact: true })];
      // The list may show the name only: the exact full name (never the admin's) as a fallback.
      const byName = picks.length;
      if (name && name.trim().split(/\s+/).length >= 2) picks.push(page.getByRole('link', { name, exact: true }), page.getByText(name, { exact: true }));
      let hit = false;
      for (const [k, loc] of picks.entries()) {
        if (k < byName && k < (tries - 1) % 3) continue;
        // Same-named accounts: each try opens the next one (the page check below rejects the wrong one).
        const el = k >= byName ? loc.filter({ visible: true }).nth(nameTry % Math.max(1, await within(loc.filter({ visible: true }).count(), 3000, 1))) : loc.filter({ visible: true }).first();
        if (k >= byName) nameTry += 1;
        if (await within(el.isVisible(), 3000, false)) { await el.click({ timeout: 10000 }).catch(() => el.evaluate((x) => x.click()).catch(() => {})); hit = true; break; }
      }
      if (hit) { opened = true; openedAt = Date.now(); await note(`${addr}: opened the user`); await sleep(5000); continue; }
      // A new user can take a moment to show up: load the list again.
      if (Date.now() - lastLoad > 20000) { lastLoad = Date.now(); step(`Users: ${addr}: reloading the list`); const seen = await within(page.evaluate(() => [...new Set((document.body.innerText.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) || []))].slice(0, 20).join(' ')), 5000, '');
        await note(`${addr}: not in the list yet (list shows: ${seen || 'nothing'})`); await within(page.goto(USERS, { waitUntil: 'domcontentloaded' }), 45000); await sleep(5000); continue; }
    }
    if (await clickFirst(page, ACCEPT.filter((x) => !/Dismiss|Done|Skip|Not now/.test(x)))) { await sleep(2000); continue; }
    await sleep(2000);
  }
  // Keep what the Users list looked like: text and a picture.
  const listText = await within(page.evaluate(() => (document.querySelector('main, [role="main"]') || document.body).innerText.replace(/\s+/g, ' ').slice(0, 1500)), 5000, '');
  const shot = await within(page.screenshot({ type: 'jpeg', quality: 50, timeout: 15000 }).then((b) => b.toString('base64')), 20000, null);
  trail.lastShot = shot;
  await note(`${addr}: gave up after ${tries} looks; page: ${listText}`);
  // The Admin console's Tasks panel says how Google's "Adding users" job went (done, failed, why).
  try {
    const before = await within(bodyText(page), 8000, '');
    const btn = page.getByRole('button', { name: /^Tasks$/ }).filter({ visible: true }).first();
    if (await within(btn.isVisible(), 5000, false)) {
      await btn.click({ timeout: 10000 });
      await sleep(4000);
      const after = await within(bodyText(page), 8000, '');
      const fresh = after.replace(/\s+/g, ' ').replace(before.replace(/\s+/g, ' '), '').trim() || after.replace(/\s+/g, ' ').slice(0, 1500);
      await note(`${addr}: Tasks panel: ${fresh.slice(0, 1200)}`);
      trail.lastShot = await within(page.screenshot({ type: 'jpeg', quality: 50, timeout: 15000 }).then((b) => b.toString('base64')), 20000, shot);
      await page.keyboard.press('Escape').catch(() => {});
    }
  } catch (e) { await note(`${addr}: Tasks panel not read: ${String(e.message || e).slice(0, 120)}`); }
  return false;
}

// Users -> the user -> Delete user (More options menu if needed) -> confirm.
async function deleteUser(page, { addr, adminPassword, note, step }) {
  const USERS = `${ADMIN}/ac/users`;
  step(`Users: deleting the wrong account ${addr}`);
  await within(page.goto(USERS, { waitUntil: 'domcontentloaded' }), 45000);
  await sleep(5000);
  let opened = false;
  let asked = false;
  let tries = 0;
  const end = Date.now() + 150000;
  while (Date.now() < end) {
    if (await reauth(page, adminPassword)) continue;
    const text = await within(bodyText(page), 8000, '');
    if (asked && /has been deleted|was deleted|been deleted|Deleted user|user deleted|Deleting user/i.test(text)) { await press(page, ['Done', 'Close', 'Dismiss', 'OK']); return true; }
    // The confirm dialog.
    const confirm = page.locator('[role="dialog"], [role="alertdialog"]').filter({ hasText: /delete/i }).getByRole('button', { name: /^(delete( user)?|DELETE USER)$/i }).filter({ visible: true }).last();
    if (opened && await within(confirm.isVisible(), 3000, false)) {
      await confirm.click({ timeout: 10000 }).catch(() => confirm.evaluate((x) => x.click()).catch(() => {}));
      asked = true;
      await note(`${addr}: delete confirmed`);
      await sleep(6000);
      continue;
    }
    if (opened && !asked) {
      if (await press(page, ['Delete user', 'DELETE USER'])) { await sleep(3000); continue; }
      const more = page.getByRole('button', { name: /More options|More actions/i }).filter({ visible: true }).first();
      if (await within(more.isVisible(), 3000, false)) {
        await more.click({ timeout: 10000 }).catch(() => more.evaluate((x) => x.click()).catch(() => {}));
        await sleep(1500);
        const item = page.getByRole('menuitem', { name: /Delete user/i }).filter({ visible: true }).first();
        if (await within(item.isVisible(), 3000, false)) { await item.click({ timeout: 10000 }).catch(() => item.evaluate((x) => x.click()).catch(() => {})); await sleep(3000); continue; }
      }
    }
    if (!opened) {
      tries += 1;
      const picks = [page.locator('tr, [role="row"]').filter({ hasText: addr }).getByRole('link'), page.getByRole('link', { name: addr }), page.getByText(addr, { exact: true })];
      const el = picks[(tries - 1) % picks.length].filter({ visible: true }).first();
      if (await within(el.isVisible(), 4000, false)) { await el.click({ timeout: 10000 }).catch(() => el.evaluate((x) => x.click()).catch(() => {})); await sleep(5000); if (page.url() !== USERS) opened = true; continue; }
      if (tries > 6) return false;
    }
    await sleep(2000);
  }
  return false;
}

// Adds each user in the Admin console, as a person would:
// Users -> Add new user -> first name, last name, primary email, recovery email ->
// Continue -> "user created" -> Dismiss; then Users -> the user -> Reset password
// to the password from the CSV.
async function createUsers({ email, password, domain, users, created, submitted = async () => {}, wrong = null, step = () => {}, max = 8 }) {
  const browser = await launchGuarded(Math.min(90, 12 + 12 * Math.min(users.length, max)));
  step = trackStep(browser, step);
  const USERS = `${ADMIN}/ac/users`;
  const trail = [];
  try {
    let page = await signin.newPage(browser);
    const t0 = Date.now();
    const note = async (what) => { trail.push({ ...(page.isClosed() ? { url: 'closed' } : await within(snap(page), 8000, { url: page.url() })), what, t: Math.round((Date.now() - t0) / 1000) }); };
    // Dismiss on "Adding users" can close the tab: carry on in a new tab of the same session.
    const reopen = async (why) => {
      if (!page.isClosed()) return;
      const ctx = page.context();
      page = await ctx.newPage();
      page.setDefaultTimeout(30000);
      await note(`tab closed ${why}: opened a new one`);
    };
    step('Users: sign in');
    await signedIn(page, USERS, { email, password, step, until: onAdmin });
    const deleted = [];
    const notDeleted = [];
    let found = [];
    if (wrong) {
      await within(page.goto(USERS, { waitUntil: 'domcontentloaded' }), 45000);
      let text = '';
      for (let k = 0; k < 6; k += 1) { // the list fills in after the page
        await sleep(4000);
        text = await within(bodyText(page), 10000, '');
        if (text.toLowerCase().includes(email.toLowerCase())) break;
      }
      const esc = domain.replace(/[.]/g, '\\.');
      found = [...new Set([...text.matchAll(new RegExp(`([a-z0-9._%+-]+)@${esc}\\b`, 'gi'))].map((m) => m[1].toLowerCase()))];
      await note(`accounts on the domain: ${found.join(', ') || '(none read)'}`);
      for (const local of found.filter((l) => l !== email.split('@')[0].toLowerCase() && wrong(l))) {
        const ok = await deleteUser(page, { addr: `${local}@${domain}`, adminPassword: password, note, step });
        await note(`${local}@${domain}: ${ok ? 'deleted' : 'could not delete'}`);
        (ok ? deleted : notDeleted).push(`${local}@${domain}`);
      }
    }
    let n = 0;
    const pending = [];
    for (const u of users) {
      if (n >= max) break;
      n += 1;
      const addr = `${u.username}@${domain}`;
      // Submitted on an earlier run (Google said "Adding users"): don't add it again, just
      // look for it in the list and set its password.
      if (u.submitted) {
        await reopen('before the password reset');
        if (await resetPassword(page, { addr, name: `${u.first_name} ${u.last_name}`, password: u.password, adminPassword: password, note, step, wait: 150000, trail })) await created(u);
        else { pending.push(u.username); await note(`${addr}: Google hasn't created it yet`); }
        continue;
      }
      step(`Users: adding ${addr}`);
      await within(page.goto(USERS, { waitUntil: 'domcontentloaded' }), 45000);
      await sleep(5000);
      let opened = false;
      let filled = false;
      let continued = 0;
      let added = false;
      const end = Date.now() + 180000;
      while (Date.now() < end && !added) {
        if (await reauth(page, password)) continue;
        const text = await within(bodyText(page), 8000, '');
        if (/already exists|is already in use|already taken|\bNot available\b/i.test(text)) { await note(`${addr}: already there`); added = true; break; }
        // After Continue: Google's "Adding users" / "user created" screen -> Dismiss.
        if (continued) {
          const OK = /can start using Google Workspace|Adding users|\busers? (was |were |has been |have been )?(created|added)\b|\b(was|were|been) (created|added)\b|successfully (created|added)/i;
          const t = await within(bodyText(page), 8000, '');
          if (OK.test(t) && !/First name\*?\s*Last name/i.test(t)) {
            await note(`${addr}: after Continue: ${t.replace(/\s+/g, ' ').slice(0, 300)}`);
            await sleep(3000);
            step(`Users: ${addr}: created, dismiss`);
            await press(page, ['Dismiss', 'Done', 'Close', 'OK']).catch(() => null);
            await sleep(2000);
            await reopen('after Dismiss');
            added = true;
            break;
          }
        }
        const first = page.getByLabel(/^First name/i).filter({ visible: true }).first();
        if (!filled && await within(first.isVisible(), 5000, false)) {
          step(`Users: ${addr}: filling the form`);
          await first.fill(u.first_name, { timeout: 10000 }).catch(() => {});
          await page.getByLabel(/^Last name/i).filter({ visible: true }).first().fill(u.last_name, { timeout: 10000 }).catch(() => {});
          // Google fills the address in from the name a moment later (andrew -> andrewscott):
          // leave the name fields first, then type the address and check it stuck.
          await page.keyboard.press('Tab').catch(() => {});
          await sleep(2500);
          const mail = page.getByLabel(/Primary email|^Username/i).filter({ visible: true }).first();
          let got = '';
          for (let k = 0; k < 4; k += 1) {
            await mail.fill(u.username, { timeout: 10000 }).catch(() => {});
            await sleep(2000);
            got = (await mail.inputValue({ timeout: 5000 }).catch(() => '')).trim();
            if (got.toLowerCase() === u.username.toLowerCase()) break;
          }
          if (got.toLowerCase() !== u.username.toLowerCase()) return await failWith(page, `Admin console: the address for ${addr} kept changing to ${got || '(empty)'}; nothing was submitted`, trail);
          const rec = page.getByLabel(/Secondary email|Recovery email/i).filter({ visible: true }).first();
          if (await within(rec.isVisible(), 4000, false)) await rec.fill(RECOVERY_EMAIL, { timeout: 10000 }).catch(() => {});
          await page.keyboard.press('Tab').catch(() => {});
          await sleep(2500); // Google checks the address is free
          got = (await mail.inputValue({ timeout: 5000 }).catch(() => '')).trim();
          if (got.toLowerCase() !== u.username.toLowerCase()) return await failWith(page, `Admin console: the address for ${addr} changed to ${got || '(empty)'}; nothing was submitted`, trail);
          filled = true;
          // Which domain the form will use (a workspace with several domains has a picker).
          const doms = await within(page.evaluate(() => [...new Set((document.body.innerText.match(/@[\w-]+(\.[\w-]+)+/g) || []))].join(' ')), 5000, '');
          await note(`${addr}: form filled (domains on the form: ${doms || 'none'})`);
          continue;
        }
        if (filled && continued < 4) {
          const vals = await page.evaluate(() => [...document.querySelectorAll('input')].filter((i) => i.offsetParent && i.type !== 'password' && i.type !== 'hidden')
            .map((i) => `${i.getAttribute('aria-label') || i.name || i.type}=${i.value}${i.getAttribute('aria-invalid') === 'true' ? '(invalid)' : ''}`).slice(0, 8)).catch(() => []);
          // Newer page ends in Continue; the older dialog in its own "Add new user".
          const r = await press(page, ['Continue', 'ADD NEW USER', 'Add new user', 'Add user', 'Create']);
          if (r) {
            continued += 1;
            step(`Users: ${addr}: continue`);
            await note(`${addr}: pressed ${JSON.stringify(r)} with ${vals.join(', ')}`);
            await sleep(8000);
            continue;
          }
        }
        if (!opened && await clickFirst(page, clickable(['Add new user', 'Add a user', 'Add user']))) { step(`Users: ${addr}: form opened`); opened = true; await sleep(4000); continue; }
        if (!continued && await clickFirst(page, ACCEPT.filter((x) => !/Dismiss|Done/.test(x)))) { await sleep(2000); continue; }
        await sleep(2000);
      }
      if (!added) return await failWith(page, `Admin console: couldn't add ${addr}`, trail);
      await submitted(u);
      await reopen('before the password reset');
      if (!(await resetPassword(page, { addr, name: `${u.first_name} ${u.last_name}`, password: u.password, adminPassword: password, note, step, wait: 240000, trail }))) {
        // Google can take a while to create it: next run looks for it again (no second add).
        pending.push(u.username); await note(`${addr}: Google hasn't created it yet`);
        continue;
      }
      await created(u);
    }
    if (notDeleted.length && !users.length) throw new Error(`Admin console: couldn't delete ${notDeleted.join(', ')}`);
    return { added: n, deleted, notDeleted, found, pending, trail, shot: trail.lastShot || null };
  } finally {
    await closeGuarded(browser);
  }
}

// Users -> Bulk update users -> attach a CSV with the users (name, address, password,
// recovery email) -> Upload. Google creates them with these passwords, so no reset
// is needed; then the Users list is reloaded until each one shows.
const csvCell = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
function usersCsv(domain, users) {
  const head = ['First Name [Required]', 'Last Name [Required]', 'Email Address [Required]', 'Password [Required]', 'Org Unit Path [Required]', 'Recovery Email', 'Change Password at Next Sign-In'];
  const rows = users.map((u) => [u.first_name, u.last_name, `${u.username}@${domain}`, u.password, '/', RECOVERY_EMAIL, 'False']);
  return [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}
async function bulkUsers({ email, password, domain, users, created, upload = true, step = () => {}, wait = 300000 }) {
  const browser = await launchGuarded(Math.min(40, 15 + Math.ceil(wait / 60000)));
  step = trackStep(browser, step);
  const USERS = `${ADMIN}/ac/users`;
  const trail = [];
  let shot = null;
  try {
    const page = await signin.newPage(browser);
    const t0 = Date.now();
    const note = async (what) => { trail.push({ ...(await within(snap(page), 8000, { url: page.url() })), what, t: Math.round((Date.now() - t0) / 1000) }); };
    step('Users: sign in');
    await signedIn(page, USERS, { email, password, step, until: onAdmin });
    if (upload) {
      step('Users: bulk upload');
      await within(page.goto(USERS, { waitUntil: 'domcontentloaded' }), 45000);
      await sleep(5000);
      let opened = false;
      for (let k = 0; k < 4 && !opened; k += 1) {
        const b = page.getByRole('button', { name: /^Bulk update users$/i }).or(page.getByRole('link', { name: /^Bulk update users$/i })).or(page.getByText(/^Bulk update users$/i)).filter({ visible: true }).first();
        if (await within(b.isVisible(), 5000, false)) { await b.click({ timeout: 10000 }).catch(() => {}); await sleep(4000); }
        opened = /attach|upload|csv/i.test(await within(bodyText(page), 8000, ''));
        if (!opened) await sleep(3000);
      }
      if (!opened) return await failWith(page, 'Admin console: the Bulk update users dialog didn\'t open', trail);
      const file = { name: `users-${domain}.csv`, mimeType: 'text/csv', buffer: Buffer.from(usersCsv(domain, users)) };
      // A hidden file input, or the "Attach CSV file" button opening a file chooser.
      let attached = false;
      const input = page.locator('input[type=file]').last();
      if (await within(input.count(), 5000, 0)) { attached = await input.setInputFiles(file, { timeout: 10000 }).then(() => true).catch(() => false); }
      if (!attached) {
        const attach = page.getByRole('button', { name: /attach|choose|select|browse|upload csv/i }).or(page.getByText(/attach csv file/i)).filter({ visible: true }).first();
        const chooser = page.waitForEvent('filechooser', { timeout: 15000 }).catch(() => null);
        await attach.click({ timeout: 10000 }).catch(() => {});
        const fc = await chooser;
        if (fc) attached = await fc.setFiles(file).then(() => true).catch(() => false);
      }
      await sleep(3000);
      await note(`CSV attached: ${attached} (${users.map((u) => u.username).join(', ')})`);
      if (!attached) return await failWith(page, 'Admin console: couldn\'t attach the users CSV', trail);
      const up = await press(page, ['UPLOAD', 'Upload', 'Upload and continue', 'Continue']);
      await sleep(8000);
      const after = (await within(bodyText(page), 8000, '')).replace(/\s+/g, ' ');
      await note(`pressed ${JSON.stringify(up)}; page: ${after.slice(0, 600)}`);
      if (/error|invalid|wasn't|couldn't|failed/i.test(after) && !/no errors/i.test(after)) {
        shot = await within(page.screenshot({ type: 'jpeg', quality: 50, timeout: 15000 }).then((b) => b.toString('base64')), 20000, null);
      }
      await press(page, ['Done', 'Close', 'OK']).catch(() => null);
    }
    // Reload the Users list until each user shows.
    const left = new Map(users.map((u) => [`${u.username}@${domain}`.toLowerCase(), u]));
    const end = Date.now() + wait;
    while (left.size && Date.now() < end) {
      step(`Users: waiting for ${[...left.keys()].join(', ')} in the list`);
      await within(page.goto(USERS, { waitUntil: 'domcontentloaded' }), 45000);
      await sleep(8000);
      const text = (await within(bodyText(page), 10000, '')).toLowerCase();
      for (const [addr, u] of [...left]) {
        if (text.includes(addr)) { left.delete(addr); await note(`${addr}: in the list (password from the CSV)`); await created(u); }
      }
      if (left.size) await sleep(12000);
    }
    if (left.size) {
      await note(`not in the list yet: ${[...left.keys()].join(', ')}`);
      // What Google's Tasks panel says about the upload.
      const btn = page.getByRole('button', { name: /^Tasks$/ }).filter({ visible: true }).first();
      if (await within(btn.isVisible(), 5000, false)) {
        const before = (await within(bodyText(page), 8000, '')).replace(/\s+/g, ' ');
        await btn.click({ timeout: 10000 }).catch(() => {});
        await sleep(4000);
        const t = (await within(bodyText(page), 8000, '')).replace(/\s+/g, ' ');
        await note(`Tasks panel: ${(t.replace(before, '').trim() || t).slice(0, 1200)}`);
      }
      shot = shot || await within(page.screenshot({ type: 'jpeg', quality: 50, timeout: 15000 }).then((b) => b.toString('base64')), 20000, null);
    }
    return { pending: [...left.values()].map((u) => u.username), trail, shot };
  } finally {
    await closeGuarded(browser);
  }
}

// Google Account -> App passwords: names a new one and reads the 16-letter
// password Google shows once. Needs 2-Step Verification on (the sign-in enters
// the authenticator code itself). -> { appPassword }
async function createAppPassword({ email, password, name = 'Mithmill', step = () => {} }) {
  const browser = await launchGuarded(8);
  step = trackStep(browser, step);
  const trail = [];
  try {
    const page = await signin.newPage(browser);
    const note = async (what) => { trail.push({ ...(await within(snap(page), 8000, { url: page.url() })), what }); };
    step('App password: sign in');
    await signedIn(page, `${MYACCOUNT}/apppasswords`, { email, password, step, until: onMyAccount });
    const end = Date.now() + 150000;
    let typed = 0;
    while (Date.now() < end) {
      if (await reauth(page, password)) continue;
      const text = await within(bodyText(page), 8000, '');
      if (/isn.t available for your account|not available for your account|setting you.re looking for is not available/i.test(text)) {
        return await failWith(page, 'Google says app passwords aren\'t available for this account. In the Google Admin console, open Security > Authentication > 2-Step Verification for this user\'s org unit: tick "Allow users to turn on 2-Step Verification" and set Methods to "Any" (not "Only security key"). Wait about 10 minutes, then try again', trail);
      }
      // The new password: four groups of four letters, shown in a dialog.
      const pw = await page.evaluate(() => {
        const re = /^[a-z]{4}\s[a-z]{4}\s[a-z]{4}\s[a-z]{4}$/;
        for (const el of document.querySelectorAll('strong, b, span, div, code, p')) {
          const t = (el.textContent || '').replace(/\u00a0/g, ' ').trim();
          if (re.test(t) && el.getBoundingClientRect().width > 0) return t;
        }
        return null;
      }).catch(() => null);
      const m = pw || ((text.match(/\b[a-z]{4} [a-z]{4} [a-z]{4} [a-z]{4}\b/) || [])[0]);
      if (m && typed) {
        step('App password: created');
        await press(page, ['Done', 'Close', 'OK']).catch(() => null);
        return { appPassword: m.replace(/\s+/g, '') };
      }
      const box = page.getByLabel(/App name/i).or(page.locator('input[type="text"]')).filter({ visible: true }).first();
      if (typed < 3 && /\/apppasswords/.test(page.url()) && await within(box.isVisible(), 5000, false)) {
        step('App password: name it');
        await box.fill(`${name} ${new Date().toISOString().slice(0, 10)}`, { timeout: 10000 }).catch(() => {});
        await sleep(800);
        const r = await press(page, ['Create', 'CREATE', 'Generate']);
        typed += 1;
        await note(`named it; pressed ${JSON.stringify(r)}`);
        await sleep(5000);
        continue;
      }
      if (!/\/apppasswords/.test(page.url()) && onMyAccount(page.url())) {
        await within(page.goto(`${MYACCOUNT}/apppasswords`, { waitUntil: 'domcontentloaded' }), 45000);
        await sleep(3000);
        continue;
      }
      await sleep(2500);
    }
    return await failWith(page, typed ? 'Google didn\'t show the new app password' : 'Google: the App passwords page didn\'t open', trail);
  } finally {
    await closeGuarded(browser);
  }
}

// Changes a mailbox's Google password in Google Account -> Password, signed in
// as the mailbox (old password + authenticator code). Resolves when Google
// confirms; otherwise fails with what Google said.
async function changePassword({ email, password, newPassword, step = () => {} }) {
  const browser = await launchGuarded(8);
  step = trackStep(browser, step);
  const trail = [];
  try {
    const page = await signin.newPage(browser);
    const note = async (what) => { trail.push({ ...(await within(snap(page), 8000, { url: page.url() })), what }); };
    const URL = `${MYACCOUNT}/signinoptions/password`;
    step('Change password: sign in');
    await signedIn(page, URL, { email, password, step, until: onMyAccount });
    const end = Date.now() + 150000;
    let tries = 0;
    while (Date.now() < end) {
      if (!tries && await reauth(page, password)) continue;
      const text = await within(bodyText(page), 8000, '');
      if (tries && /password (was |has been )?changed|password updated|your password was changed/i.test(text)) { step('Change password: done'); return { ok: true }; }
      const bad = text.match(/(use a stronger password[^\n]*|you can.t reuse[^\n]*|password (is too|must|should)[^\n]*|passwords don.t match[^\n]*|your administrator[^\n]*password[^\n]*)/i);
      if (tries && bad) return await failWith(page, `Google: ${bad[1].trim().slice(0, 200)}`, trail);
      if (/\/signinoptions\/password/.test(page.url())) {
        const boxes = page.locator('input[type="password"]').filter({ visible: true });
        const n = await within(boxes.count(), 5000, 0);
        if (n >= 2) {
          if (tries >= 2) break;
          step('Change password: type the new one');
          await boxes.nth(0).fill(newPassword, { timeout: 10000 }).catch(() => {});
          await boxes.nth(1).fill(newPassword, { timeout: 10000 }).catch(() => {});
          await sleep(800);
          const r = await press(page, ['Change password', 'CHANGE PASSWORD', 'Save']);
          tries += 1;
          await note(`typed it; pressed ${JSON.stringify(r)}`);
          await sleep(6000);
          // Google leaves the page (back to Security) once the change is saved.
          if (!/\/signinoptions\/password/.test(page.url()) && onMyAccount(page.url())) { step('Change password: done'); return { ok: true }; }
          continue;
        }
      } else if (!tries && onMyAccount(page.url())) {
        await within(page.goto(URL, { waitUntil: 'domcontentloaded' }), 45000);
        await sleep(3000);
        continue;
      } else if (tries && onMyAccount(page.url())) { step('Change password: done'); return { ok: true }; }
      await sleep(2500);
    }
    return await failWith(page, tries ? 'Google didn\'t confirm the new password' : 'Google: the Password page didn\'t open', trail);
  } finally {
    await closeGuarded(browser);
  }
}

// Admin console -> Security -> Authentication -> 2-Step Verification (top org
// unit): makes sure users may turn 2SV on and that Methods isn't "Only
// security key", the settings that hide App passwords. -> { changed, note }
async function allowAppPasswords({ email, password, step = () => {} }) {
  const browser = await launchGuarded(8);
  step = trackStep(browser, step);
  const URL = `${ADMIN}/ac/security/2sv`;
  const trail = [];
  try {
    const page = await signin.newPage(browser);
    const note = async (what) => { trail.push({ ...(await within(snap(page), 8000, { url: page.url() })), what }); };
    step('2SV settings: sign in to the Admin console');
    await signedIn(page, URL, { email, password, step, until: onAdmin });
    if (!/\/ac\/security\/2sv/.test(page.url())) await within(page.goto(URL, { waitUntil: 'domcontentloaded' }), 45000);
    const end = Date.now() + 120000;
    while (Date.now() < end) {
      await sleep(3000);
      if (await reauth(page, password)) continue;
      const text = await within(bodyText(page), 8000, '');
      if (!/Allow users to turn on 2-Step Verification/i.test(text)) {
        // The settings can sit behind a collapsed card.
        await clickFirst(page, ['text=/^2-Step Verification$/i', '[role="button"]:has-text("2-Step Verification")']);
        continue;
      }
      let changed = false;
      const allow = page.getByRole('checkbox', { name: /Allow users to turn on 2-Step Verification/i }).first();
      const allowOn = await within(allow.isChecked(), 5000, null);
      if (allowOn === false) { step('2SV settings: allow users to turn it on'); await allow.click({ timeout: 10000 }).catch(() => {}); changed = true; await sleep(1000); }
      const keyOnly = page.getByRole('radio', { name: /Only security key/i }).first();
      if (await within(keyOnly.isChecked(), 5000, false)) {
        step('2SV settings: methods -> Any');
        await page.getByRole('radio', { name: /^Any$/i }).first().click({ timeout: 10000 }).catch(() => {});
        changed = true;
        await sleep(1000);
      }
      await note(`allow checkbox was ${allowOn}; changed ${changed}`);
      if (!changed) return { changed: false, note: allowOn === null ? 'couldn\'t read the setting' : 'already allowed' };
      const r = await press(page, ['Save', 'SAVE']);
      await sleep(5000);
      await note(`pressed ${JSON.stringify(r)}`);
      const after = await within(bodyText(page), 8000, '');
      if (/couldn.t save|error/i.test(after) && !/saved/i.test(after)) return await failWith(page, 'Admin console: Google didn\'t save the 2-Step Verification setting', trail);
      step('2SV settings: saved');
      return { changed: true, note: 'saved' };
    }
    return await failWith(page, 'Admin console: the 2-Step Verification settings page didn\'t open', trail);
  } finally {
    await closeGuarded(browser);
  }
}

module.exports = { verifyDomain, enroll2fa, setupDkim, trustApp, createUsers, bulkUsers, usersCsv, createAppPassword, changePassword, allowAppPasswords, NotYet, TOKEN };

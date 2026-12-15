// The browser part of the automatic Google Workspace setup: signs in to the
// Admin console as the domain's admin (headless, on our server), gets through
// the first-sign-in screens (welcome, terms), opens the domain verification
// page and reads the TXT code Google shows there. Once the code is in DNS
// (addTxt), it clicks Verify. Every failure keeps what was on screen.
const signin = require('./signin');

const { sleep, bodyText, clickFirst, diag, SignInError } = signin;
const ADMIN = 'https://admin.google.com';
const onAdmin = (u) => /^https:\/\/admin\.google\.com\//.test(u);
const TOKEN = /google-site-verification=[A-Za-z0-9_-]{20,}/;

// Screens that come once on a new account or console: accept and move on.
const ACCEPT = [
  'button:has-text("I understand")', '#confirm',
  'button:has-text("Accept")', 'button:has-text("I agree")', 'button:has-text("Agree")', 'button:has-text("I accept")',
  'button:has-text("Get started")', 'button:has-text("Got it")', 'button:has-text("Not now")', 'button:has-text("Skip")',
  'button:has-text("No thanks")', 'button:has-text("Dismiss")', 'button:has-text("Done")',
];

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

// Walks from the Admin console to the verification code, up to ~4 minutes.
async function reachToken(page, domain, step) {
  const tries = [
    `${ADMIN}/ac/domains/manage`,
    `${ADMIN}/ac/signup/setup/v2/verify`,
    `${ADMIN}/`,
  ];
  const end = Date.now() + 240000;
  let i = 0;
  let lastGo = 0;
  while (Date.now() < end) {
    const token = await findToken(page);
    if (token) return token;
    const text = await bodyText(page);
    if (/already verified|domain is verified|Domain verified/i.test(text) && !/unverified|not verified/i.test(text)) return 'verified';
    // First-run screens and terms
    if (await clickFirst(page, ACCEPT)) { await sleep(2500); continue; }
    if (await clickFirst(page, ['input[type="checkbox"]:not(:checked) >> visible=true'])) { await sleep(500); continue; }
    // The way to the code: "Verify domain" / "Verify" / "Protect" next to the domain,
    // then the TXT method (Other / Cloudflare host, "Switch verification method").
    step('Admin console: open domain verification');
    if (await clickFirst(page, [
      `text=/Verify ${domain.replace(/\./g, '\\.')}/i`, 'a:has-text("Verify domain")', 'button:has-text("Verify domain")',
      'button:has-text("Protect")', 'a:has-text("Protect")',
      'text=/^Verify$/', 'button:has-text("Verify")',
      'text=/TXT record/i', 'text=/Switch verification method/i', 'text=/Add verification code/i',
      'button:has-text("Continue")', 'button:has-text("Next")',
    ])) { await sleep(3000); continue; }
    // Nothing to click: try the next known page.
    if (Date.now() - lastGo > 20000 && i < tries.length) {
      await page.goto(tries[i], { waitUntil: 'domcontentloaded' }).catch(() => {});
      i += 1;
      lastGo = Date.now();
      await sleep(4000);
      continue;
    }
    if (i >= tries.length && Date.now() - lastGo > 30000) break;
    await sleep(2000);
  }
  throw new SignInError('Admin console: couldn\'t find the domain verification code', await diag(page));
}

async function clickVerify(page) {
  for (let k = 0; k < 6; k += 1) {
    if (await clickFirst(page, [
      'button:has-text("Verify my domain")', 'button:has-text("Verify domain")', 'button:has-text("Confirm")',
      'button:has-text("Verify")', 'text=/^Verify$/',
    ])) {
      await sleep(8000);
      const text = await bodyText(page);
      if (/verified|Verification successful|You.ve verified/i.test(text) && !/couldn.t verify|not verified/i.test(text)) return true;
    }
    await sleep(5000);
  }
  return false;
}

// -> { token, clicked, newPassword? } (token 'verified' when Google already says so)
async function verifyDomain({ email, password, domain, addTxt, newPassword, step = () => {} }) {
  const browser = await signin.launch();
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
    const token = await reachToken(page, domain, step);
    if (token === 'verified') return { token, clicked: false, newPassword: changed };
    step('Cloudflare: verification TXT');
    await addTxt(token);
    // Give DNS a moment, then ask Google to check.
    await sleep(20000);
    step('Admin console: Verify');
    const clicked = await clickVerify(page);
    return { token, clicked, newPassword: changed };
  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = { verifyDomain, TOKEN };

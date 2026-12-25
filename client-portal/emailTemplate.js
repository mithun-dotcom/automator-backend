// Branded HTML for every email the portal sends. Table layout with inline
// styles so it renders the same in Gmail, Outlook and Apple Mail; a plain-text
// part is always sent alongside it.

// Footer links and contact details. Set at boot and whenever Settings change.
const brand = {
  appUrl: (process.env.APP_URL || '').replace(/\/$/, ''),
  website: 'https://mithmill.com',
  privacyUrl: 'https://mithmill.com/privacy-policy',
  termsUrl: 'https://mithmill.com/terms',
  supportEmail: 'support@mithmill.com',
};
function setBrand(values) {
  for (const [k, v] of Object.entries(values)) if (v) brand[k] = v;
}

const C = {
  navy: '#211c5c', navyDark: '#1a1748', ink: '#0f172a', text: '#334155', muted: '#64748b',
  faint: '#94a3b8', line: '#e2e8f0', bg: '#f5f7f6', gold: '#bd7722', goldBg: '#fdf8ec', goldLine: '#faedc9',
};
const FONT = "Inter,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const linkify = (s) => s.replace(/(https?:\/\/[^\s<]+)/g, `<a href="$1" style="color:${C.navy};word-break:break-all">$1</a>`);

// Plain text -> paragraphs, with "• " lines as a list. Lines that are just the
// button's URL are dropped (the button carries it).
function textToHtml(text, skipUrl) {
  const blocks = String(text || '').trim().split(/\n{2,}/);
  return blocks.map((block) => {
    const lines = block.split('\n').filter((l) => !(skipUrl && l.trim() === skipUrl));
    if (!lines.length) return '';
    if (lines.every((l) => /^\s*•/.test(l) || /^\s{2,}/.test(l))) {
      const items = [];
      lines.forEach((l) => {
        if (/^\s*•/.test(l)) items.push(l.replace(/^\s*•\s?/, ''));
        else if (items.length) items[items.length - 1] += `\n${l.trim()}`;
      });
      return `<ul style="margin:0 0 16px;padding-left:20px;color:${C.text}">${items.map((it) => `<li style="margin:4px 0;line-height:1.55">${linkify(esc(it)).replace(/\n/g, '<br>')}</li>`).join('')}</ul>`;
    }
    return `<p style="margin:0 0 16px;line-height:1.6;color:${C.text}">${linkify(esc(lines.join('\n'))).replace(/\n/g, '<br>')}</p>`;
  }).join('');
}

// Red "Critical alert" box for urgent payment reminders.
function alertBox({ title, body }) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 18px"><tr>
    <td style="background:#fff1f2;border:1px solid #fda4af;border-left:4px solid #e11d48;border-radius:10px;padding:14px 16px;font-size:14px;line-height:1.55;color:#881337">
      <div style="font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#be123c">⚠ Critical alert</div>
      <div style="margin-top:4px;font-size:16px;font-weight:700;color:#881337">${esc(title)}</div>
      ${body ? `<div style="margin-top:4px">${esc(body)}</div>` : ''}
    </td></tr></table>`;
}

// Pay buttons (payment links found in an invoice's notes), one per row.
function payButtons(buttons, accent = C.navy) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 8px">${buttons.map((b) => `${b.hint ? `<tr><td style="padding:0 0 10px;font-size:14px;line-height:1.55;color:${C.text}">${esc(b.hint)}</td></tr>` : ''}<tr><td style="padding:0 0 10px"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="${accent}" style="border-radius:8px">
    <a href="${esc(b.url)}" target="_blank" style="display:inline-block;padding:14px 30px;font-family:${FONT};font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:8px;background:${accent}">${esc(b.label)}</a>
  </td></tr></table></td></tr>`).join('')}</table>
  <p style="margin:0 0 20px;font-size:12px;line-height:1.5;color:${C.faint}">Buttons not working? Open ${buttons.length === 1 ? 'this link' : 'these links'}:<br>${buttons.map((b) => `<a href="${esc(b.url)}" style="color:${C.muted};word-break:break-all">${esc(b.url)}</a>`).join('<br>')}</p>`;
}

// The main button; `secondary` draws it as an outline (when Pay buttons lead).
function button(cta, secondary, accent = C.navy) {
  if (secondary) {
    return `<p style="margin:4px 0 20px"><a href="${esc(cta.url)}" target="_blank" style="display:inline-block;padding:10px 20px;font-family:${FONT};font-size:14px;font-weight:600;color:${C.navy};text-decoration:none;border:1px solid ${C.line};border-radius:8px">${esc(cta.label)}</a></p>`;
  }
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 20px"><tr><td align="center" bgcolor="${accent}" style="border-radius:8px">
    <a href="${esc(cta.url)}" target="_blank" style="display:inline-block;padding:14px 30px;font-family:${FONT};font-size:15px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px;background:${accent}">${esc(cta.label)}</a>
  </td></tr></table>
  <p style="margin:0 0 20px;font-size:12px;line-height:1.5;color:${C.faint}">Button not working? Paste this link into your browser:<br><a href="${esc(cta.url)}" style="color:${C.muted};word-break:break-all">${esc(cta.url)}</a></p>`;
}

// ---- Seasonal look: Christmas from 20 Dec through 1 Jan (Dhaka time), every year.
// MithMill's own emails only; resellers' white-label emails keep their branding.
// EMAIL_SEASON=christmas|off forces it (for previews and tests).
const X = { red: '#b3122e', redDark: '#7d0c20', green: '#0f5132', pine: '#0b3b26', gold: '#c99a2e', goldSoft: '#f6e7bf', cream: '#fbf6ec', snow: '#fffdf8' };
function season(now = new Date()) {
  const force = process.env.EMAIL_SEASON;
  if (force) return force === 'christmas' ? 'christmas' : null;
  const d = new Date(now.getTime() + 6 * 3600e3); // Asia/Dhaka, no DST
  const m = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  return (m === 12 && day >= 20) || (m === 1 && day === 1) ? 'christmas' : null;
}
// A string of fairy lights (coloured bulbs on a wire), drawn with text so every client shows it.
function lights(n = 22) {
  const cols = [X.red, X.gold, '#1f8a4c', '#2f6fd6', '#e0559a'];
  return `<div style="font-size:15px;line-height:14px;letter-spacing:5px;text-align:center;white-space:nowrap;overflow:hidden">${Array.from({ length: n }, (_, i) => `<span style="color:${cols[i % cols.length]}">●</span>`).join('')}</div>`;
}
const snowRow = (c = 'rgba(255,255,255,.55)') => `<div style="font-size:13px;letter-spacing:14px;color:${c};text-align:center;line-height:1;white-space:nowrap;overflow:hidden">❄ ✦ ❅ ✧ ❆ ✦ ❄ ✧ ❅ ✦ ❆</div>`;
function xmasTop(logo, name) {
  return `<tr><td bgcolor="${X.red}" style="background:${X.red};background-image:linear-gradient(160deg,${X.red} 0%,${X.redDark} 100%);border-radius:16px 16px 0 0;padding:22px 24px 18px;text-align:center">
      ${snowRow()}
      <div style="margin:14px 0 4px;font-size:34px;line-height:1">🎄</div>
      <div style="font-family:Georgia,'Times New Roman',serif;font-size:28px;line-height:1.2;font-style:italic;font-weight:700;color:#ffffff;letter-spacing:.3px">Merry Christmas</div>
      <div style="margin-top:6px;font-size:12px;font-weight:700;letter-spacing:.32em;text-transform:uppercase;color:${X.goldSoft}">&amp; a happy new year</div>
      <div style="margin-top:14px">${snowRow('rgba(255,255,255,.35)')}</div>
    </td></tr>
    <tr><td bgcolor="${X.pine}" style="background:${X.pine};padding:8px 0 6px">${lights()}</td></tr>
    <tr><td style="height:5px;font-size:0;line-height:0;background:${X.gold};background-image:repeating-linear-gradient(135deg,${X.red} 0 10px,#ffffff 10px 20px)">&nbsp;</td></tr>
    <tr><td align="center" bgcolor="${X.snow}" style="background:${X.snow};border-left:1px solid ${X.goldSoft};border-right:1px solid ${X.goldSoft};padding:22px 36px 0">
      ${logo ? `<img src="${esc(logo)}" width="190" alt="${esc(name)}" style="display:block;margin:0 auto;width:auto;max-width:190px;max-height:58px;height:auto;border:0">` : `<span style="font-size:22px;font-weight:700;color:${C.navy}">${esc(name)}</span>`}
    </td></tr>`;
}
function xmasWish(name) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 0"><tr>
    <td style="background:${X.cream};border:1px dashed ${X.gold};border-radius:12px;padding:16px 18px;text-align:center">
      <div style="font-size:20px;line-height:1">🎁 ✨ ⛄ ✨ 🎁</div>
      <div style="margin-top:8px;font-family:Georgia,'Times New Roman',serif;font-size:17px;font-style:italic;color:${X.redDark}">Thank you for a wonderful year together.</div>
      <div style="margin-top:4px;font-size:13px;line-height:1.55;color:${C.text}">Wishing you warm, joyful holidays and a brilliant ${new Date(Date.now() + 10 * 86400e3).getUTCFullYear()} from all of us at ${esc(name)}.</div>
    </td></tr></table>`;
}

/**
 * render({ heading, text, cta: {label, url}, note, preheader, reason })
 *  heading   big title at the top of the card
 *  text      body as plain text (paragraphs, "• " lists, links)
 *  cta       main button
 *  note      highlighted notice (e.g. the Mixxbee LLC payment note)
 *  reason    why they're getting this email (footer)
 *  html      optional pre-built HTML block (e.g. an invoice table), shown after the text
 *  after     optional plain text shown after that block
 *  buttons   optional Pay buttons [{label, url}], shown before `after`
 *  alert     optional { title, body } red critical-alert box under the heading
 *  brand     optional reseller white-label branding (brands.js); replaces MithMill's
 */
function render({ heading, text, cta, note, preheader, reason, html, after, buttons, alert, brand: wl, unsubscribe }) {
  const pay = buttons && buttons.length ? buttons : null;
  const name = wl ? wl.name : 'MithMill';
  const logo = wl ? wl.logoUrl : brand.appUrl ? `${brand.appUrl}/logo-full.png?v=2` : '';
  const linkList = wl ? [['Website', wl.website]]
    : [['Website', brand.website], ['Client portal', brand.appUrl], ['Privacy policy', brand.privacyUrl], ['Terms', brand.termsUrl]];
  const links = linkList.filter(([, url]) => url).map(([label, url]) => `<a href="${esc(url)}" style="color:${!wl && season() === 'christmas' ? '#eadfc4' : C.muted};text-decoration:underline">${label}</a>`).join(' &nbsp;·&nbsp; ');
  const support = wl ? wl.supportEmail : brand.supportEmail;
  const xmas = !wl && season() === 'christmas';
  const accent = xmas ? X.red : C.navy;
  const pageBg = xmas ? X.pine : C.bg;

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(heading || '')}</title></head>
<body style="margin:0;padding:0;background:${pageBg};font-family:${FONT};-webkit-font-smoothing:antialiased">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${pageBg}">${esc(preheader || '')}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${pageBg}" style="background:${pageBg}${xmas ? `;background-image:radial-gradient(circle at 20% 10%,rgba(255,255,255,.08) 0 2px,transparent 3px),radial-gradient(circle at 70% 30%,rgba(255,255,255,.07) 0 2px,transparent 3px);background-size:90px 90px,130px 130px` : ''}"><tr><td align="center" style="padding:32px 16px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px">
      ${xmas ? xmasTop(logo, name) : `<tr><td style="height:6px;background:${C.navyDark};border-radius:12px 12px 0 0;font-size:0;line-height:0">&nbsp;</td></tr>`}
      <tr><td style="background:${xmas ? X.snow : '#ffffff'};border:1px solid ${xmas ? X.goldSoft : C.line};border-top:0;border-radius:0 0 ${xmas ? '16px 16px' : '12px 12px'};padding:${xmas ? '8px 36px 28px' : '32px 36px 28px'}">
        ${xmas ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:14px 0 0;border-bottom:1px solid ${X.goldSoft};font-size:0;line-height:0">&nbsp;</td></tr></table>` : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding-bottom:24px;border-bottom:1px solid ${C.line}">
          ${logo ? `<img src="${esc(logo)}" width="210" alt="${esc(name)}" style="display:block;width:auto;max-width:210px;max-height:64px;height:auto;border:0">` : `<span style="font-size:22px;font-weight:700;color:${C.navy}">${esc(name)}</span>`}
        </td></tr></table>`}
        ${heading ? `<h1 style="margin:28px 0 16px;font-size:22px;line-height:1.3;font-weight:700;color:${xmas ? X.redDark : C.ink}">${xmas ? '<span style="font-size:18px">⭐</span> ' : ''}${esc(heading)}</h1>` : '<div style="height:24px"></div>'}
        ${alert ? alertBox(alert) : ''}
        ${textToHtml(text, cta && cta.url)}
        ${html || ''}
        ${pay ? payButtons(pay, accent) : ''}
        ${after ? textToHtml(after) : ''}
        ${cta ? button(cta, Boolean(pay), accent) : ''}
        ${note ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 4px"><tr><td style="background:${C.goldBg};border:1px solid ${C.goldLine};border-radius:10px;padding:14px 16px;font-size:13px;line-height:1.55;color:${C.text}"><strong style="color:${C.gold}">${wl && !wl.mixxbee ? 'Payment details:' : 'Payment notice:'}</strong> ${wl && !wl.mixxbee ? `<br>${linkify(esc(note)).replace(/\n/g, '<br>')}` : esc(note)}</td></tr></table>` : ''}
        ${xmas ? xmasWish(name) : ''}
        <p style="margin:24px 0 0;line-height:1.6;color:${C.text}">${xmas ? 'Warm holiday wishes,' : 'Best regards,'}<br><strong style="color:${C.ink}">The ${esc(name)} team</strong>${xmas ? ' 🎄' : ''}</p>
      </td></tr>
      ${xmas ? `<tr><td style="padding:14px 0 0">${lights(18)}</td></tr>` : ''}
      <tr><td align="center" style="padding:24px 12px 8px;font-size:12px;line-height:1.7;color:${xmas ? 'rgba(255,255,255,.72)' : C.faint}">
        <div style="font-weight:600;color:${xmas ? X.goldSoft : C.navy};font-size:13px">${esc(name)}</div>
        ${wl ? '' : '<div>From Cold to Gold: Email Strategies That Shine</div>'}
        ${links ? `<div style="margin-top:8px">${links}</div>` : ''}
        ${support ? `<div style="margin-top:8px">Questions? <a href="mailto:${esc(support)}" style="color:${xmas ? '#eadfc4' : C.muted}">${esc(support)}</a></div>` : ''}
        ${!wl ? '<div style="margin-top:8px">Payments are collected by Mixxbee LLC, MithMill\'s billing company.</div>'
          : wl.mixxbee ? `<div style="margin-top:8px">Payments are processed by Mixxbee LLC on behalf of ${esc(name)}.</div>` : ''}
        <div style="margin-top:8px">${esc(reason || `You are receiving this email because you have an account with ${name}.`)}</div>
        ${unsubscribe ? `<div style="margin-top:8px">Don't want offers from us? <a href="${esc(unsubscribe)}" style="color:${xmas ? '#eadfc4' : C.muted};text-decoration:underline">Unsubscribe</a></div>` : ''}
        <div style="margin-top:8px">© ${new Date().getFullYear()} ${esc(name)}. All rights reserved.</div>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`;
}

module.exports = { season, render, setBrand, brand, esc, C, linkify, alertBox };

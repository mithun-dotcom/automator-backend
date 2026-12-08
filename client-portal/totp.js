// Authenticator codes (TOTP, RFC 6238) for mailboxes with 2-Step Verification.
// The team attaches each mailbox's authenticator secret (the "setup key"
// Google shows, an otpauth:// link, or a Google Authenticator export); it's
// stored encrypted and only the current 6-digit code ever leaves the server.
const crypto = require('crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ALGOS = { SHA1: 'sha1', SHA256: 'sha256', SHA512: 'sha512' };

function base32Decode(text) {
  const s = String(text || '').toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  if (!s || /[^A-Z2-7]/.test(s)) return null;
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

// { secret (base32), digits, period, algorithm } -> the code for time t (ms).
function code(cfg, t = Date.now()) {
  const key = base32Decode(cfg.secret);
  const counter = Math.floor(t / 1000 / cfg.period);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac(ALGOS[cfg.algorithm] || 'sha1', key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** cfg.digits).padStart(cfg.digits, '0');
}

// What the browser gets: this code, the next one and how long this one lasts.
function current(cfg, t = Date.now()) {
  const ms = cfg.period * 1000;
  return { code: code(cfg, t), next: code(cfg, t + ms), remaining: Math.max(1, Math.ceil((ms - (t % ms)) / 1000)), period: cfg.period };
}

const clean = (cfg) => {
  const key = base32Decode(cfg.secret);
  if (!key || key.length < 10) return null; // Google's keys are 20 bytes; under 10 is a typo
  const digits = [6, 8].includes(Number(cfg.digits)) ? Number(cfg.digits) : 6;
  const period = Number(cfg.period) >= 10 && Number(cfg.period) <= 120 ? Number(cfg.period) : 30;
  const algorithm = ALGOS[String(cfg.algorithm || '').toUpperCase()] ? String(cfg.algorithm).toUpperCase() : 'SHA1';
  return { secret: base32Encode(key), digits, period, algorithm };
};

// A pasted setup key ("abcd efgh ...") or otpauth://totp/... link ->
// { cfg, email } (email from the link's label, when there is one), or null.
function parseOne(raw) {
  const s = String(raw || '').trim();
  if (/^otpauth:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch { return null; }
    if (u.host.toLowerCase() !== 'totp') return null;
    const p = u.searchParams;
    const cfg = clean({ secret: p.get('secret'), digits: p.get('digits'), period: p.get('period'), algorithm: p.get('algorithm') });
    return cfg && { cfg, email: emailIn(decodeURIComponent(u.pathname.slice(1))) };
  }
  const cfg = clean({ secret: s });
  return cfg && { cfg, email: null };
}
const emailIn = (text) => {
  const m = String(text || '').match(/[^\s:@<>()"']+@[^\s:@<>()"']+\.[a-z]{2,}/i);
  return m ? m[0].toLowerCase() : null;
};

// Google Authenticator's "Transfer accounts" QR: otpauth-migration://offline?data=<protobuf>.
// MigrationPayload { repeated OtpParameters otp_parameters = 1; ... }
// OtpParameters { bytes secret = 1; string name = 2; string issuer = 3;
//   Algorithm algorithm = 4 (1 SHA1, 2 SHA256, 3 SHA512); DigitCount digits = 5 (1 six, 2 eight);
//   OtpType type = 6 (1 HOTP, 2 TOTP) }
function readProto(buf) {
  const fields = [];
  let i = 0;
  const varint = () => {
    let r = 0n;
    let shift = 0n;
    for (;;) {
      if (i >= buf.length) throw new Error('truncated');
      const b = buf[i++];
      r |= BigInt(b & 127) << shift;
      if (!(b & 128)) return r;
      shift += 7n;
    }
  };
  while (i < buf.length) {
    const tag = Number(varint());
    const no = tag >> 3;
    const wire = tag & 7;
    if (wire === 0) fields.push({ no, value: Number(varint()) });
    else if (wire === 2) {
      const len = Number(varint());
      if (i + len > buf.length) throw new Error('truncated');
      fields.push({ no, bytes: buf.subarray(i, i + len) });
      i += len;
    } else if (wire === 5) i += 4;
    else if (wire === 1) i += 8;
    else throw new Error('bad wire type');
  }
  return fields;
}
function parseMigration(uri) {
  let data;
  try { data = new URL(String(uri).trim()).searchParams.get('data'); } catch { return null; }
  if (!data) return null;
  const buf = Buffer.from(data.replace(/ /g, '+').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const out = [];
  try {
    for (const f of readProto(buf)) {
      if (f.no !== 1 || !f.bytes) continue;
      const p = {};
      for (const g of readProto(f.bytes)) {
        if (g.no === 1) p.secret = g.bytes;
        else if (g.no === 2) p.name = g.bytes.toString('utf8');
        else if (g.no === 3) p.issuer = g.bytes.toString('utf8');
        else if (g.no === 4) p.algorithm = g.value;
        else if (g.no === 5) p.digits = g.value;
        else if (g.no === 6) p.type = g.value;
      }
      if (!p.secret || p.type === 1) continue; // HOTP (counter) codes aren't supported
      const cfg = clean({ secret: base32Encode(p.secret), digits: p.digits === 2 ? 8 : 6, algorithm: { 2: 'SHA256', 3: 'SHA512' }[p.algorithm] || 'SHA1' });
      if (cfg) out.push({ cfg, email: emailIn(p.name) || emailIn(p.issuer), name: p.name || '' });
    }
  } catch { return null; }
  return out;
}

// Bulk text from the admin: one entry per line, each "email, key",
// "email key", an otpauth:// link (email from its label) or a Google
// Authenticator export link (many accounts). -> { items: [{ email, cfg }], bad: [line] }
function parseBulk(text) {
  const items = [];
  const bad = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim().replace(/^﻿/, '');
    if (!line) continue;
    if (/^otpauth-migration:/i.test(line)) {
      const list = parseMigration(line);
      if (!list) { bad.push(line.slice(0, 60)); continue; }
      for (const a of list) a.email ? items.push({ email: a.email, cfg: a.cfg }) : bad.push(`${a.name || 'An account'} (no email in its name)`);
      continue;
    }
    if (/^otpauth:/i.test(line)) {
      const one = parseOne(line);
      if (one && one.email) items.push({ email: one.email, cfg: one.cfg }); else bad.push(line.slice(0, 60));
      continue;
    }
    const m = line.match(/^"?([^\s,;"]+@[^\s,;"]+)"?\s*[,;\t ]\s*"?(.+?)"?$/);
    const one = m && parseOne(m[2]);
    if (one) items.push({ email: m[1].toLowerCase(), cfg: one.cfg });
    else if (m || !/^"?(email|mailbox|user|login)\b/i.test(line)) bad.push(line.slice(0, 60)); // skip a header row
  }
  return { items, bad };
}

module.exports = { code, current, parseOne, parseBulk, parseMigration, base32Decode, base32Encode };

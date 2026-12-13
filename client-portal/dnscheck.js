// DNS health of a client's sending domain for the mailbox provider it's set up
// on: MX, SPF, DMARC and DKIM. Also detects the provider from the MX records.
const dns = require('dns');

const resolver = new dns.promises.Resolver({ timeout: 4000, tries: 2 });
if (process.env.DNS_SERVERS) resolver.setServers(process.env.DNS_SERVERS.split(',').map((s) => s.trim()).filter(Boolean));
// Swappable for tests.
const api = {
  mx: (d) => resolver.resolveMx(d),
  txt: (d) => resolver.resolveTxt(d),
  cname: (d) => resolver.resolveCname(d),
};

const PROVIDERS = {
  google: { name: 'Google Workspace', mx: /(^|\.)(google|googlemail)\.com$|^aspmx/i, spf: '_spf.google.com', dkim: 'google._domainkey' },
  microsoft: { name: 'Microsoft 365', mx: /\.mail\.protection\.outlook\.com$|\.outlook\.com$/i, spf: 'spf.protection.outlook.com', dkim: 'selector1._domainkey' },
  zoho: { name: 'Zoho', mx: /zoho\./i, spf: 'zoho', dkim: null },
};

// The provider a mailbox type is set up on (by its key/label), or null.
function providerOf(type) {
  const s = `${type && type.inbox_type} ${type && type.label}`;
  if (/google|gmail/i.test(s)) return 'google';
  if (/azure|m365|ms365|o365|microsoft|outlook|office|exchange/i.test(s)) return 'microsoft';
  return null;
}

const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
// "https://www.Example.com/path" -> "www.example.com"; null if it isn't a domain.
function clean(raw) {
  let d = String(raw || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '');
  if (d.includes('@')) return null;
  d = d.replace(/:\d+$/, '').replace(/^www\./, '');
  return DOMAIN_RE.test(d) ? d : null;
}

// "No such record" answers are null; a failed lookup (server error, timeout)
// is retried once and then thrown, so it's never reported as a missing record.
const quiet = async (fn) => {
  for (let attempt = 0; ; attempt += 1) {
    try { return await fn(); } catch (err) {
      if (['ENOTFOUND', 'ENODATA', 'NXDOMAIN'].includes(err.code)) return null;
      if (attempt >= 1) throw err;
    }
  }
};
// Does the domain exist in DNS at all? (NXDOMAIN = not registered, or its
// nameservers aren't set up.) null when that can't be told.
async function exists(domain) {
  try {
    await api.txt(domain);
    return true;
  } catch (err) {
    if (err.code === 'ENODATA') return true;
    if (err.code === 'ENOTFOUND' || err.code === 'NXDOMAIN') return false;
    return null;
  }
}

// Two domains typed with no space between them, e.g.
// "gettopscale.comtopscaleagency.com" -> ["gettopscale.com", "topscaleagency.com"].
// Only split when the glued name doesn't exist in DNS and the second part does.
const GLUED = /^([a-z0-9-]+\.(?:com|net|org|co|io|ai|biz|info|us|uk|ca|au|in|live|online|site|xyz|agency|tech|pro|app|me|store|shop|studio|digital|media|group|solutions|cloud|email|marketing))([a-z0-9-]{3,}\.[a-z.]{2,})$/;
async function splitGlued(name) {
  const m = name.match(GLUED);
  if (!m || !clean(m[1]) || !clean(m[2])) return [name];
  if ((await exists(name)) !== false) return [name];
  return (await exists(m[2])) ? [m[1], m[2]] : [name];
}
const txtOf = (recs) => (recs || []).map((r) => r.join(''));

// -> { status: ok|warning|error, detected, mx, spf, dmarc, dkim, issues: [] }
async function check(domain, expected) {
  const out = { detected: 'none', mx: [], spf: null, dmarc: null, dkim: null, issues: [] };
  try {
    const there = await exists(domain);
    const mx = there === false ? null : await quiet(() => api.mx(domain));
    out.mx = (mx || []).sort((a, b) => a.priority - b.priority).map((r) => r.exchange.toLowerCase());
    // Mail goes to the lowest-priority MX, so that one decides the provider. A domain listing
    // several providers (e.g. Outlook at 0 and Google at 5) is flagged below.
    const kinds = [...new Set(out.mx.map((h) => (Object.entries(PROVIDERS).find(([, p]) => p.mx.test(h)) || ['other'])[0]))];
    out.detected = kinds.find((k) => k !== 'other') || kinds[0] || 'none';
    out.spf = txtOf(await quiet(() => api.txt(domain))).find((t) => /^v=spf1/i.test(t)) || null;
    out.dmarc = txtOf(await quiet(() => api.txt(`_dmarc.${domain}`))).find((t) => /^v=dmarc1/i.test(t)) || null;
    const p = PROVIDERS[expected || out.detected];
    if (p && p.dkim) {
      out.dkim = expected === 'microsoft' || (!expected && out.detected === 'microsoft')
        ? Boolean((await quiet(() => api.cname(`${p.dkim}.${domain}`)) || []).length)
        : txtOf(await quiet(() => api.txt(`${p.dkim}.${domain}`))).some((t) => /v=dkim1|p=/i.test(t));
    }

    const wrongMx = Boolean(out.mx.length && expected && out.detected !== expected);
    if (there === false) out.issues.push('Domain not found in DNS: it isn\'t registered, or its nameservers aren\'t set up yet');
    else if (!out.mx.length) out.issues.push('No MX records: the domain can\'t receive email');
    else if (wrongMx) {
      out.issues.push(`MX points to ${PROVIDERS[out.detected] ? PROVIDERS[out.detected].name : 'another provider'}, not ${PROVIDERS[expected].name}`);
    }
    const extra = kinds.filter((k) => k !== out.detected && PROVIDERS[k]);
    if (extra.length) out.issues.push(`MX also lists ${extra.map((k) => PROVIDERS[k].name).join(', ')}: remove those records so all mail goes to ${PROVIDERS[out.detected] ? PROVIDERS[out.detected].name : 'one provider'}`);
    if (!out.spf) out.issues.push('No SPF record');
    else if (p && !out.spf.toLowerCase().includes(p.spf)) out.issues.push(`SPF doesn't include ${p.name} (include:${p.spf})`);
    if (!out.dmarc) out.issues.push('No DMARC record (_dmarc)');
    if (out.dkim === false) out.issues.push(`DKIM not set up (${p.dkim})`);
    out.status = !out.mx.length || wrongMx ? 'error' : out.issues.length ? 'warning' : 'ok';
  } catch (err) {
    out.status = 'error';
    out.issues.push(`DNS lookup failed (${err.code || err.message}); it will be checked again`);
  }
  return out;
}

module.exports = { check, clean, splitGlued, providerOf, PROVIDERS, api };

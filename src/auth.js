// The office page sits behind Cloudflare Access (Google sign-in, or a
// one-time code by email). Access adds a signed token to every request it
// lets through; it's checked here too, so /office and /api/office stay locked
// even if the Access rule is ever removed by mistake. The person also has to
// be in the office_users table, which gives the name the change log shows.

import { officeUser } from './db.js';

let cache = { domain: '', at: 0, keys: {} };

function b64urlBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)));

async function accessKeys(domain) {
  if (cache.domain === domain && Date.now() - cache.at < 3600000) return cache.keys;
  const res = await fetch('https://' + domain + '/cdn-cgi/access/certs');
  if (!res.ok) throw new Error('Access certs ' + res.status);
  const { keys } = await res.json();
  const out = {};
  for (const jwk of keys) {
    out[jwk.kid] = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  }
  cache = { domain: domain, at: Date.now(), keys: out };
  return out;
}

function cookie(request, name) {
  const m = (request.headers.get('Cookie') || '').match(new RegExp('(?:^|; )' + name + '=([^;]+)'));
  return m ? m[1] : '';
}

/**
 * Who's signed in: {email, name} for someone allowed on the office page.
 * {denied: 'signin'} means there's no good sign-in (the page asks them to
 * sign in again); {denied: 'notlisted', email} means they signed in but
 * aren't an office user.
 */
export async function getOfficeUser(request, env) {
  let email = '';
  if (env.DEV_NO_AUTH === 'true') {
    email = 'dev@localhost';
  } else {
    const domain = env.ACCESS_TEAM_DOMAIN;
    const aud = env.ACCESS_AUD;
    if (!domain || !aud) return { denied: 'signin' };
    const token = request.headers.get('Cf-Access-Jwt-Assertion') || cookie(request, 'CF_Authorization');
    if (!token) return { denied: 'signin' };
    try {
      const [h, p, s] = token.split('.');
      const header = b64urlJson(h);
      const payload = b64urlJson(p);
      const key = (await accessKeys(domain))[header.kid];
      const deny = (why) => { console.log('office denied: ' + why); return { denied: 'signin' }; };
      if (!key) return deny('unknown key');
      const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(s), new TextEncoder().encode(h + '.' + p));
      if (!ok) return deny('bad signature');
      const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
      if (!auds.includes(aud)) return deny('wrong audience');
      // The signature is already checked against this team's keys. A team can
      // have more than one *.cloudflareaccess.com name, so accept any of them.
      if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(payload.iss || '')) return deny('issuer ' + payload.iss);
      if (!payload.exp || payload.exp * 1000 < Date.now()) return deny('expired');
      email = String(payload.email || '').toLowerCase();
    } catch (e) {
      console.error('access check failed', e);
      return { denied: 'signin' };
    }
  }
  const user = await officeUser(env.DB, email);
  if (!user) return { denied: 'notlisted', email: email };
  return { email: email, name: user.name || email };
}

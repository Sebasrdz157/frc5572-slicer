// Who is calling, and what may they do?
//
// Two kinds of credentials are accepted:
//   1. Team sign-in (Auth0, the same login.frc5572.org the Parts Tracker and
//      Inventory Tracker use). The slicer sends the user's Auth0 access token;
//      we check its signature against the tenant's public keys (JWKS), its
//      issuer, audience and expiry, then read the "permissions" claim.
//   2. Access tokens from config.json, ideally one per person so each can be
//      removed on its own and the log shows who did what. "access": "view"
//      limits one to watching; otherwise it can print.
//
// Permissions:
//   view:printers   see status and cameras
//   print:printers  send, start, pause, resume and cancel prints

import crypto from 'node:crypto';

export const PERMS = { VIEW: 'view:printers', PRINT: 'print:printers' };
const ALL = [PERMS.VIEW, PERMS.PRINT];
const CLAIM_NS = 'https://api.frc5572.org/';   // custom claims added by the team's Auth0 Action
const LEEWAY_S = 60;

const authError = (msg, status = 401) => Object.assign(new Error(msg), { status });

const hash = s => crypto.createHash('sha256').update(s).digest();

/**
 * Static tokens from config.json. Either plain strings (a shared token with full
 * access) or one entry per person:
 *   { "name": "Alex", "token": "<openssl rand -hex 24>", "access": "print" | "view" }
 */
export function normalizeTokens(list = []) {
  if (!Array.isArray(list)) throw new Error('config: "tokens" must be a list');
  const seen = new Set();
  return list.map((t, i) => {
    const e = typeof t === 'string' ? { name: 'Team token', token: t, access: 'print' } : { access: 'print', ...t };
    if (typeof e.token !== 'string' || e.token.length < 16) throw new Error(`config: token #${i + 1} must be 16+ characters`);
    if (!['print', 'view'].includes(e.access)) throw new Error(`config: token #${i + 1} "access" must be "print" or "view"`);
    if (typeof e.name !== 'string' || !e.name.trim()) throw new Error(`config: token #${i + 1} needs a "name"`);
    if (/REPLACE/.test(e.token)) throw new Error(`config: token #${i + 1} ("${e.name}") is still the example text; replace it with the output of: openssl rand -hex 24`);
    if (seen.has(e.token)) throw new Error(`config: token #${i + 1} is the same as an earlier one; give each person their own`);
    seen.add(e.token);
    return { name: e.name.trim(), access: e.access, digest: hash(e.token) };
  });
}

/** Find the token entry in constant time (every entry is compared, match or not). */
function matchToken(given, entries) {
  const g = hash(given);
  let found = null;
  for (const e of entries) if (crypto.timingSafeEqual(g, e.digest) && !found) found = e;
  return found;
}

export function createAuth(cfg) {
  const tokens = normalizeTokens(cfg.tokens || []);
  const a0 = cfg.auth0 || null;
  const issuer = a0 && (a0.issuer || `https://${a0.domain}/`);
  const jwksUrl = a0 && (a0.jwksUrl || `https://${a0.domain}/.well-known/jwks.json`);

  let keys = new Map();       // kid -> KeyObject
  let lastFetch = 0;
  let inflight = null;

  async function loadKeys() {
    inflight ||= (async () => {
      try {
        const r = await fetch(jwksUrl, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const { keys: list = [] } = await r.json();
        const next = new Map();
        for (const k of list) {
          if (k.kty !== 'RSA' || !k.kid || (k.use && k.use !== 'sig')) continue;
          next.set(k.kid, crypto.createPublicKey({ key: k, format: 'jwk' }));
        }
        keys = next;
        lastFetch = Date.now();
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  async function keyFor(kid) {
    if (!keys.has(kid) && Date.now() - lastFetch > 30_000) {   // unknown key: refetch, at most every 30 s
      try { await loadKeys(); } catch (err) { throw authError(`Can't check sign-ins right now (${err.message})`, 503); }
    }
    const k = keys.get(kid);
    if (!k) throw authError('Sign-in token was signed by an unknown key');
    return k;
  }

  async function verifyJwt(token) {
    const parts = token.split('.');
    if (parts.length !== 3) throw authError('Malformed sign-in token');
    let header, payload;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url'));
      payload = JSON.parse(Buffer.from(parts[1], 'base64url'));
    } catch { throw authError('Malformed sign-in token'); }
    if (header.alg !== 'RS256') throw authError('Sign-in token uses an unsupported algorithm');

    const key = await keyFor(header.kid);
    const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
    if (!ok) throw authError('Sign-in token signature is invalid');

    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp + LEEWAY_S < now) throw authError('Sign-in expired. Sign in again.');
    if (typeof payload.nbf === 'number' && payload.nbf - LEEWAY_S > now) throw authError('Sign-in token is not valid yet');
    if (payload.iss !== issuer) throw authError('Sign-in token is from the wrong issuer');
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(a0.audience)) throw authError('Sign-in token is not for the print gateway');

    const permissions = (Array.isArray(payload.permissions) ? payload.permissions : []).filter(p => ALL.includes(p));
    return {
      kind: 'auth0',
      id: payload.sub,
      email: payload[CLAIM_NS + 'email'] || null,
      name: payload[CLAIM_NS + 'name'] || null,
      permissions,
    };
  }

  /** Returns the caller, or throws (status 401/503). */
  async function identify(req) {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m) throw authError('Sign in to use the printers');
    const cred = m[1].trim();
    if (a0 && cred.split('.').length === 3) return verifyJwt(cred);
    const hit = tokens.length ? matchToken(cred, tokens) : null;
    if (hit) {
      return { kind: 'token', id: hit.name, email: null, name: hit.name, permissions: hit.access === 'view' ? [PERMS.VIEW] : [...ALL] };
    }
    throw authError(a0 ? 'Sign in to use the printers' : 'Wrong access token. Check it, or ask a mentor for a new one.');
  }

  return { identify, enabled: { auth0: !!a0, tokens: tokens.length > 0 } };
}

/** Short label for logs: the user's email, or "team token". */
export const who = u => u.email || u.name || u.id;

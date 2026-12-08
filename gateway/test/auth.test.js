// Team sign-in (Auth0) checks, using a local fake JWKS and keys made for the test.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createServer } from '../server.js';
import { normalizeTokens } from '../auth.js';

const AUDIENCE = 'https://printers.frc5572.org';
const STATIC = 'static-mentor-token-0123456789';
const ALEX = 'alex-personal-token-0123456789';
const WATCH = 'watch-only-token-0123456789ab';
let jwks, gw, base, issuer;

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });   // not in the JWKS
const KID = 'test-key-1';

function sign(payload, { key = privateKey, kid = KID, alg = 'RS256' } = {}) {
  const enc = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = enc({ alg, typ: 'JWT', kid });
  const body = enc(payload);
  const sig = alg === 'none' ? '' : crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url');
  return `${head}.${body}.${sig}`;
}
const now = () => Math.floor(Date.now() / 1000);
const claims = (extra = {}) => ({
  iss: issuer, aud: [AUDIENCE, `${issuer}userinfo`], sub: 'google-oauth2|123',
  iat: now(), exp: now() + 3600,
  'https://api.frc5572.org/email': 'student@example.org',
  permissions: ['view:printers'],
  ...extra,
});

before(async () => {
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };
  jwks = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ keys: [jwk] })); });
  await new Promise(r => jwks.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${jwks.address().port}/`;

  gw = createServer({
    allowedOrigins: [], maxUploadMB: 5, tokens: [STATIC, { name: 'Alex', token: ALEX }, { name: 'Lab screen', token: WATCH, access: 'view' }],
    auth0: { domain: 'unused.example', issuer, jwksUrl: `${issuer}.well-known/jwks.json`, audience: AUDIENCE },
    printers: [{ id: 'k1c', name: 'K1C', model: 'k1c', type: 'mock' }],
  });
  await new Promise(r => gw.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${gw.address().port}/api`;
});
after(() => { gw.close(); jwks.close(); });

const get = (p, token) => fetch(base + p, { headers: { Authorization: `Bearer ${token}` } });
const post = (p, token, body = '') => fetch(base + p, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body });

test('signed-in viewer can see printers and who they are', async () => {
  const t = sign(claims());
  assert.equal((await get('/printers', t)).status, 200);
  const me = await (await get('/me', t)).json();
  assert.deepEqual(me, { email: 'student@example.org', name: null, kind: 'auth0', permissions: ['view:printers'] });
});

test('viewer cannot print, pause or cancel (403 with a helpful message)', async () => {
  const t = sign(claims());
  const r = await post('/printers/k1c/upload?filename=a.gcode&start=1', t, 'G28');
  assert.equal(r.status, 403);
  assert.match((await r.json()).error, /Ask a mentor for printing access/);
  assert.equal((await post('/printers/k1c/cancel', t)).status, 403);
});

test('printer permission can send and control prints', async () => {
  const t = sign(claims({ permissions: ['view:printers', 'print:printers'] }));
  assert.equal((await post('/printers/k1c/upload?filename=a.gcode&start=1', t, 'G28')).status, 200);
  assert.equal((await post('/printers/k1c/pause', t)).status, 200);
  assert.equal((await post('/printers/k1c/cancel', t)).status, 200);
});

test('no permissions at all: 403 even for viewing', async () => {
  assert.equal((await get('/printers', sign(claims({ permissions: [] })))).status, 403);
});

test('unknown permissions in the token are ignored', async () => {
  const me = await (await get('/me', sign(claims({ permissions: ['view:printers', 'edit:inventory'] })))).json();
  assert.deepEqual(me.permissions, ['view:printers']);
});

test('rejects expired, wrong audience, wrong issuer, forged and alg=none tokens', async () => {
  const cases = {
    expired: sign(claims({ exp: now() - 3600 })),
    'wrong audience': sign(claims({ aud: 'https://parts.frc5572.org' })),
    'wrong issuer': sign(claims({ iss: 'https://evil.example/' })),
    'signed by another key': sign(claims(), { key: other.privateKey }),
    'unknown key id': sign(claims(), { kid: 'nope' }),
    'alg none': sign(claims(), { alg: 'none' }),
    'tampered payload': (() => { const [h, , s] = sign(claims()).split('.'); return `${h}.${Buffer.from(JSON.stringify(claims({ permissions: ['view:printers', 'print:printers'] }))).toString('base64url')}.${s}`; })(),
    garbage: 'a.b.c',
  };
  for (const [name, t] of Object.entries(cases)) {
    assert.equal((await get('/printers', t)).status, 401, name);
  }
});

test('static mentor token still works with full access', async () => {
  const me = await (await get('/me', STATIC)).json();
  assert.equal(me.kind, 'token');
  assert.deepEqual(me.permissions, ['view:printers', 'print:printers']);
  assert.equal((await post('/printers/k1c/cancel', STATIC)).status, 200);
});

test('missing credential is 401', async () => {
  assert.equal((await fetch(base + '/printers')).status, 401);
  assert.equal((await fetch(base + '/me')).status, 401);
});

test('per-person tokens: name shows up, view-only cannot print', async () => {
  const alex = await (await get('/me', ALEX)).json();
  assert.deepEqual(alex, { email: null, name: 'Alex', kind: 'token', permissions: ['view:printers', 'print:printers'] });
  assert.equal((await post('/printers/k1c/pause', ALEX)).status, 200);

  const screen = await (await get('/me', WATCH)).json();
  assert.deepEqual(screen.permissions, ['view:printers']);
  assert.equal((await get('/printers', WATCH)).status, 200);
  assert.equal((await post('/printers/k1c/upload?filename=a.gcode', WATCH, 'G28')).status, 403);

  assert.equal((await get('/printers', ALEX + 'x')).status, 401);
});

test('token config is checked', () => {
  assert.throws(() => normalizeTokens(['short']), /must be 16\+ characters/);
  assert.throws(() => normalizeTokens([{ name: 'A', token: ALEX }, { name: 'B', token: ALEX }]), /same as an earlier one/);
  assert.throws(() => normalizeTokens([{ name: 'A', token: ALEX, access: 'admin' }]), /"print" or "view"/);
  assert.throws(() => normalizeTokens([{ token: ALEX }]), /needs a "name"/);
  assert.throws(() => normalizeTokens([{ name: 'A', token: 'REPLACE-with-output-of: openssl rand -hex 24' }]), /still the example text/);
});

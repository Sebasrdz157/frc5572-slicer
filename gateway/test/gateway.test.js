import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, cleanFilename } from '../server.js';

const TOKEN = 'test-token-0123456789';
let server, base;

before(async () => {
  server = createServer({
    port: 0, host: '127.0.0.1', allowedOrigins: ['https://sebasrdz157.github.io'], maxUploadMB: 1, tokens: [TOKEN],
    printers: [
      { id: 'k1c', name: 'K1C', model: 'k1c', type: 'mock', printSeconds: 100 },
      { id: 'a1', name: 'A1', model: 'a1', type: 'mock' },
    ],
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(() => server.close());

const auth = { Authorization: `Bearer ${TOKEN}` };

test('health needs no token', async () => {
  const r = await fetch(`${base}/health`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).printers, 2);
});

test('printer routes reject missing or wrong tokens', async () => {
  assert.equal((await fetch(`${base}/printers`)).status, 401);
  assert.equal((await fetch(`${base}/printers`, { headers: { Authorization: 'Bearer nope' } })).status, 401);
});

test('lists printers with status', async () => {
  const j = await (await fetch(`${base}/printers`, { headers: auth })).json();
  assert.deepEqual(j.printers.map(p => [p.id, p.model, p.status.state]), [['k1c', 'k1c', 'idle'], ['a1', 'a1', 'idle']]);
});

test('CORS: allowed origin gets headers, others do not', async () => {
  const ok = await fetch(`${base}/printers`, { method: 'OPTIONS', headers: { Origin: 'https://sebasrdz157.github.io' } });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://sebasrdz157.github.io');
  const bad = await fetch(`${base}/printers`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
  assert.equal(bad.status, 403);
  assert.equal(bad.headers.get('access-control-allow-origin'), null);
});

test('upload + start, then pause, resume, cancel', async () => {
  const up = await fetch(`${base}/printers/k1c/upload?filename=my part.gcode&start=1`, { method: 'POST', headers: auth, body: 'G28\nG1 X10\n' });
  assert.equal(up.status, 200);
  assert.equal((await up.json()).filename, 'my_part.gcode');

  const st = async () => (await (await fetch(`${base}/printers/k1c/status`, { headers: auth })).json()).status;
  assert.equal((await st()).state, 'printing');

  const busy = await fetch(`${base}/printers/k1c/upload?filename=b.gcode&start=1`, { method: 'POST', headers: auth, body: 'G28' });
  assert.equal(busy.status, 409, 'a busy printer refuses a second start');

  await fetch(`${base}/printers/k1c/pause`, { method: 'POST', headers: auth });
  assert.equal((await st()).state, 'paused');
  await fetch(`${base}/printers/k1c/resume`, { method: 'POST', headers: auth });
  assert.equal((await st()).state, 'printing');
  await fetch(`${base}/printers/k1c/cancel`, { method: 'POST', headers: auth });
  assert.equal((await st()).state, 'idle');
});

test('upload size limit', async () => {
  const r = await fetch(`${base}/printers/a1/upload?filename=big.gcode.3mf`, { method: 'POST', headers: auth, body: Buffer.alloc(2 * 1048576) });
  assert.equal(r.status, 413);
});

test('snapshot returns an image', async () => {
  const r = await fetch(`${base}/printers/a1/snapshot`, { headers: auth });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.ok((await r.arrayBuffer()).byteLength > 100);
});

test('unknown printer is 404', async () => {
  assert.equal((await fetch(`${base}/printers/nope/status`, { headers: auth })).status, 404);
});

test('cleanFilename', () => {
  assert.equal(cleanFilename('../../etc/passwd'), 'passwd.gcode');
  assert.equal(cleanFilename('bracket v2.gcode.3mf', '.gcode.3mf'), 'bracket_v2.gcode.3mf');
  assert.match(cleanFilename(''), /^print_\d+\.gcode$/);
});

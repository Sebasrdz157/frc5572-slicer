// 5572 print gateway: one small HTTP API in front of every team printer.
//
// The slicer (on GitHub Pages) can't talk to the printers itself: they're on a
// private network behind the Pi, and some speak protocols browsers can't open
// (the Bambu A1 uses MQTT + FTPS). So the slicer talks to this server, through
// Tailscale Funnel (or a Cloudflare Tunnel), and this server talks to each printer its own way.
//
//   GET  /api/health                      no auth; for checking the tunnel
//   GET  /api/me                          who you are and what you may do
//   GET  /api/printers                    every printer with its current status       (view:printers)
//   GET  /api/printers/:id/status                                                      (view:printers)
//   GET  /api/printers/:id/snapshot       one camera frame (JPEG)                      (view:printers)
//   POST /api/printers/:id/upload?filename=part.gcode&start=1   body = raw file bytes (print:printers)
//   POST /api/printers/:id/pause | resume | cancel                                    (print:printers)
//
// Every request except /api/health needs "Authorization: Bearer <credential>":
// a team sign-in (Auth0 access token) or a static token from config.json.
// See auth.js.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrinter } from './printers/index.js';
import { createAuth, normalizeTokens, PERMS, who } from './auth.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export function loadConfig(file) {
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const tokens = normalizeTokens(cfg.tokens ?? []);   // throws on bad entries
  if (cfg.auth0 && (!cfg.auth0.domain || !cfg.auth0.audience)) {
    throw new Error('config: "auth0" needs "domain" and "audience"');
  }
  if (!tokens.length && !cfg.auth0) throw new Error('config: set up "auth0" sign-in, "tokens", or both');
  if (!Array.isArray(cfg.printers)) throw new Error('config: "printers" must be a list');
  const ids = new Set();
  for (const p of cfg.printers) {
    if (!/^[a-z0-9-]+$/.test(p.id || '')) throw new Error(`config: printer id "${p.id}" must be lowercase letters, digits and dashes`);
    if (ids.has(p.id)) throw new Error(`config: duplicate printer id "${p.id}"`);
    ids.add(p.id);
  }
  return {
    port: 8787,
    host: '127.0.0.1',            // the tunnel runs on the same Pi, so nothing else needs to reach this
    allowedOrigins: [],
    maxUploadMB: 200,
    ...cfg,
  };
}

const json = (res, code, body, headers = {}) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(JSON.stringify(body));
};

function readBody(req, limit) {
  const tooBig = () => Object.assign(new Error(`File is larger than ${limit / 1048576} MB`), { status: 413 });
  if (Number(req.headers['content-length']) > limit) return Promise.reject(tooBig());
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size <= limit) chunks.push(c);   // past the limit: keep draining so the reply still reaches the client
    });
    req.on('end', () => (size > limit ? reject(tooBig()) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

/** Keep only safe file name characters; printers choke on spaces and odd symbols. */
export function cleanFilename(name, fallbackExt = '.gcode') {
  let n = path.basename(String(name || '')).replace(/[^\w.+-]/g, '_').replace(/^\.+/, '');
  if (!n) n = `print_${Date.now()}${fallbackExt}`;
  if (!/\.(gcode|gco|g|gcode\.3mf|3mf)$/i.test(n)) n += fallbackExt;
  return n.slice(-120);
}

export function createServer(cfg) {
  const printers = new Map(cfg.printers.map(p => [p.id, createPrinter(p)]));
  const limit = cfg.maxUploadMB * 1048576;
  const auth = createAuth(cfg);

  async function safeStatus(p) {
    try { return await p.status(); } catch (err) { return { state: 'offline', message: err.message }; }
  }

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    const cors = origin && cfg.allowedOrigins.includes(origin)
      ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {};
    if (req.method === 'OPTIONS') {
      res.writeHead(cors['Access-Control-Allow-Origin'] ? 204 : 403, {
        ...cors,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '600',
      });
      return res.end();
    }
    for (const [k, v] of Object.entries(cors)) res.setHeader(k, v);

    const url = new URL(req.url, 'http://gateway');
    const parts = url.pathname.split('/').filter(Boolean);   // ['api', 'printers', id, action]
    try {
      if (parts[0] !== 'api') return json(res, 404, { error: 'Not found' });
      if (parts[1] === 'health' && req.method === 'GET') return json(res, 200, { ok: true, printers: printers.size });
      if (parts[1] !== 'printers' && parts[1] !== 'me') return json(res, 404, { error: 'Not found' });

      const user = await auth.identify(req);
      const can = perm => user.permissions.includes(perm);
      if (parts[1] === 'me') {
        return json(res, 200, { email: user.email, name: user.name, kind: user.kind, permissions: user.permissions });
      }
      const needs = req.method === 'GET' ? PERMS.VIEW : PERMS.PRINT;
      if (!can(needs)) {
        return json(res, 403, {
          error: needs === PERMS.PRINT
            ? "Your account can view the printers but not print. Ask a mentor for printing access."
            : "Your account doesn't have access to the printers yet. Ask a mentor.",
        });
      }

      if (parts.length === 2 && req.method === 'GET') {
        const list = await Promise.all([...printers.values()].map(async p => ({ ...p.info(), status: await safeStatus(p) })));
        return json(res, 200, { printers: list });
      }

      const p = printers.get(parts[2]);
      if (!p) return json(res, 404, { error: `No printer "${parts[2]}"` });
      const action = parts[3];

      if (action === 'status' && req.method === 'GET') return json(res, 200, { ...p.info(), status: await safeStatus(p) });

      if (action === 'snapshot' && req.method === 'GET') {
        const img = await p.snapshot();
        if (!img) return json(res, 404, { error: 'This printer has no camera set up' });
        res.writeHead(200, { 'Content-Type': img.contentType || 'image/jpeg', 'Cache-Control': 'no-store' });
        return res.end(img.data);
      }

      if (req.method !== 'POST') return json(res, 405, { error: 'Method not allowed' });

      if (action === 'upload') {
        const data = await readBody(req, limit);
        if (!data.length) return json(res, 400, { error: 'Empty file' });
        const filename = cleanFilename(url.searchParams.get('filename'), p.defaultExt);
        const start = url.searchParams.get('start') === '1';
        const st = await safeStatus(p);
        if (start && ['printing', 'paused'].includes(st.state)) {
          return json(res, 409, { error: `${p.info().name} is busy (${st.state}). Wait for it to finish or cancel the current print.` });
        }
        if (st.state === 'offline') return json(res, 503, { error: `${p.info().name} is offline: ${st.message || 'no response'}` });
        console.log(`[${p.id}] upload ${filename} (${(data.length / 1048576).toFixed(1)} MB) start=${start} by ${who(user)}`);
        await p.upload(data, filename, { start });
        return json(res, 200, { ok: true, filename, started: start });
      }

      if (['pause', 'resume', 'cancel'].includes(action)) {
        console.log(`[${p.id}] ${action} by ${who(user)}`);
        await p[action]();
        return json(res, 200, { ok: true });
      }

      return json(res, 404, { error: 'Not found' });
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        if (req.headers.authorization) console.warn(`denied ${req.method} ${url.pathname}: ${err.message}`);   // wrong token, not just "not signed in"
        return json(res, err.status, { error: err.message });
      }
      if (err.status === 413) {
        console.warn(`${req.method} ${url.pathname}: ${err.message}`);
        return json(res, 413, { error: err.message }, { Connection: 'close' });
      }
      console.error(`${req.method} ${url.pathname}:`, err);
      return json(res, err.status || 502, { error: err.message || String(err) });
    }
  });

  server.printers = printers;
  server.on('close', () => { for (const p of printers.values()) p.close?.(); });
  return server;
}

// Run directly: node server.js [--config path]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--config');
  const file = path.resolve(here, i > 0 ? process.argv[i + 1] : 'config.json');
  const cfg = loadConfig(file);
  const server = createServer(cfg);
  server.listen(cfg.port, cfg.host, () => {
    console.log(`5572 print gateway on http://${cfg.host}:${cfg.port} with ${cfg.printers.length} printer(s): ${cfg.printers.map(p => p.id).join(', ')}`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

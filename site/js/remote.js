// Remote printing: talks to the 5572 print gateway on the Pi (gateway/ in this
// repo) through its public tunnel address (Tailscale Funnel). Shows every printer's status and
// camera, sends the current slice, and pauses / resumes / cancels prints.
//
// People sign in with their team account (Auth0 at login.frc5572.org, like the
// Parts Tracker); what they may do comes from their Auth0 permissions
// (view:printers, print:printers). Until sign-in is set up, each person uses
// their own access token from the gateway's config.json.
// The token is kept only until the browser closes unless "Remember" is ticked.

import { escapeHtml } from './settings-ui.js';
import { REMOTE } from './remote-config.js';

const KEY = 'frc5572-gateway-v1';
const POLL_MS = 4000;
const CAM_MS = 3000;
const AUTH0_JS = 'https://cdn.auth0.com/js/auth0-spa-js/2.19/auth0-spa-js.production.js';
const STATE_LABEL = { idle: 'Ready', printing: 'Printing', paused: 'Paused', finished: 'Finished', error: 'Error', offline: 'Offline' };

const $ = id => document.getElementById(id);

export function initRemote({ getPrintFile, currentModel, modelName, hasSlice, toast }) {
  let conn = load();
  save();                          // drops a token an older version left in localStorage
  let printers = [];
  let open = false;
  let pollTimer = null, camTimer = null;
  const cams = new Map();          // printer id -> object URL of the latest frame
  const camOn = new Set();
  const busy = new Set();          // printer ids with a request in flight
  const confirming = new Set();    // printer ids showing "Confirm cancel"
  let sending = null;              // { id, pct }
  let lastError = '';
  let me = null;                   // { email, name, kind, permissions } from /api/me

  // The access token stays only until the browser closes (sessionStorage), unless
  // the person ticks "Remember on this computer": school PCs are shared.
  function load() {
    const d = { url: '', token: '', start: true, remember: false };
    try {
      const c = { ...d, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
      if (!c.remember) c.token = sessionStorage.getItem(KEY + '-token') || '';
      return c;
    } catch { return d; }
  }
  function save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(conn.remember ? conn : { ...conn, token: '' }));
      if (conn.remember || !conn.token) sessionStorage.removeItem(KEY + '-token');
      else sessionStorage.setItem(KEY + '-token', conn.token);
    } catch { /* storage unavailable */ }
  }
  const gatewayUrl = () => (conn.url || REMOTE.gatewayUrl || '').replace(/\/+$/, '');
  const api = p => gatewayUrl() + '/api' + p;
  const canPrint = () => !!me?.permissions?.includes('print:printers');

  // ---------------------------------------------------------------- team sign-in (Auth0)
  const a0cfg = REMOTE.auth0 || {};
  const signInAvailable = !!(a0cfg.domain && a0cfg.clientId && a0cfg.audience);
  let a0 = null;            // Auth0 client once loaded
  let a0loading = null;
  let signedIn = false;

  function loadAuth0() {
    if (!signInAvailable) return Promise.resolve(null);
    a0loading ||= new Promise((resolve, reject) => {
      if (window.auth0?.createAuth0Client) return resolve();
      const s = Object.assign(document.createElement('script'), { src: AUTH0_JS, async: true });
      s.onload = resolve;
      s.onerror = () => reject(new Error("Couldn't load the team sign-in. Check your internet connection."));
      document.head.append(s);
    }).then(async () => {
      a0 = await window.auth0.createAuth0Client({
        domain: a0cfg.domain,
        clientId: a0cfg.clientId,
        authorizationParams: { audience: a0cfg.audience, redirect_uri: location.origin + location.pathname },
        cacheLocation: 'localstorage',
        useRefreshTokens: true,        // the login domain is another site, so silent iframe refresh would be blocked
      });
      signedIn = await a0.isAuthenticated();
      return a0;
    }).catch(err => { a0loading = null; throw err; });
    return a0loading;
  }

  async function credential() {
    if (signInAvailable && signedIn && a0) {
      try {
        return await a0.getTokenSilently({ authorizationParams: { audience: a0cfg.audience } });
      } catch {
        signedIn = false;          // expired or revoked: show Sign in again
        me = null;
        renderAccount();
      }
    }
    return conn.token || null;
  }
  const ready = () => !!gatewayUrl() && (signedIn || !!conn.token);

  async function call(method, p) {
    const cred = await credential();
    if (!cred) throw new Error('Sign in to use the printers.');
    let r;
    try {
      r = await fetch(api(p), { method, headers: { Authorization: `Bearer ${cred}` } });
    } catch {
      throw new Error("Can't reach the print gateway. Check the address, and that the Pi is on and online.");
    }
    if (!r.ok) {
      let msg = `Gateway answered HTTP ${r.status}`;
      try { msg = (await r.json()).error || msg; } catch { /* not JSON */ }
      throw Object.assign(new Error(msg), { status: r.status });
    }
    return r;
  }

  let meError = '';
  async function loadMe() {
    try { me = await (await call('GET', '/me')).json(); meError = ''; } catch (err) { me = null; meError = err.message; }
  }

  // ---------------------------------------------------------------- dialog
  const overlay = document.createElement('div');
  overlay.id = 'remote-overlay';
  overlay.className = 'hidden';
  const modal = document.createElement('div');
  modal.id = 'remote-modal';
  modal.className = 'hidden';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'remote-title');
  modal.innerHTML = `
    <div class="settings-header">
      <h2 id="remote-title">Printers</h2>
      <span class="header-actions">
        <span class="remote-who" id="remote-who"></span>
        <button class="btn btn-default btn-sm" id="remote-conn-toggle">Account</button>
        <button class="icon-btn" id="remote-close" aria-label="Close">✕</button>
      </span>
    </div>
    <div class="remote-conn hidden" id="remote-conn">
      <div class="remote-account" id="remote-account"></div>
      <details class="remote-advanced" id="remote-advanced">
        <summary>Gateway address and access token</summary>
        <form id="remote-conn-form" autocomplete="off">
          <label class="remote-field"><span class="meta-label">Gateway address</span>
            <input class="admin-input" id="remote-url" type="url" placeholder="https://printpi.example.ts.net"></label>
          <label class="remote-field"><span class="meta-label">Access token</span>
            <input class="admin-input" id="remote-token" type="password" placeholder="Your own token from a mentor"></label>
          <div class="remote-conn-actions">
            <label class="remote-remember" title="Leave off on shared computers: the token is forgotten when the browser closes">
              <input type="checkbox" id="remote-remember"> Remember on this computer</label>
            <span class="spacer"></span>
            <button type="button" class="btn btn-default" id="remote-forget">Forget</button>
            <button type="submit" class="btn btn-default">Save</button>
          </div>
        </form>
      </details>
      <span class="remote-conn-msg" id="remote-conn-msg"></span>
    </div>
    <div class="remote-send-bar" id="remote-send-bar"></div>
    <div class="remote-list" id="remote-list"></div>`;
  document.body.append(overlay, modal);

  function renderAccount() {
    const box = $('remote-account');
    const whoEl = $('remote-who');
    if (signedIn && me) {
      const role = canPrint() ? 'can print' : 'view only';
      box.innerHTML = `<span>Signed in as <strong>${escapeHtml(me.email || me.name || 'team member')}</strong> (${role}).</span>
        <button class="btn btn-default btn-sm" id="remote-signout">Sign out</button>`;
      whoEl.textContent = me.email || '';
    } else if (signedIn) {
      box.innerHTML = `<span>Signed in. Connecting…</span><button class="btn btn-default btn-sm" id="remote-signout">Sign out</button>`;
      whoEl.textContent = '';
    } else if (signInAvailable) {
      box.innerHTML = `<span>Sign in with your team account to use the printers.</span>
        <button class="btn btn-primary" id="remote-signin" ${a0 ? '' : 'disabled'}>${a0 ? 'Sign in' : 'Loading sign-in…'}</button>`;
      whoEl.textContent = '';
    } else {
      box.innerHTML = me
        ? `<span>Connected as <strong>${escapeHtml(me.name || 'team member')}</strong> (${canPrint() ? 'can print' : 'view only'}).</span>`
        : `<span>Enter the gateway address and your access token. A mentor gives each person their own.</span>`;
      whoEl.textContent = me?.name || '';
    }
    if (!signInAvailable || conn.token || !REMOTE.gatewayUrl) $('remote-advanced').open = !ready();
  }

  async function show(mode) {
    open = true;
    overlay.classList.remove('hidden');
    modal.classList.remove('hidden');
    $('remote-title').textContent = mode === 'send' ? 'Send to printer' : 'Printers';
    modal.dataset.mode = mode;
    $('remote-conn').classList.toggle('hidden', ready());
    renderAccount();
    render();
    pollTimer = setInterval(refresh, POLL_MS);
    camTimer = setInterval(refreshCams, CAM_MS);
    try {
      await loadAuth0();
    } catch (err) {
      $('remote-conn-msg').textContent = err.message;
    }
    if (signedIn || conn.token) await loadMe();
    $('remote-conn').classList.toggle('hidden', ready() && !!me);
    renderAccount();
    refresh();
  }
  function hide() {
    open = false;
    overlay.classList.add('hidden');
    modal.classList.add('hidden');
    clearInterval(pollTimer); clearInterval(camTimer);
    confirming.clear();
  }
  overlay.addEventListener('click', hide);
  $('remote-close').addEventListener('click', hide);
  document.addEventListener('keydown', e => { if (open && e.key === 'Escape') hide(); });

  $('remote-conn-toggle').addEventListener('click', () => {
    $('remote-url').value = conn.url || REMOTE.gatewayUrl || '';
    $('remote-token').value = conn.token;
    $('remote-remember').checked = conn.remember;
    $('remote-conn').classList.toggle('hidden');
    renderAccount();
  });

  async function afterCredentialChange() {
    $('remote-conn-msg').textContent = 'Connecting…';
    printers = []; lastError = ''; rejected = false;   // don't keep showing what the previous credential could see
    render();
    await loadMe();
    if (!me) {
      $('remote-conn-msg').textContent = !gatewayUrl() ? 'Enter the gateway address (ask a mentor).'
        : meError || "Couldn't connect. Check the gateway address.";
    } else {
      $('remote-conn-msg').textContent = '';
      $('remote-conn').classList.add('hidden');
    }
    renderAccount();
    await refresh();
  }

  $('remote-account').addEventListener('click', async e => {
    if (e.target.id === 'remote-signin' && a0) {
      try {
        await a0.loginWithPopup({ authorizationParams: { audience: a0cfg.audience } });
        signedIn = await a0.isAuthenticated();
      } catch (err) {
        $('remote-conn-msg').textContent = err?.error === 'popup_closed' || /closed/i.test(err?.message || '')
          ? 'Sign-in window was closed.'
          : `Sign-in failed: ${err?.message || err}. If a pop-up was blocked, allow pop-ups for this site.`;
        return;
      }
      await afterCredentialChange();
    } else if (e.target.id === 'remote-signout' && a0) {
      signedIn = false;
      me = null;
      printers = [];
      // clear the local session only; stay on the slicer instead of redirecting
      await a0.logout({ openUrl: false });
      renderAccount();
      render();
    }
  });

  $('remote-conn-form').addEventListener('submit', async e => {
    e.preventDefault();
    conn.url = $('remote-url').value.trim().replace(/\/+$/, '');
    conn.token = $('remote-token').value.trim();
    conn.remember = $('remote-remember').checked;
    save();
    await afterCredentialChange();
  });
  $('remote-forget').addEventListener('click', () => {
    conn = { url: '', token: '', start: conn.start, remember: false };
    save();
    $('remote-remember').checked = false;
    if (!signedIn) { me = null; printers = []; }
    $('remote-url').value = REMOTE.gatewayUrl || ''; $('remote-token').value = '';
    renderAccount();
    render();
  });

  // ---------------------------------------------------------------- data
  let rejected = false;            // gateway refused this credential: stop polling until it changes
  async function refresh() {
    if (!ready() || !open || rejected) return;
    try {
      printers = (await (await call('GET', '/printers')).json()).printers;
      lastError = '';
    } catch (err) {
      lastError = err.message;
      if (err.status === 401) { rejected = true; printers = []; }
    }
    render();
  }

  async function refreshCams() {
    if (!open) return;
    await Promise.all([...camOn].map(async id => {
      try {
        const blob = await (await call('GET', `/printers/${id}/snapshot`)).blob();
        const old = cams.get(id);
        cams.set(id, URL.createObjectURL(blob));
        if (old) URL.revokeObjectURL(old);
        const img = modal.querySelector(`img[data-cam="${CSS.escape(id)}"]`);
        if (img) img.src = cams.get(id);
      } catch (err) {
        const box = modal.querySelector(`[data-cam-box="${CSS.escape(id)}"]`);
        if (box) box.dataset.err = err.message;
      }
    }));
  }

  // ---------------------------------------------------------------- actions
  async function control(id, action) {
    busy.add(id); render();
    try {
      await call('POST', `/printers/${id}/${action}`);
      toast(`${nameOf(id)}: ${{ pause: 'pausing', resume: 'resuming', cancel: 'print cancelled' }[action]}.`);
    } catch (err) {
      toast(`${nameOf(id)}: ${err.message}`, true);
    } finally {
      busy.delete(id);
      confirming.delete(id);
      await refresh();
    }
  }

  async function send(id) {
    const p = printers.find(x => x.id === id);
    if (!p || sending) return;
    let file;
    try {
      file = await getPrintFile();
    } catch (err) {
      toast(`Couldn't prepare the file: ${err.message}`, true);
      return;
    }
    if (!file) return;
    sending = { id, pct: 0 };
    render();
    const start = conn.start;
    try {
      const cred = await credential();
      if (!cred) throw new Error('Sign in again to send prints.');
      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', api(`/printers/${id}/upload?filename=${encodeURIComponent(file.name)}&start=${start ? 1 : 0}`));
        xhr.setRequestHeader('Authorization', `Bearer ${cred}`);
        xhr.upload.onprogress = e => {
          if (e.lengthComputable) { sending.pct = e.loaded / e.total; renderSendBar(); }
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) return resolve();
          let msg = `Gateway answered HTTP ${xhr.status}`;
          try { msg = JSON.parse(xhr.responseText).error || msg; } catch { /* not JSON */ }
          reject(new Error(msg));
        };
        xhr.onerror = () => reject(new Error("Lost the connection to the print gateway while sending."));
        xhr.send(file.blob);
      });
      toast(start ? `Sent to ${p.name}. The print is starting.` : `Uploaded to ${p.name}. Start it from the printer when you're ready.`);
      camOn.add(id);
    } catch (err) {
      toast(`Send to ${p.name} failed: ${err.message}`, true);
    } finally {
      sending = null;
      await refresh();
      refreshCams();
    }
  }

  const nameOf = id => printers.find(p => p.id === id)?.name || id;

  // ---------------------------------------------------------------- render
  function renderSendBar() {
    const bar = $('remote-send-bar');
    if (!ready() || !me || modal.dataset.mode !== 'send' && !sending) { bar.innerHTML = ''; return; }
    if (!canPrint()) {
      bar.innerHTML = `<span>Your account can view the printers but not send prints. Ask a mentor for printing access.</span>`;
      return;
    }
    if (sending) {
      bar.innerHTML = `<div class="remote-sending"><span>Sending to ${escapeHtml(nameOf(sending.id))}… ${Math.round(sending.pct * 100)}%</span>
        <div class="progress-bar"><div class="progress-fill" style="width:${sending.pct * 100}%"></div></div></div>`;
      return;
    }
    bar.innerHTML = hasSlice()
      ? `<span>Current slice: <strong>${escapeHtml(modelName())}</strong>. Pick a printer below.</span>
         <label class="check"><input type="checkbox" id="remote-start" ${conn.start ? 'checked' : ''}> Start printing right away</label>`
      : `<span>Slice the plate first, then send it from here.</span>`;
  }

  function render() {
    if (!open) return;
    renderSendBar();
    const list = $('remote-list');
    if (!ready()) { list.innerHTML = ''; return; }
    if (!printers.length) {
      list.innerHTML = `<p class="remote-empty">${lastError ? escapeHtml(lastError) : 'Loading printers…'}</p>`;
      return;
    }
    const model = currentModel();
    list.innerHTML = (lastError ? `<p class="notice">${escapeHtml(lastError)} Showing the last known status.</p>` : '') +
      printers.map(p => card(p, model)).join('');
  }

  function card(p, model) {
    const s = p.status || { state: 'offline' };
    const active = s.state === 'printing' || s.state === 'paused';
    const pct = Math.round((s.progress || 0) * 100);
    const temps = [s.nozzle != null && `Nozzle ${Math.round(s.nozzle)} °C`, s.bed != null && `Bed ${Math.round(s.bed)} °C`].filter(Boolean).join(' · ');
    const mismatch = p.model && model && p.model !== model;
    const mayPrint = canPrint();
    const canSend = mayPrint && hasSlice() && !sending && !busy.has(p.id) && !active && s.state !== 'offline' && s.state !== 'error' && !mismatch;
    const sendTitle = !mayPrint ? 'Your account can view but not print'
      : !hasSlice() ? 'Slice the plate first'
      : mismatch ? `This slice is for a different printer. Pick the ${p.name} preset and slice again.`
      : active ? 'Busy with another print' : s.state === 'offline' ? 'Printer is offline' : '';
    const b = busy.has(p.id);
    return `
      <section class="remote-card state-${s.state}" data-id="${escapeHtml(p.id)}">
        <div class="remote-card-head">
          <span class="remote-name">${escapeHtml(p.name)}</span>
          <span class="remote-badge">${STATE_LABEL[s.state] || escapeHtml(s.state)}</span>
        </div>
        ${active || s.state === 'finished' ? `
          <div class="remote-job">
            <span class="remote-file" title="${escapeHtml(s.file || '')}">${escapeHtml(s.file || 'Unknown file')}</span>
            <span>${pct}%${s.remainingSec ? ` · ${fmt(s.remainingSec)} left` : ''}</span>
          </div>
          <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>` : ''}
        ${s.message ? `<p class="remote-msg">${escapeHtml(s.message)}</p>` : ''}
        ${temps ? `<div class="remote-temps">${temps}</div>` : ''}
        ${camOn.has(p.id) ? `<div class="remote-cam" data-cam-box="${escapeHtml(p.id)}">
            <img data-cam="${escapeHtml(p.id)}" alt="Camera view of ${escapeHtml(p.name)}" ${cams.get(p.id) ? `src="${cams.get(p.id)}"` : ''}></div>` : ''}
        ${mismatch && hasSlice() && modal.dataset.mode === 'send' ? `<p class="remote-hint">Sliced for another printer.</p>` : ''}
        <div class="remote-actions">
          ${p.camera ? `<button class="btn btn-default btn-sm" data-act="cam">${camOn.has(p.id) ? 'Hide camera' : 'Camera'}</button>` : ''}
          <span class="spacer"></span>
          ${mayPrint && s.state === 'printing' ? `<button class="btn btn-default btn-sm" data-act="pause" ${b ? 'disabled' : ''}>Pause</button>` : ''}
          ${mayPrint && s.state === 'paused' ? `<button class="btn btn-default btn-sm" data-act="resume" ${b ? 'disabled' : ''}>Resume</button>` : ''}
          ${mayPrint && active ? (confirming.has(p.id)
            ? `<button class="btn btn-danger btn-sm" data-act="cancel-yes" ${b ? 'disabled' : ''}>Confirm cancel</button>
               <button class="btn btn-default btn-sm" data-act="cancel-no">Keep printing</button>`
            : `<button class="btn btn-danger btn-sm" data-act="cancel" ${b ? 'disabled' : ''}>Cancel</button>`) : ''}
          <button class="btn btn-primary btn-sm" data-act="send" ${canSend ? '' : 'disabled'} title="${escapeHtml(sendTitle)}">Send here</button>
        </div>
      </section>`;
  }

  modal.addEventListener('change', e => {
    if (e.target.id === 'remote-start') { conn.start = e.target.checked; save(); }
  });
  modal.addEventListener('click', e => {
    const btn = e.target.closest('[data-act]');
    const id = btn?.closest('[data-id]')?.dataset.id;
    if (!btn || !id) return;
    const act = btn.dataset.act;
    if (act === 'cam') {
      if (camOn.has(id)) { camOn.delete(id); } else { camOn.add(id); refreshCams(); }
      render();
    } else if (act === 'pause' || act === 'resume') control(id, act);
    else if (act === 'cancel') { confirming.add(id); render(); }
    else if (act === 'cancel-no') { confirming.delete(id); render(); }
    else if (act === 'cancel-yes') control(id, 'cancel');
    else if (act === 'send') send(id);
  });

  return {
    showPrinters: () => show('printers'),
    showSend: () => show('send'),
    /** Call after slicing so open dialogs pick up the new slice. */
    refreshSlice: () => render(),
  };
}

function fmt(sec) {
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
}

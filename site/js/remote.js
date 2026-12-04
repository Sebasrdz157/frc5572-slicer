// Remote printing: talks to the 5572 print gateway on the Pi (gateway/ in this
// repo) through its public tunnel address (Tailscale Funnel). Shows every printer's status and
// camera, sends the current slice, and pauses / resumes / cancels prints.
//
// The gateway address and team token are saved in this browser only.

import { escapeHtml } from './settings-ui.js';

const KEY = 'frc5572-gateway-v1';
const POLL_MS = 4000;
const CAM_MS = 3000;
const STATE_LABEL = { idle: 'Ready', printing: 'Printing', paused: 'Paused', finished: 'Finished', error: 'Error', offline: 'Offline' };

const $ = id => document.getElementById(id);

export function initRemote({ getPrintFile, currentModel, modelName, hasSlice, toast }) {
  let conn = load();
  let printers = [];
  let open = false;
  let pollTimer = null, camTimer = null;
  const cams = new Map();          // printer id -> object URL of the latest frame
  const camOn = new Set();
  const busy = new Set();          // printer ids with a request in flight
  const confirming = new Set();    // printer ids showing "Confirm cancel"
  let sending = null;              // { id, pct }
  let lastError = '';

  function load() {
    try { return { url: '', token: '', start: true, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; }
    catch { return { url: '', token: '', start: true }; }
  }
  function save() { try { localStorage.setItem(KEY, JSON.stringify(conn)); } catch { /* storage unavailable */ } }
  const configured = () => !!(conn.url && conn.token);
  const api = p => conn.url.replace(/\/+$/, '') + '/api' + p;

  async function call(method, p) {
    let r;
    try {
      r = await fetch(api(p), { method, headers: { Authorization: `Bearer ${conn.token}` } });
    } catch {
      throw new Error("Can't reach the print gateway. Check the address, and that the Pi is on and online.");
    }
    if (!r.ok) {
      let msg = `Gateway answered HTTP ${r.status}`;
      try { msg = (await r.json()).error || msg; } catch { /* not JSON */ }
      throw new Error(msg);
    }
    return r;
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
        <button class="btn btn-default btn-sm" id="remote-conn-toggle">Connection</button>
        <button class="icon-btn" id="remote-close" aria-label="Close">✕</button>
      </span>
    </div>
    <form class="remote-conn hidden" id="remote-conn" autocomplete="off">
      <p class="settings-intro">The address of the team's print gateway (an https:// address) and the team token. Ask a mentor for these. They're saved in this browser only.</p>
      <label class="remote-field"><span class="meta-label">Gateway address</span>
        <input class="admin-input" id="remote-url" type="url" placeholder="https://printpi.example.ts.net" required></label>
      <label class="remote-field"><span class="meta-label">Team token</span>
        <input class="admin-input" id="remote-token" type="password" required></label>
      <div class="remote-conn-actions">
        <span class="remote-conn-msg" id="remote-conn-msg"></span>
        <span class="spacer"></span>
        <button type="button" class="btn btn-default" id="remote-forget">Forget</button>
        <button type="submit" class="btn btn-primary">Save &amp; connect</button>
      </div>
    </form>
    <div class="remote-send-bar" id="remote-send-bar"></div>
    <div class="remote-list" id="remote-list"></div>`;
  document.body.append(overlay, modal);

  function show(mode) {
    open = true;
    overlay.classList.remove('hidden');
    modal.classList.remove('hidden');
    $('remote-conn').classList.toggle('hidden', configured());
    $('remote-title').textContent = mode === 'send' ? 'Send to printer' : 'Printers';
    modal.dataset.mode = mode;
    render();
    if (configured()) refresh();
    pollTimer = setInterval(refresh, POLL_MS);
    camTimer = setInterval(refreshCams, CAM_MS);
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
    $('remote-url').value = conn.url;
    $('remote-token').value = conn.token;
    $('remote-conn').classList.toggle('hidden');
  });
  $('remote-conn').addEventListener('submit', async e => {
    e.preventDefault();
    conn.url = $('remote-url').value.trim().replace(/\/+$/, '');
    conn.token = $('remote-token').value.trim();
    $('remote-conn-msg').textContent = 'Connecting…';
    try {
      await call('GET', '/printers');
      save();
      $('remote-conn-msg').textContent = '';
      $('remote-conn').classList.add('hidden');
      await refresh();
    } catch (err) {
      $('remote-conn-msg').textContent = err.message;
    }
  });
  $('remote-forget').addEventListener('click', () => {
    conn = { url: '', token: '', start: conn.start };
    save();
    printers = [];
    $('remote-url').value = ''; $('remote-token').value = '';
    render();
  });

  // ---------------------------------------------------------------- data
  async function refresh() {
    if (!configured() || !open) return;
    try {
      printers = (await (await call('GET', '/printers')).json()).printers;
      lastError = '';
    } catch (err) {
      lastError = err.message;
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
      await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', api(`/printers/${id}/upload?filename=${encodeURIComponent(file.name)}&start=${start ? 1 : 0}`));
        xhr.setRequestHeader('Authorization', `Bearer ${conn.token}`);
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
    if (!configured() || modal.dataset.mode !== 'send' && !sending) { bar.innerHTML = ''; return; }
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
    if (!configured()) { list.innerHTML = ''; return; }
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
    const canSend = hasSlice() && !sending && !busy.has(p.id) && !active && s.state !== 'offline' && s.state !== 'error' && !mismatch;
    const sendTitle = !hasSlice() ? 'Slice the plate first'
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
          ${s.state === 'printing' ? `<button class="btn btn-default btn-sm" data-act="pause" ${b ? 'disabled' : ''}>Pause</button>` : ''}
          ${s.state === 'paused' ? `<button class="btn btn-default btn-sm" data-act="resume" ${b ? 'disabled' : ''}>Resume</button>` : ''}
          ${active ? (confirming.has(p.id)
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

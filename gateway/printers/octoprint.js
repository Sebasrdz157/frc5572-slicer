// OctoPrint, for the Prusa MK3S+ (it has no network of its own, so it plugs
// into the Pi by USB and OctoPrint drives it). Docs: https://docs.octoprint.org/en/master/api/
//
// config: { type: "octoprint", url: "http://127.0.0.1:5000", apiKey: "...", snapshotUrl?: "http://127.0.0.1:8080/?action=snapshot" }

import { BasePrinter, fetchWithTimeout, httpError, UPLOAD_TIMEOUT } from './base.js';

export class OctoPrintPrinter extends BasePrinter {
  async call(method, p, body, ms, extraHeaders = {}) {
    const r = await fetchWithTimeout(this.cfg.url.replace(/\/$/, '') + p, {
      method, body, headers: { 'X-Api-Key': this.cfg.apiKey || '', ...extraHeaders },
    }, ms);
    if (r.status === 409) {
      const text = await r.text();
      throw Object.assign(new Error(`OctoPrint: ${text.replace(/<[^>]+>/g, '').trim() || 'printer is not connected'}`), { status: 409, conflict: true });
    }
    if (!r.ok) throw httpError(r, 'OctoPrint');
    return r.status === 204 ? null : r.json();
  }

  async status() {
    const job = await this.call('GET', '/api/job');
    const st = String(job.state || '');
    let temps = {};
    try {
      const pr = await this.call('GET', '/api/printer?exclude=sd,system');
      temps = { nozzle: pr.temperature?.tool0?.actual ?? null, bed: pr.temperature?.bed?.actual ?? null };
    } catch (err) {
      if (!err.conflict) throw err;   // 409 = USB not connected; reported below from job.state
    }
    let state = 'idle';
    if (/^Offline|Closed|Error/i.test(st)) state = /Error/i.test(st) ? 'error' : 'offline';
    else if (/Paus/i.test(st)) state = 'paused';
    else if (/Printing|Starting|Finishing|Cancelling/i.test(st)) state = 'printing';
    return {
      state,
      progress: (job.progress?.completion ?? 0) / 100,
      file: job.job?.file?.name || null,
      remainingSec: job.progress?.printTimeLeft ?? null,
      ...temps,
      message: state === 'offline' || state === 'error' ? `OctoPrint says: ${st}` : null,
    };
  }

  async upload(data, filename, { start }) {
    const form = new FormData();
    form.append('file', new Blob([data]), filename);
    form.append('select', start ? 'true' : 'false');
    form.append('print', start ? 'true' : 'false');
    await this.call('POST', '/api/files/local', form, UPLOAD_TIMEOUT);
  }

  job(body) { return this.call('POST', '/api/job', JSON.stringify(body), undefined, { 'Content-Type': 'application/json' }); }
  async pause() { await this.job({ command: 'pause', action: 'pause' }); }
  async resume() { await this.job({ command: 'pause', action: 'resume' }); }
  async cancel() { await this.job({ command: 'cancel' }); }
}

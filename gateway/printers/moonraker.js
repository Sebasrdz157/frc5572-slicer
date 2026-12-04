// Klipper printers through Moonraker: the Creality K1C after rooting it and
// installing Moonraker (Creality's own root option + the community Helper
// Script). Docs: https://moonraker.readthedocs.io/en/latest/web_api/
//
// config: { type: "moonraker", url: "http://10.55.72.11:7125", apiKey?: "...", snapshotUrl?: "..." }

import { BasePrinter, fetchWithTimeout, httpError, UPLOAD_TIMEOUT } from './base.js';

const STATES = { standby: 'idle', printing: 'printing', paused: 'paused', complete: 'finished', cancelled: 'idle', error: 'error' };

export class MoonrakerPrinter extends BasePrinter {
  headers() { return this.cfg.apiKey ? { 'X-Api-Key': this.cfg.apiKey } : {}; }

  async call(method, p, body, ms) {
    const r = await fetchWithTimeout(this.cfg.url.replace(/\/$/, '') + p, { method, headers: this.headers(), body }, ms);
    if (!r.ok) {
      let msg = '';
      try { msg = (await r.json()).error?.message || ''; } catch { /* not JSON */ }
      throw msg ? Object.assign(new Error(`Moonraker: ${msg}`), { status: 502 }) : httpError(r, 'Moonraker');
    }
    return r.json();
  }

  async status() {
    const q = await this.call('GET', '/printer/objects/query?print_stats&virtual_sdcard&extruder&heater_bed&webhooks');
    const s = q.result.status;
    if (s.webhooks?.state && s.webhooks.state !== 'ready') {
      return { state: 'error', message: `Klipper is ${s.webhooks.state}: ${s.webhooks.state_message || ''}`.trim() };
    }
    const ps = s.print_stats || {};
    const progress = s.virtual_sdcard?.progress ?? 0;
    const dur = ps.print_duration || 0;
    return {
      state: STATES[ps.state] || 'idle',
      progress,
      file: ps.filename || null,
      remainingSec: progress > 0.01 && ps.state === 'printing' ? Math.round(dur / progress - dur) : null,
      nozzle: s.extruder?.temperature ?? null,
      bed: s.heater_bed?.temperature ?? null,
      message: ps.state === 'error' ? ps.message : null,
    };
  }

  async upload(data, filename, { start }) {
    const form = new FormData();
    form.append('file', new Blob([data]), filename);
    form.append('root', 'gcodes');
    if (start) form.append('print', 'true');
    await this.call('POST', '/server/files/upload', form, UPLOAD_TIMEOUT);
  }

  async pause() { await this.call('POST', '/printer/print/pause'); }
  async resume() { await this.call('POST', '/printer/print/resume'); }
  async cancel() { await this.call('POST', '/printer/print/cancel'); }
}

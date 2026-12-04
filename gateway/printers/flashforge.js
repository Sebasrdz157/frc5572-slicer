// Flashforge Adventurer 5M / 5M Pro on stock firmware, using the printer's own
// HTTP API on port 8898 (the same one OrcaSlicer's Flashforge connection uses).
//
// On the printer: Settings -> Network -> turn on "LAN-only mode". The screen
// then shows a check code. The serial number is under Settings -> About.
//
// config: { type: "flashforge", host: "10.55.72.12", serial: "SNxxxx", checkCode: "12345678",
//           snapshotUrl?: "http://10.55.72.12:8080/?action=snapshot" }
//
// Not yet tested against a real AD5M Pro: field names follow the community
// docs for firmware 3.x. If something reads wrong, the raw /detail response is
// logged with DEBUG=1.

import { BasePrinter, fetchWithTimeout, httpError, UPLOAD_TIMEOUT } from './base.js';

const STATES = {
  ready: 'idle', completed: 'finished', cancel: 'idle',
  printing: 'printing', heating: 'printing', busy: 'printing', calibrate_doing: 'printing',
  pausing: 'paused', pause: 'paused', paused: 'paused',
  error: 'error',
};

export class FlashforgePrinter extends BasePrinter {
  base() { return `http://${this.cfg.host}:${this.cfg.port || 8898}`; }
  auth() { return { serialNumber: this.cfg.serial, checkCode: this.cfg.checkCode }; }

  info() { return { ...super.info(), camera: this.cfg.camera !== false }; }

  async post(p, body) {
    const r = await fetchWithTimeout(this.base() + p, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!r.ok) throw httpError(r, 'Flashforge');
    const j = await r.json();
    if (j.code !== 0) throw Object.assign(new Error(`Flashforge: ${j.message || `error code ${j.code}`}`), { status: 502 });
    return j;
  }

  async detail() {
    const j = await this.post('/detail', this.auth());
    if (process.env.DEBUG) console.log(`[${this.id}] detail`, JSON.stringify(j.detail));
    return j.detail || {};
  }

  async status() {
    const d = await this.detail();
    this.lastDetail = d;
    const state = STATES[String(d.status).toLowerCase()] || 'idle';
    return {
      state,
      progress: Number(d.printProgress) || 0,
      file: d.printFileName || null,
      remainingSec: Number.isFinite(d.estimatedTime) && state === 'printing' ? Math.round(d.estimatedTime) : null,
      nozzle: d.rightTemp ?? d.nozzleTemp ?? null,
      bed: d.platTemp ?? null,
      message: state === 'error' ? (d.errorCode ? `Printer error ${d.errorCode}` : 'Printer reports an error') : null,
    };
  }

  async upload(data, filename, { start }) {
    const form = new FormData();
    form.append('gcodeFile', new Blob([data]), filename);
    const r = await fetchWithTimeout(this.base() + '/uploadGcode', {
      method: 'POST',
      headers: {
        serialNumber: this.cfg.serial,
        checkCode: this.cfg.checkCode,
        fileSize: String(data.length),
        printNow: start ? 'true' : 'false',
        levelingBeforePrint: this.cfg.levelBeforePrint ? 'true' : 'false',
      },
      body: form,
    }, UPLOAD_TIMEOUT);
    if (!r.ok) throw httpError(r, 'Flashforge upload');
    const j = await r.json().catch(() => ({ code: 0 }));
    if (j.code !== 0) throw Object.assign(new Error(`Flashforge upload: ${j.message || `error code ${j.code}`}`), { status: 502 });
  }

  job(action) {
    return this.post('/control', { ...this.auth(), payload: { cmd: 'jobCtl_cmd', args: { jobID: '', action } } });
  }
  async pause() { await this.job('pause'); }
  async resume() { await this.job('continue'); }
  async cancel() { await this.job('cancel'); }

  async snapshot() {
    if (this.cfg.camera === false) return null;
    if (!this.cfg.snapshotUrl) {
      // the printer reports its stream URL; mjpg-streamer serves single frames at ?action=snapshot
      const stream = this.lastDetail?.cameraStreamUrl || (await this.detail()).cameraStreamUrl;
      if (!stream) return null;
      return super.snapshot.call({ cfg: { snapshotUrl: stream.replace('action=stream', 'action=snapshot') } });
    }
    return super.snapshot();
  }
}

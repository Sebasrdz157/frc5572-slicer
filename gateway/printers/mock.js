// A pretend printer for trying the slicer and gateway without real hardware.
// "Prints" take printSeconds (default 120) and can be paused/resumed/cancelled.
//
// config: { type: "mock", model: "k1c", printSeconds?: 120 }

import zlib from 'node:zlib';
import { BasePrinter } from './base.js';

export class MockPrinter extends BasePrinter {
  constructor(cfg) {
    super(cfg);
    if (cfg.model === 'a1') this.defaultExt = '.gcode.3mf';
    this.job = null;          // { file, startedAt, pausedAt, pausedTotal, bytes }
    this.uploads = [];
  }

  info() { return { ...super.info(), camera: true }; }

  elapsed() {
    const j = this.job;
    return ((j.pausedAt || Date.now()) - j.startedAt - j.pausedTotal) / 1000;
  }

  async status() {
    if (!this.job) return { state: 'idle', progress: 0, file: null, remainingSec: null, nozzle: 24, bed: 23 };
    const total = this.cfg.printSeconds || 120;
    const t = this.elapsed();
    if (t >= total) return { state: 'finished', progress: 1, file: this.job.file, remainingSec: 0, nozzle: 60, bed: 55 };
    return {
      state: this.job.pausedAt ? 'paused' : 'printing',
      progress: t / total, file: this.job.file, remainingSec: Math.round(total - t),
      nozzle: this.job.pausedAt ? 180 : 220, bed: 60,
    };
  }

  async upload(data, filename, { start }) {
    this.uploads.push({ filename, bytes: data.length, start, at: new Date().toISOString() });
    if (start) this.job = { file: filename, startedAt: Date.now(), pausedAt: 0, pausedTotal: 0, bytes: data.length };
  }

  async pause() { if (this.job && !this.job.pausedAt) this.job.pausedAt = Date.now(); }
  async resume() {
    if (this.job?.pausedAt) { this.job.pausedTotal += Date.now() - this.job.pausedAt; this.job.pausedAt = 0; }
  }
  async cancel() { this.job = null; }

  /** A small PNG test card whose bar shows print progress. */
  async snapshot() {
    const st = await this.status();
    return { contentType: 'image/png', data: testCard(320, 180, st.progress, st.state) };
  }
}

function testCard(w, h, progress, state) {
  const color = { printing: [46, 160, 67], paused: [227, 179, 65], finished: [88, 166, 255], idle: [139, 143, 168] }[state] || [248, 81, 73];
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      const inBar = y > h - 24 && y < h - 10 && x > 10 && x < w - 10;
      const filled = inBar && (x - 10) / (w - 20) <= progress;
      const px = filled ? color : inBar ? [45, 49, 57] : [(x + y) % 40 < 20 ? 26 : 30, 29, 35];
      raw[o] = px[0]; raw[o + 1] = px[1]; raw[o + 2] = px[2];
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = b => { let c = ~0; for (const v of b) c = crcTable[(c ^ v) & 255] ^ (c >>> 8); return (~c) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

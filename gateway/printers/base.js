// Shared helpers for the printer adapters.

export class BasePrinter {
  constructor(cfg) {
    this.cfg = cfg;
    this.id = cfg.id;
    this.defaultExt = '.gcode';
  }

  info() {
    return { id: this.id, name: this.cfg.name || this.id, model: this.cfg.model || null, camera: !!this.cfg.snapshotUrl };
  }

  /** Grab one frame from an HTTP snapshot URL (mjpg-streamer, crowsnest, OctoPrint webcam). */
  async snapshot() {
    if (!this.cfg.snapshotUrl) return null;
    const r = await fetchWithTimeout(this.cfg.snapshotUrl, {}, 5000);
    if (!r.ok) throw httpError(r, 'camera');
    return { contentType: r.headers.get('content-type') || 'image/jpeg', data: Buffer.from(await r.arrayBuffer()) };
  }

  async pause() { throw new Error('Pause is not supported on this printer'); }
  async resume() { throw new Error('Resume is not supported on this printer'); }
  async cancel() { throw new Error('Cancel is not supported on this printer'); }
}

export async function fetchWithTimeout(url, opts = {}, ms = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`No answer from ${new URL(url).host} after ${ms / 1000} s`);
    throw new Error(`Can't reach ${new URL(url).host}: ${err.cause?.code || err.message}`);
  } finally {
    clearTimeout(t);
  }
}

export function httpError(r, what) {
  return Object.assign(new Error(`${what} answered HTTP ${r.status} ${r.statusText}`), { status: 502 });
}

export const UPLOAD_TIMEOUT = 10 * 60 * 1000;   // big files over slow Wi-Fi

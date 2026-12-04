// Bambu Lab A1 in LAN mode.
//   files:    FTPS (implicit TLS) on port 990, user "bblp", password = access code
//   control:  MQTT over TLS on port 8883, same login; topics device/<serial>/request and /report
//   camera:   TLS on port 6000 streaming JPEG frames (A1 / A1 mini / P1 series)
//
// On the printer: Settings -> Network -> turn on "LAN Only" and note the Access
// Code; the serial number is under Settings -> Device. While LAN-only is on,
// the Bambu Handy app and cloud printing don't work.
//
// config: { type: "bambu", host: "10.55.72.14", serial: "03919A...", accessCode: "12345678" }
//
// The printer uses a self-signed certificate, so TLS checks are turned off for
// these connections only. They stay on the Pi's private printer network.

import tls from 'node:tls';
import { Readable } from 'node:stream';
import mqtt from 'mqtt';
import { Client as FtpClient } from 'basic-ftp';
import { BasePrinter, UPLOAD_TIMEOUT } from './base.js';

const STATES = { IDLE: 'idle', PREPARE: 'printing', SLICING: 'printing', RUNNING: 'printing', PAUSE: 'paused', FINISH: 'finished', FAILED: 'error' };

export class BambuPrinter extends BasePrinter {
  constructor(cfg) {
    super(cfg);
    this.defaultExt = '.gcode.3mf';
    this.report = {};          // merged "print" fields; the printer only sends what changed
    this.lastReport = 0;
    this.seq = 0;
    this.connect();
  }

  info() { return { ...super.info(), camera: this.cfg.camera !== false }; }

  connect() {
    const { host, serial, accessCode } = this.cfg;
    this.client = mqtt.connect(`mqtts://${host}:8883`, {
      username: 'bblp', password: accessCode, rejectUnauthorized: false,
      reconnectPeriod: 5000, connectTimeout: 8000, protocolVersion: 4,
    });
    this.client.on('connect', () => {
      this.client.subscribe(`device/${serial}/report`);
      this.send({ pushing: { command: 'pushall' } });   // ask for a full status report
    });
    this.client.on('message', (_t, buf) => {
      try {
        const msg = JSON.parse(buf.toString());
        if (msg.print) { Object.assign(this.report, msg.print); this.lastReport = Date.now(); }
      } catch { /* ignore non-JSON */ }
    });
    this.client.on('error', err => { this.lastError = err.message; });
  }

  send(body) {
    const key = Object.keys(body)[0];
    body[key].sequence_id = String(++this.seq);
    this.client.publish(`device/${this.cfg.serial}/request`, JSON.stringify(body));
  }

  requireConnected() {
    if (!this.client.connected) throw Object.assign(new Error(`Not connected to the A1${this.lastError ? `: ${this.lastError}` : ''}. Is LAN mode on and the access code right?`), { status: 503 });
  }

  async status() {
    if (!this.client.connected) return { state: 'offline', message: this.lastError || 'Connecting…' };
    if (Date.now() - this.lastReport > 60000) this.send({ pushing: { command: 'pushall' } });
    const r = this.report;
    const state = STATES[r.gcode_state] || 'idle';
    return {
      state,
      progress: (r.mc_percent ?? 0) / 100,
      file: r.subtask_name || r.gcode_file || null,
      remainingSec: r.mc_remaining_time != null && state === 'printing' ? r.mc_remaining_time * 60 : null,
      nozzle: r.nozzle_temper ?? null,
      bed: r.bed_temper ?? null,
      message: state === 'error' && r.print_error ? `Printer error ${r.print_error}` : null,
    };
  }

  async upload(data, filename, { start }) {
    this.requireConnected();
    const ftp = new FtpClient(UPLOAD_TIMEOUT);
    try {
      await ftp.access({
        host: this.cfg.host, port: 990, user: 'bblp', password: this.cfg.accessCode,
        secure: 'implicit', secureOptions: { rejectUnauthorized: false },
      });
      await ftp.uploadFrom(Readable.from(data), filename);
    } finally {
      ftp.close();
    }
    if (!start) return;
    const plain = !/\.3mf$/i.test(filename);
    this.send({
      print: {
        command: 'project_file',
        param: plain ? filename : 'Metadata/plate_1.gcode',
        url: `${this.cfg.fileUrlPrefix || 'file:///sdcard/'}${filename}`,
        subtask_name: filename.replace(/\.gcode(\.3mf)?$/i, ''),
        project_id: '0', profile_id: '0', task_id: '0', subtask_id: '0',
        md5: '', timelapse: false, bed_type: 'auto', bed_levelling: true,
        flow_cali: false, vibration_cali: false, layer_inspect: false,
        use_ams: !!this.cfg.useAms, ams_mapping: [],
      },
    });
  }

  async pause() { this.requireConnected(); this.send({ print: { command: 'pause', param: '' } }); }
  async resume() { this.requireConnected(); this.send({ print: { command: 'resume', param: '' } }); }
  async cancel() { this.requireConnected(); this.send({ print: { command: 'stop', param: '' } }); }

  /** One JPEG from the port-6000 camera stream. */
  snapshot() {
    if (this.cfg.camera === false) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const sock = tls.connect({ host: this.cfg.host, port: 6000, rejectUnauthorized: false });
      let buf = Buffer.alloc(0);
      const done = (err, val) => { clearTimeout(timer); sock.destroy(); err ? reject(err) : resolve(val); };
      const timer = setTimeout(() => done(new Error('A1 camera did not send a frame within 8 s')), 8000);
      sock.on('secureConnect', () => {
        const auth = Buffer.alloc(80);
        auth.writeUInt32LE(0x40, 0);
        auth.writeUInt32LE(0x3000, 4);
        auth.write('bblp', 16, 'ascii');
        auth.write(String(this.cfg.accessCode), 48, 'ascii');
        sock.write(auth);
      });
      sock.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        if (buf.length < 16) return;
        const size = buf.readUInt32LE(0);
        if (size <= 0 || size > 10 * 1048576) return done(new Error('A1 camera sent an unexpected frame'));
        if (buf.length >= 16 + size) done(null, { contentType: 'image/jpeg', data: buf.subarray(16, 16 + size) });
      });
      sock.on('error', err => done(new Error(`A1 camera: ${err.message}`)));
    });
  }

  close() { this.client?.end(true); }
}

'use strict';
// Main-process side of the torrent support tab: starts the service process and talks to it.
const path = require('path');
const { utilityProcess } = require('electron');

class TorrentSupport {
  constructor({ dir, importDir, log, onState }) {
    Object.assign(this, { dir, importDir, log, onState });
    this.drive = null;
    this.state = null;
    this.waiting = new Map();
    this.nextId = 1;
    this.closing = false;
    this.proc = null;
  }

  start() {
    if (this.closing) return;
    const proc = utilityProcess.fork(path.join(__dirname, 'torrents', 'service.mjs'), [], { serviceName: 'Tele2Drive torrents', stdio: 'ignore' });
    this.proc = proc;
    this.ready = false;
    proc.on('message', (m) => this._message(m));
    proc.on('exit', () => {
      if (this.proc !== proc) return;
      this.proc = null; this.ready = false;
      for (const w of this.waiting.values()) w.reject(new Error('Поддержка раздач перезапускается, попробуйте ещё раз'));
      this.waiting.clear();
      if (this.closed) this.closed();
      if (!this.closing) { this.log('Torrents: the service stopped, restarting in 10 s'); setTimeout(() => this.start(), 10000); }
    });
    proc.postMessage({ type: 'init', dir: this.dir, importDir: this.importDir, drive: this.drive });
  }

  _message(m) {
    if (m.type === 'log') return this.log(m.text);
    if (m.type === 'state') { this.state = m.state; return this.onState(m.state); }
    if (m.type === 'ready') { this.ready = true; return this.call('setDrive', this.drive).catch(() => {}); }
    if (m.type === 'closed') { if (this.closed) this.closed(); return undefined; }
    const w = this.waiting.get(m.id);
    if (!w) return undefined;
    this.waiting.delete(m.id);
    return m.ok ? w.resolve(m.data) : w.reject(new Error(m.error));
  }

  call(cmd, arg) {
    return new Promise((resolve, reject) => {
      if (!this.proc) { reject(new Error('Поддержка раздач ещё запускается')); return; }
      const id = this.nextId++;
      this.waiting.set(id, { resolve, reject });
      this.proc.postMessage({ type: 'call', id, cmd, arg });
    });
  }

  /** Torrents only ever write to a full Tele2Drive mount with direct upload, never to a local disk. */
  setDrive(s) {
    const m = s.mounted;
    const drive = !m ? null : {
      root: `${m.letter}:\\Torrents`,
      problem: m.mode !== 'rclone' ? 'winfsp' : s.modoEnvio === 'cache' ? 'cache' : null,
    };
    if (JSON.stringify(drive) === JSON.stringify(this.drive)) return;
    this.drive = drive;
    if (this.ready) this.call('setDrive', drive).catch(() => {});
  }

  stop() {
    this.closing = true;
    if (!this.proc) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(() => { if (this.proc) this.proc.kill(); resolve(); }, 12000);
      this.closed = () => { clearTimeout(t); resolve(); };
      this.proc.postMessage({ type: 'close' });
    });
  }
}

module.exports = { TorrentSupport };

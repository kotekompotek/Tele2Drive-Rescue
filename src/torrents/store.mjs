// Chunk store for WebTorrent that keeps the data on the Tele2Drive drive only.
// Without its disk cache Tele2Drive accepts a file strictly from the first byte to the last, so
// verified pieces wait in RAM (bounded by the selection window) and are written in order.
import fsp from 'node:fs/promises'
import path from 'node:path'

const MANY_FILES = 50 // changing this breaks torrents that are already stored

// Big files are stored as a folder "<name>.blocks" with numbered parts, small ones as they are.
// A torrent with many files is stored as one run of parts, otherwise every tiny file would be a message.
// Each part is a separate upload, so an interruption costs one part and stored parts can be seeded.
export function toBlocks (files, size) {
  const out = []
  if (files.length > MANY_FILES) {
    const last = files[files.length - 1]
    files = [{ path: 'all-files', offset: 0, length: last.offset + last.length, pack: true }]
  }
  for (const f of files) {
    if (f.length <= size && !f.pack) { out.push({ path: f.path, offset: f.offset, length: f.length, whole: true }); continue }
    for (let at = 0, n = 1; at < f.length; at += size, n++) {
      out.push({ path: path.join(f.path + '.blocks', String(n).padStart(5, '0')), offset: f.offset + at, length: Math.min(size, f.length - at) })
    }
  }
  return out
}

// Pieces read back for seeding, shared by all torrents so that memory does not grow with their number.
export class PieceCache {
  constructor (maxBytes) { this.max = maxBytes; this.bytes = 0; this.map = new Map(); this.loading = new Map() }

  async get (key, load) {
    const hit = this.map.get(key)
    if (hit) { this.map.delete(key); this.map.set(key, hit); return hit }
    let p = this.loading.get(key)
    if (!p) {
      p = load().then((b) => {
        this.map.set(key, b)
        this.bytes += b.length
        for (const [k, v] of this.map) {
          if (this.bytes <= this.max || this.map.size === 1) break
          this.map.delete(k)
          this.bytes -= v.length
        }
        return b
      }).finally(() => this.loading.delete(key))
      this.loading.set(key, p)
    }
    return p
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export class DriveStore {
  constructor (chunkLength, opts) {
    this.chunkLength = chunkLength
    this.length = opts.length
    this.root = path.resolve(opts.driveRoot)
    this.files = opts.files.map((f) => ({ path: this._safe(f.path), rel: f.path, whole: f.whole, offset: f.offset, length: f.length }))
    this.cache = opts.cache || null
    this.cacheKey = opts.cacheKey || ''
    this.done = new Set(opts.doneFiles || []) // indexes of files already committed to the drive
    this.commitTimeout = opts.commitTimeout || 15 * 60 * 1000
    this.onFile = opts.onFile || (() => {})
    this.onAdvance = opts.onAdvance || (() => {})
    this.onFatal = opts.onFatal || (() => {})
    this.pending = new Map()
    this.held = new Map() // written, but their part is not confirmed on the drive yet
    this.pendingPeak = 0
    this.closed = false
    this.running = false
    this.handle = null
    this.reads = 0
    this.waiting = []
    // files are committed in order, so writing restarts at the first missing one
    this.fileIndex = 0
    this._skipDone()
    this.pos = this.fileIndex < this.files.length ? this.files[this.fileIndex].offset : this.length
    this.filePos = 0
    this.nextPiece = Math.floor(this.pos / chunkLength)
  }

  _safe (rel) {
    const p = path.resolve(this.root, rel)
    if (!p.startsWith(this.root.endsWith(path.sep) ? this.root : this.root + path.sep)) throw new Error(`Unsafe path in torrent: ${rel}`)
    return p
  }

  _skipDone () {
    while (this.fileIndex < this.files.length &&
      (this.done.has(this.fileIndex) || this.files[this.fileIndex].length === 0)) this.fileIndex++
  }

  put (index, buf, cb = () => {}) {
    if (this.closed) return queueMicrotask(() => cb(new Error('Store is closed')))
    if (index >= this.nextPiece) this.pending.set(index, buf)
    this.pendingPeak = Math.max(this.pendingPeak, this.pending.size)
    queueMicrotask(() => cb(null))
    this._run()
  }

  async _run () {
    if (this.running) return
    this.running = true
    try {
      while (!this.closed && this.pending.has(this.nextPiece)) {
        const index = this.nextPiece
        const buf = this.pending.get(index)
        this.held.set(index, buf)
        await this._write(index, buf)
        this.pending.delete(index)
        const safe = this.fileIndex < this.files.length ? this.files[this.fileIndex].offset : this.length
        for (const [i, b] of this.held) if (i * this.chunkLength + b.length <= safe) this.held.delete(i)
        this.nextPiece++
        if (!this.closed) this.onAdvance(this.nextPiece)
      }
    } catch (err) {
      if (!this.closed) { this.closed = true; this.pending.clear(); this.held.clear(); this.onFatal(err) }
    } finally {
      this.running = false
      if (this.closed) await this._drop()
    }
  }

  async _write (index, buf) {
    const start = index * this.chunkLength
    let at = this.pos - start // the first piece may begin inside a file that is already stored
    while (at < buf.length && this.fileIndex < this.files.length) {
      const file = this.files[this.fileIndex]
      if (!this.handle) {
        await fsp.mkdir(path.dirname(file.path), { recursive: true })
        this.handle = await fsp.open(file.path, 'w')
        this.filePos = 0
      }
      const n = Math.min(buf.length - at, file.length - this.filePos)
      let off = 0
      while (off < n) {
        if (this.closed) throw new Error('Store is closed')
        const { bytesWritten } = await this.handle.write(buf, at + off, n - off, null)
        off += bytesWritten
      }
      at += n
      this.pos += n
      this.filePos += n
      if (this.filePos === file.length) await this._commit(file)
    }
  }

  // Windows does not report a failed upload on close, so the size on the drive is the proof.
  async _commit (file) {
    const h = this.handle
    this.handle = null
    await h.close()
    const limit = Date.now() + this.commitTimeout
    for (;;) {
      const st = await fsp.stat(file.path).catch(() => null)
      if (st && st.size === file.length) break
      if (Date.now() > limit) throw new Error(`Not confirmed on the drive: ${file.rel}`)
      await sleep(1000)
    }
    const i = this.fileIndex
    this.done.add(i)
    this.fileIndex++
    this._skipDone()
    if (this.fileIndex < this.files.length) this.pos = this.files[this.fileIndex].offset
    await this.onFile(i, file)
  }

  async _drop () {
    const h = this.handle
    this.handle = null
    if (h) await h.close().catch(() => {})
  }

  get (index, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = null }
    const start = index * this.chunkLength
    const size = Math.min(this.chunkLength, this.length - start)
    const offset = (opts && opts.offset) || 0
    const length = (opts && opts.length) || size - offset
    const mem = this.pending.get(index) || this.held.get(index)
    if (mem) return queueMicrotask(() => cb(null, mem.subarray(offset, offset + length)))
    const read = this.cache
      ? this.cache.get(`${this.cacheKey}:${index}`, () => this._read(start, size)).then((b) => b.subarray(offset, offset + length))
      : this._read(start + offset, length)
    read.then((b) => cb(null, b), (e) => cb(e))
  }

  async _read (from, length) {
    if (this.closed) throw new Error('Store is closed')
    const spans = []
    for (let i = 0; i < this.files.length; i++) {
      const f = this.files[i]
      const a = Math.max(from, f.offset)
      const b = Math.min(from + length, f.offset + f.length)
      if (a >= b) continue
      if (!this.done.has(i)) throw new Error('Piece is not on the drive yet')
      spans.push([f, a - f.offset, b - a])
    }
    while (this.reads >= 4) await new Promise((resolve) => this.waiting.push(resolve))
    this.reads++
    try {
      const out = Buffer.allocUnsafe(length)
      let o = 0
      for (const [f, pos, n] of spans) {
        const h = await fsp.open(f.path, 'r')
        try {
          let got = 0
          while (got < n) {
            const { bytesRead } = await h.read(out, o + got, n - got, pos + got)
            if (!bytesRead) throw new Error(`Short read: ${f.rel}`)
            got += bytesRead
          }
        } finally { await h.close() }
        o += n
      }
      return out
    } finally {
      this.reads--
      const next = this.waiting.shift()
      if (next) next()
    }
  }

  close (cb = () => {}) {
    this.closed = true
    this.pending.clear()
    this.held.clear()
    if (this.running) return queueMicrotask(() => cb(null)) // _run closes the handle itself
    this._drop().then(() => cb(null))
  }

  // Never deletes anything from the drive.
  destroy (cb) { this.close(cb) }
}

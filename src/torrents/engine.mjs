// Part of the torrent support tab (this fork). One torrent: download straight to the drive, check samples read back from it, then seed from it.
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import parseTorrent from 'parse-torrent'
import { DriveStore, PieceCache, toBlocks } from './store.mjs'

export const MB = 1024 * 1024
const cache = new PieceCache(64 * MB)
const sha1 = (b) => crypto.createHash('sha1').update(b).digest('hex')

async function writeJson (file, data) {
  await fsp.writeFile(file + '.tmp', JSON.stringify(data, null, 2))
  await fsp.rename(file + '.tmp', file)
}

// Rebuilds the ordinary files of a stored torrent in a local folder, checking every piece.
export async function restore ({ meta, blockMB, driveRoot, out }) {
  const p = await parseTorrent(meta)
  const files = toBlocks(p.files, blockMB * MB)
  const store = new DriveStore(p.pieceLength, { length: p.length, files, driveRoot, doneFiles: files.map((_, i) => i) })
  const base = path.resolve(out)
  let handle = null
  let k = -1
  const next = async () => {
    if (handle) await handle.close()
    handle = null
    if (++k >= p.files.length) return
    const file = path.resolve(base, p.files[k].path)
    if (!file.startsWith(base + path.sep)) throw new Error(`Unsafe path in torrent: ${p.files[k].path}`)
    await fsp.mkdir(path.dirname(file), { recursive: true })
    handle = await fsp.open(file, 'wx') // never overwrites
  }
  await next()
  try {
    for (let i = 0; i < p.pieces.length; i++) {
      const buf = await new Promise((resolve, reject) => store.get(i, (e, b) => e ? reject(e) : resolve(b)))
      if (sha1(buf) !== p.pieces[i]) throw new Error(`Piece ${i} is damaged`)
      const start = i * p.pieceLength
      let at = 0
      while (k < p.files.length) {
        const end = p.files[k].offset + p.files[k].length - start
        const n = Math.min(buf.length, end) - at
        if (n > 0) { await handle.writeFile(buf.subarray(at, at + n)); at += n }
        if (end > buf.length) break
        await next()
      }
    }
  } finally { if (handle) await handle.close() }
  return p.files.length
}

const idle = (text) => Object.assign(new Error(text), { code: 'IDLE' })

export class Job {
  constructor ({ client, item, driveRoot, stateDir, windowMB = 32, blockMB = 32, stallMs = 30 * 60 * 1000, metaMs = 90 * 1000, idleMs = 2 * 60 * 1000, log = console.log, addOpts = {}, onUpload = () => {}, onDownload = () => {}, onPart = () => false, trackers = [] }) {
    Object.assign(this, { client, item, driveRoot, windowMB, blockMB, stallMs, metaMs, idleMs, log, addOpts, onUpload, onDownload, onPart, trackers })
    this.stateFile = path.join(stateDir, item.hash + '.json')
    this.torrentFile = path.join(stateDir, item.hash + '.torrent')
    this.state = this._fresh()
    this.torrent = null
    this.store = null
    this.bytes = 0
    this.stored = 0 // bytes confirmed on the drive
    this.stopped = false
    this.abort = null
    this.phase = ''
    this.webSeeds = /[?&]ws=/.test(item.magnet || '')
  }

  async _measure () {
    if (!this.meta) return
    const p = await parseTorrent(this.meta)
    this.bytes = p.length
    this.private = !!p.private
    this.webSeeds = this.webSeeds || !!(p.urlList && p.urlList.length)
    const done = new Set(this.state.files)
    this.stored = this.state.complete ? p.length : toBlocks(p.files, this.blockMB * MB).reduce((a, f, i) => a + (done.has(i) ? f.length : 0), 0)
  }

  // "files" holds the indexes of the stored parts, see toBlocks()
  _fresh () { return { blockMB: this.blockMB, files: [], complete: false } }

  async load () {
    try {
      const s = JSON.parse(await fsp.readFile(this.stateFile, 'utf8'))
      if (s.blockMB) { this.state = s; this.blockMB = s.blockMB } // the size must not change once parts are stored
    } catch (e) { if (e.code !== 'ENOENT') throw e }
    this.meta = await fsp.readFile(this.torrentFile).catch(() => null)
    await this._measure()
    return this
  }

  // Many torrents name a single tracker, while people look for them on the common ones: be found there too.
  // Private torrents stay with their own tracker.
  _announce () { return this.private ? {} : { announce: [...(this.addOpts.announce || []), ...this.trackers] } }

  _id () { return this.meta || this.item.magnet }

  _remove () {
    const t = this.torrent
    this.torrent = null
    if (!t || t.destroyed) return Promise.resolve()
    return new Promise((resolve) => t.destroy({ destroyStore: false }, () => resolve()))
  }

  // Pieces that lie completely inside files already stored on the drive.
  async _bitfield () {
    if (!this.meta || !this.state.files.length) return undefined
    const p = await parseTorrent(this.meta)
    const done = new Set(this.state.files)
    const bits = new Uint8Array(Math.ceil(p.pieces.length / 8))
    const blocks = toBlocks(p.files, this.blockMB * MB)
    let any = false
    for (let i = 0; i < p.pieces.length; i++) {
      const a = i * p.pieceLength
      const b = Math.min(a + p.pieceLength, p.length)
      const ok = blocks.every((f, k) => f.length === 0 || f.offset >= b || f.offset + f.length <= a || done.has(k))
      if (ok) { bits[i >> 3] |= 128 >> (i & 7); any = true }
    }
    return any ? bits : undefined
  }

  async download () {
    const bitfield = await this._bitfield()
    this.phase = 'downloading'
    try {
      if (this.stopped) throw new Error('Stopped')
      await new Promise((resolve, reject) => {
        let store = null
        let selected = 0
        let last = Date.now()
        const job = this
        const timer = setInterval(() => {
          const t = this.torrent
          if (t && !t.metadata && Date.now() - last > this.metaMs) return finish(idle('Ждём источники: пока никто не отдаёт описание раздачи'))
          // the writer has nothing to write and nothing arrives: free the slot for another torrent
          if (t && t.metadata && store && !store.running && Date.now() - last > this.idleMs) return finish(idle('Ждём источники: нужных частей сейчас ни у кого нет'))
          if (Date.now() - last > this.stallMs) finish(new Error('Нет прогресса: источники недоступны или диск не отвечает'))
        }, 1000)
        const finish = (err) => { clearInterval(timer); this.abort = null; err ? reject(err) : resolve() }
        this.abort = () => finish(new Error('Stopped'))
        // Only a few pieces ahead of the writer are requested: this is what bounds memory use.
        const advance = (next) => {
          last = Date.now()
          const t = this.torrent
          if (!t || t.destroyed || !t.pieces.length) return
          const span = Math.max(4, Math.floor(this.windowMB * MB / t.pieceLength))
          const end = Math.min(t.pieces.length, next + span)
          for (let i = Math.max(selected, next); i < end; i++) if (!t.bitfield.get(i)) t.select(i, i, t.pieces.length - i)
          selected = Math.max(selected, end)
        }
        class Store extends DriveStore {
          constructor (len, o) {
            super(len, {
              ...o,
              files: toBlocks(o.files, job.blockMB * MB),
              driveRoot: job.driveRoot,
              doneFiles: job.state.files,
              onAdvance: advance,
              onFatal: finish,
              onFile: async (i, f) => {
                last = Date.now()
                job.stored += f.length
                job.state.files = [...store.done]
                await writeJson(job.stateFile, job.state)
                if (store.fileIndex >= store.files.length) finish()
                else if (job.onPart(f.length)) finish(idle('Источники очень медленные, уступаем очередь'))
              }
            })
            store = this
            job.store = this
          }
        }
        this.torrent = this.client.add(this._id(), {
          ...this.addOpts, ...this._announce(), store: Store, storeCacheSlots: 0, deselect: true, strategy: 'sequential', uploads: 4, bitfield
        })
        this.torrent.on('error', finish)
        this._count()
        this.torrent.on('warning', (e) => { if (/failed verification/.test(e.message)) this.log(e.message) })
        this.torrent.on('ready', async () => {
          try {
            this.meta = Buffer.from(this.torrent.torrentFile)
            await fsp.writeFile(this.torrentFile, this.meta)
            await this._measure()
            last = Date.now()
            if (store.fileIndex >= store.files.length) return finish()
            selected = store.nextPiece
            advance(store.nextPiece)
          } catch (e) { finish(e) }
        })
      })
      this.phase = 'checking'
      await this._check()
    } finally { this.phase = ''; await this._remove() }
    // together with the parts this file is enough to rebuild the content on any PC
    await fsp.writeFile(path.join(this.driveRoot, `${this.item.hash}.torrent`), this.meta)
    this.state.complete = true
    await writeJson(this.stateFile, this.state)
  }

  // Read the first, the last and a few random pieces back from the drive and compare the hashes.
  async _check () {
    const p = await parseTorrent(this.meta)
    const n = p.pieces.length
    const picks = new Set([0, n - 1])
    while (picks.size < Math.min(n, 6)) picks.add(crypto.randomInt(n))
    for (const i of picks) {
      const buf = await new Promise((resolve, reject) => this.store.get(i, (e, b) => e ? reject(e) : resolve(b)))
      if (sha1(buf) !== p.pieces[i]) {
        await this._reset()
        throw new Error('Копия на диске отличается от оригинала, раздача будет загружена заново')
      }
    }
  }

  async _reset () {
    this.state = this._fresh()
    this.stored = 0
    await writeJson(this.stateFile, this.state)
  }

  _count () {
    this.torrent.on('upload', (n) => this.onUpload(n))
    this.torrent.on('download', (n) => this.onDownload(n))
  }

  // While waiting for a download slot: give away the parts that are already on the drive, ask for nothing.
  async share () {
    const job = this
    const bitfield = await this._bitfield()
    if (!bitfield || this.stopped) return
    class Store extends DriveStore {
      constructor (len, o) {
        super(len, { ...o, files: toBlocks(o.files, job.blockMB * MB), cache, cacheKey: job.item.hash, driveRoot: job.driveRoot, doneFiles: job.state.files })
      }
    }
    await this._open(this.meta, { store: Store, deselect: true, bitfield, uploads: 4 })
    this.phase = 'sharing'
  }

  _open (id, opts) {
    return new Promise((resolve, reject) => {
      this.torrent = this.client.add(id, { ...this.addOpts, ...this._announce(), ...opts, storeCacheSlots: 0 })
      this.abort = () => reject(new Error('Stopped'))
      this.torrent.on('error', (e) => { this.phase = ''; reject(e) })
      this.torrent.once('ready', resolve)
      this._count()
    }).finally(() => { this.abort = null })
  }

  async seed () {
    const job = this
    // the copy may have been deleted from the drive by hand
    const parts = toBlocks((await parseTorrent(this.meta)).files, this.blockMB * MB).filter((f) => f.length)
    for (const f of [parts[0], parts[parts.length - 1]]) {
      const st = await fsp.stat(path.join(this.driveRoot, f.path)).catch((e) => { if (e.code === 'ENOENT') return null; throw e })
      if (st && st.size === f.length) continue
      await fsp.readdir(path.dirname(this.driveRoot)) // throws when the whole drive is gone: that says nothing about the copy
      throw Object.assign(new Error('Копия удалена с диска. Нажмите ▶, чтобы загрузить её заново'), { code: 'MISSING' })
    }
    if (this.stopped) throw new Error('Stopped')
    class Store extends DriveStore {
      constructor (len, o) {
        const files = toBlocks(o.files, job.blockMB * MB)
        super(len, { ...o, files, cache, cacheKey: job.item.hash, driveRoot: job.driveRoot, doneFiles: files.map((_, i) => i) })
      }
    }
    await this._open(this.meta, { store: Store, skipVerify: true, uploads: 6 })
    this.phase = 'seeding'
  }

  async stop () {
    this.stopped = true
    if (this.abort) this.abort()
    this.phase = ''
    await this._remove()
  }
}

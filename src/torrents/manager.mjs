// Queue, statistics and pause rules for the torrent support tab.
import fsp from 'node:fs/promises'
import path from 'node:path'
import WebTorrent from 'webtorrent'
import Tracker from 'bittorrent-tracker'
import parseTorrent from 'parse-torrent'
import { Job, restore } from './engine.mjs'
import { describe, findMagnets } from './links.mjs'

const TRACKERS = ['udp://tracker.opentrackr.org:1337/announce', 'udp://open.stealth.si:80/announce', 'udp://tracker.torrent.eu.org:451/announce']
// trusted: names of networks where work goes on although Windows calls them metered
const DEFAULTS = { paused: false, meteredStop: true, trusted: [], parallel: 3, uploadKB: 0, downloadKB: 0 }
const LIMITS = { parallel: [1, 5], uploadKB: [0, 1e6], downloadKB: [0, 1e6] }
const RETRY = 10 * 60 * 1000
const RETRY_MAX = 3 * 60 * 60 * 1000
const OPENING = 4 // stored torrents opened at the same time
const CONNS = 400 // connections for the whole list, shared between the open torrents
const SLICE = 15 * 60 * 1000 // how often the speed of a download is judged
const SLOW = 40 * 1024 // bytes per second
const HEALTH_EVERY = 30 * 60 * 1000

const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

async function readJson (file, fallback) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')) } catch (e) { if (e.code === 'ENOENT') return fallback; throw e }
}

// Seeder counts from one tracker: { found: { hash: { seeds, leech } }, error }
// A tracker answers with zeros for torrents it has never seen; those are left out, unknown is not "no seeders".
export function scrape (announce, hashes) {
  return new Promise((resolve) => {
    const finish = (error, found = {}) => { clearTimeout(timer); resolve({ found, error }) }
    const timer = setTimeout(() => finish('no answer'), 20000)
    try {
      // the library sends UDP hashes as they are, so they must be binary there; for HTTP it converts them itself
      const infoHash = announce.startsWith('udp') ? hashes.map((h) => Buffer.from(h, 'hex')) : hashes
      Tracker.scrape({ announce, infoHash }, (err, data) => {
        if (err) return finish(err.message)
        const found = {}
        for (const [h, r] of hashes.length === 1 ? [[hashes[0], data]] : Object.entries(data || {})) {
          if (!hashes.includes(h) || !r || !Number.isFinite(r.complete)) continue
          if (!(r.complete || r.incomplete || r.downloaded)) continue
          found[h] = { seeds: r.complete, leech: r.incomplete || 0 }
        }
        finish(null, found)
      })
    } catch (e) { finish(e.message) }
  })
}

export class Manager {
  constructor ({ dir, log = () => {}, clientOpts = {}, jobOpts = {}, trackers = TRACKERS }) {
    Object.assign(this, { dir, log, clientOpts, jobOpts, trackers })
    this.stateDir = path.join(dir, 'state')
    this.entries = []
    this.settings = { ...DEFAULTS }
    this.stats = { uploaded: 0, downloaded: 0, since: today(), days: {}, by: {} }
    this.health = { v: 2, at: 0, by: {} }
    this.drive = null
    this.net = { state: 'unknown', name: '' }
    this.allowed = null // network the user allowed for this session although it is metered
    this.client = null
    this.saving = Promise.resolve()
  }

  _file (n) { return path.join(this.dir, n + '.json') }

  _save (name, data) {
    const text = JSON.stringify(data, null, 1)
    this.saving = this.saving.then(async () => {
      await fsp.writeFile(this._file(name) + '.tmp', text)
      await fsp.rename(this._file(name) + '.tmp', this._file(name))
    }).catch((e) => this.log('Torrents: could not save', name, e.message))
    return this.saving
  }

  _saveList () { return this._save('list', this.entries.map((e) => e.item)) }

  async init (importDir) {
    await fsp.mkdir(this.stateDir, { recursive: true })
    if (importDir && !(await readJson(this._file('list'), null))) await this._import(importDir)
    this.settings = { ...DEFAULTS, ...(await readJson(this._file('settings'), {})) }
    this.stats = { ...this.stats, ...(await readJson(this._file('stats'), {})) }
    const health = await readJson(this._file('health'), {})
    if (health.v === this.health.v) this.health = health // counts from older versions were wrong
    if (!Object.keys(this.health.by).length) this.health.at = 0 // nothing known yet: ask right away
    for (const item of await readJson(this._file('list'), [])) this.entries.push(await this._entry(item))
    this.timer = setInterval(() => this._tick(), 1000)
  }

  // Takes over the list and the progress of the stand-alone client this tab grew out of.
  async _import (from) {
    const list = await readJson(path.join(from, 'torrents.json'), null)
    if (!list) return
    for (const n of await fsp.readdir(path.join(from, 'state'))) {
      if (/^[0-9a-f]{40}\.(json|torrent)$/.test(n)) await fsp.copyFile(path.join(from, 'state', n), path.join(this.stateDir, n))
    }
    await this._save('list', list)
    this.log(`Torrents: imported ${list.length} from ${from}`)
  }

  async _entry (item) {
    const e = { item, job: null, task: null, error: '', retryAt: 0, tries: 0, loading: false }
    e.job = await new Job({
      ...this.jobOpts, client: null, item, trackers: this.trackers, driveRoot: '', stateDir: this.stateDir, log: this.log,
      onUpload: (n) => this._count('up', n, item.hash), onDownload: (n) => this._count('down', n),
      onPart: (n) => this._part(e, n)
    }).load()
    return e
  }

  _count (kind, n, hash) {
    const d = (this.stats.days[today()] ||= { up: 0, down: 0 })
    d[kind] += n
    if (kind === 'up') { this.stats.uploaded += n; this.stats.by[hash] = (this.stats.by[hash] || 0) + n } else this.stats.downloaded += n
    this.dirty = true
  }

  // ---------- when to work ----------
  reason () {
    if (this.closing) return 'closing'
    if (this.settings.paused) return 'user'
    if (!this.drive) return 'drive'
    if (this.drive.problem) return this.drive.problem
    if (this.net.state === 'offline') return 'offline'
    if (this.settings.meteredStop) {
      if (this.net.state === 'unknown') return 'checking'
      if (this.net.state === 'metered' && this.allowed !== this.net.name && !this.settings.trusted.includes(this.net.name)) return 'metered'
    }
    return null
  }

  setDrive (drive) { this.drive = drive; return this.sync() }
  setNetwork (net) {
    // the permission is for one connection only and ends when it changes
    if (this.allowed !== null && (net.state === 'free' || (net.state === 'metered' && net.name !== this.allowed))) this.allowed = null
    this.net = net
    return this.sync()
  }

  // One transition at a time; the last wish wins.
  sync () {
    this.syncing = (this.syncing || Promise.resolve()).then(async () => {
      const why = this.reason()
      const root = this.drive && this.drive.root
      if (this.client && (why || root !== this.root)) await this._stop()
      if (!why && !this.client) { this.root = root; this._start() }
    }).catch((e) => this.log('Torrents:', e.message))
    return this.syncing
  }

  _start () {
    const kb = (n) => n > 0 ? n * 1024 : -1
    this.client = new WebTorrent({ maxConns: 30, uploadLimit: kb(this.settings.uploadKB), downloadLimit: kb(this.settings.downloadKB), ...this.clientOpts })
    this.client.on('error', (e) => {
      this.log('Torrents: client error:', e.message)
      if (this.client) this._stop().then(() => setTimeout(() => this.sync(), 5000))
    })
    for (const e of this.entries) { e.retryAt = 0; e.tries = 0; e.shareAt = 0; e.error = ''; e.waiting = false }
    this.log('Torrents: started')
    this._pump()
  }

  async _stop () {
    const c = this.client
    this.client = null
    await Promise.all(this.entries.map((e) => this._halt(e)))
    await new Promise((resolve) => c.destroyed ? resolve() : c.destroy(() => resolve()))
    await this._flush()
    this.log(`Torrents: stopped (${this.reason() || 'restart'})`)
  }

  async _halt (e) {
    await e.job.stop()
    if (e.task) await e.task
  }

  // Smaller comes first: chosen by hand, already begun, then the rarest that somebody can still give us.
  _rank (e) {
    const h = this.health.by[e.item.hash]
    const alive = e.job.webSeeds || (h && h.seeds > 0)
    return [-(e.item.first || 0), e.job.state.files.length ? 0 : 1, alive ? 0 : h ? 2 : 1, h ? h.seeds : 0, e.job.bytes || Infinity]
  }

  _queue () {
    const now = Date.now()
    return this.entries
      .filter((e) => !e.job.state.complete && !e.loading && !e.busy && !e.item.paused && e.retryAt <= now && !(e.task && !e.sharing))
      .map((e) => [this._rank(e), e])
      .sort(([a], [b]) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1; return 0 })
      .map(([, e]) => e)
  }

  _pump () {
    if (!this.client) return
    const now = Date.now()
    let free = this.settings.parallel - this.entries.filter((e) => e.loading).length
    if (free > 0) {
      for (const e of this._queue()) {
        if (free <= 0) break
        if (e.task) continue // is just being opened for sharing
        free--
        this._work(e, 'load')
      }
    }
    let opening = this.entries.filter((e) => e.task && !e.loading).length
    for (const e of this.entries) {
      if (opening >= OPENING) break
      if (e.task || e.busy || e.item.paused || e.job.phase) continue
      if (e.job.state.complete ? e.retryAt <= now : e.job.state.files.length && !((e.shareAt || 0) > now)) { opening++; this._work(e, e.job.state.complete ? 'seed' : 'share') }
    }
    const open = this.entries.filter((e) => e.job.torrent).length
    if (!this.clientOpts.maxConns) this.client.maxConns = Math.max(6, Math.min(30, Math.floor(CONNS / Math.max(1, open))))
  }

  // Called after every stored part. True: this download crawls while others wait, so let them go first.
  _part (e, bytes) {
    e.tries = 0
    const s = e.slice
    s.bytes += bytes
    const ms = Date.now() - s.at
    if (ms < SLICE) return false
    const slow = s.bytes / (ms / 1000) < SLOW
    e.slice = { at: Date.now(), bytes: 0 }
    return slow && this._queue().some((x) => this._rank(x)[2] === 0)
  }

  _work (e, mode) {
    const client = this.client
    e.loading = mode === 'load'
    e.sharing = mode === 'share'
    if (mode !== 'share') { e.error = ''; e.waiting = false }
    e.slice = { at: Date.now(), bytes: 0 }
    e.job.stopped = false
    e.job.client = client
    e.job.driveRoot = path.join(this.root, e.item.hash.slice(0, 8))
    e.task = (async () => {
      try {
        if (mode === 'share') return await e.job.share()
        if (e.job.phase === 'sharing') { e.job.phase = ''; await e.job._remove() }
        if (!e.job.state.complete) await e.job.download()
        e.loading = false // the slot is free as soon as everything is stored
        if (mode === 'load' && this.client === client) this._pump()
        if (!e.job.stopped) await e.job.seed()
      } catch (err) {
        await e.job._remove()
        if (e.job.stopped) return
        if (mode === 'share') { e.shareAt = Date.now() + RETRY; this.log(`Torrents: ${e.item.name}: ${err.message}`); return }
        e.error = err.message
        if (err.code === 'MISSING') { e.missing = true; e.item.paused = true; this._saveList() }
        e.waiting = err.code === 'IDLE'
        // nobody to download from: ask less and less often, up to every three hours
        e.retryAt = Date.now() + (e.waiting ? Math.min(RETRY_MAX, RETRY * 2 ** Math.min(5, e.tries++)) : RETRY)
        if (!e.waiting) this.log(`Torrents: ${e.item.name}: ${err.message}`)
      }
    })().finally(() => { e.task = null; e.loading = false; e.sharing = false; if (this.client === client) this._pump() })
  }

  _tick () {
    this._pump()
    if (this.dirty && Date.now() - (this.flushedAt || 0) > 30000) this._flush()
    if (this.client && Date.now() - this.health.at > HEALTH_EVERY) this.checkHealth()
  }

  _flush () {
    this.flushedAt = Date.now()
    this.dirty = false
    const keep = Object.keys(this.stats.days).sort().slice(-400)
    this.stats.days = Object.fromEntries(keep.map((k) => [k, this.stats.days[k]]))
    return this._save('stats', this.stats)
  }

  // ---------- how many seeders the trackers know ----------
  async checkHealth () {
    if (this.checking || !this.client || !this.entries.length) return
    this.checking = true
    this.health.at = Date.now()
    const best = {}
    const problems = new Set()
    // the common trackers plus the ones each torrent names itself
    const plan = new Map(this.trackers.map((t) => [t, new Set(this.entries.map((e) => e.item.hash))]))
    for (const e of this.entries) {
      const p = await parseTorrent(e.job.meta || e.item.magnet).catch(() => null)
      for (const t of (p && p.announce) || []) {
        if (!/^(udp|https?):/.test(t)) continue
        if (!plan.has(t)) plan.set(t, new Set())
        plan.get(t).add(e.item.hash)
      }
    }
    const jobs = []
    for (const [t, set] of [...plan].slice(0, 40)) {
      const all = [...set]
      for (let i = 0; i < all.length; i += 50) jobs.push(scrape(t, all.slice(i, i + 50)))
    }
    for (const r of await Promise.all(jobs)) {
      if (r.error) problems.add(r.error)
      for (const [h, v] of Object.entries(r.found)) {
        const b = (best[h] ||= { seeds: 0, leech: 0 })
        b.seeds = Math.max(b.seeds, v.seeds)
        b.leech = Math.max(b.leech, v.leech)
      }
    }
    for (const e of this.entries) { // a source came back: do not wait for the long retry
      const was = this.health.by[e.item.hash]
      if (e.waiting && best[e.item.hash] && best[e.item.hash].seeds > (was ? was.seeds : 0)) e.retryAt = 0
    }
    Object.assign(this.health.by, best)
    if (!Object.keys(best).length) { // nobody answered: ask again in a minute, not in half an hour
      this.health.at = Date.now() - HEALTH_EVERY + 60000
      this.log(`Torrents: no seeder counts from the trackers (${[...problems].join('; ') || 'empty answers'})`)
    }
    this.checking = false
    await this._save('health', this.health)
  }

  // ---------- commands from the interface ----------
  async _read ({ text = '', files = [] }) {
    const found = []
    const bad = []
    for (const m of findMagnets(text)) {
      try { found.push({ item: await describe(m) }) } catch { bad.push(m.slice(0, 60)) }
    }
    for (const f of files) {
      const data = Buffer.from(f.data)
      if (/\.txt$/i.test(f.name)) {
        const inner = await this._read({ text: data.toString('utf8') })
        found.push(...inner.found)
        bad.push(...inner.bad)
        continue
      }
      try { found.push({ item: await describe(data), data }) } catch { bad.push(f.name) }
    }
    const seen = new Set(this.entries.map((e) => e.item.hash))
    let repeated = 0
    const fresh = found.filter((x) => { if (seen.has(x.item.hash)) { repeated++; return false } seen.add(x.item.hash); return true })
    return { found: fresh, bad, repeated }
  }

  async preview (input) {
    const r = await this._read(input)
    return { items: r.found.map((x) => x.item), bad: r.bad, repeated: r.repeated }
  }

  async add (input) {
    const r = await this._read(input)
    const fresh = []
    for (const { item, data } of r.found) {
      if (data) await fsp.writeFile(path.join(this.stateDir, item.hash + '.torrent'), data)
      fresh.push(await this._entry(item))
    }
    const own = this.entries.findLastIndex((e) => e.item.own) + 1 // added by hand: ahead of the rest of the queue
    this.entries.splice(own, 0, ...fresh)
    await this._saveList()
    this._pump()
    if (fresh.length) this.checkHealth()
    return { added: fresh.length, repeated: r.repeated, bad: r.bad }
  }

  _find (hash) {
    const e = this.entries.find((x) => x.item.hash === hash)
    if (!e) throw new Error('Раздача не найдена')
    return e
  }

  async pauseItem ({ hash, paused }) {
    const e = this._find(hash)
    e.item.paused = !!paused
    e.error = ''
    if (!paused && e.missing) { e.missing = false; await e.job._reset() }
    e.retryAt = 0
    e.tries = 0
    await this._saveList()
    if (paused) await this._halt(e)
    this._pump()
  }

  async top ({ hash }) {
    const e = this._find(hash)
    this.entries = [e, ...this.entries.filter((x) => x !== e)]
    e.item.own = true
    e.item.first = Date.now()
    e.retryAt = 0
    await this._saveList()
    const active = this.entries.filter((x) => x.loading)
    if (this.client && !e.loading && !e.item.paused && !e.job.state.complete && active.length >= this.settings.parallel) {
      // make room now: the least urgent download goes back to the queue and keeps its stored parts
      const least = active.sort((a, b) => (a.item.first || 0) - (b.item.first || 0))[0]
      least.busy = true
      await this._halt(least)
      this._pump()
      least.busy = false
    }
    this._pump()
  }

  // Only leaves the list: the copy on the drive and its progress stay, so it can be added back.
  async remove ({ hash }) {
    const e = this._find(hash)
    e.busy = true
    await this._halt(e)
    this.entries = this.entries.filter((x) => x !== e)
    await this._saveList()
    this._pump()
  }

  async restore ({ hash, out }) {
    const e = this._find(hash)
    if (!e.job.state.complete) throw new Error('Раздача ещё не загружена целиком')
    if (!this.drive || this.drive.problem) throw new Error('Диск Tele2Drive не подключён')
    if (path.parse(path.resolve(out)).root.toUpperCase() === path.parse(this.drive.root).root.toUpperCase()) throw new Error('Выберите папку на обычном диске')
    const files = await restore({ meta: e.job.meta, blockMB: e.job.blockMB, driveRoot: path.join(this.drive.root, hash.slice(0, 8)), out })
    return { files, name: e.item.name }
  }

  async set (values) {
    for (const [k, v] of Object.entries(values)) {
      if (!(k in DEFAULTS) || k === 'trusted') continue
      this.settings[k] = LIMITS[k] ? Math.min(LIMITS[k][1], Math.max(LIMITS[k][0], Number(v) || 0)) : !!v
    }
    if (this.client) {
      this.client.throttleUpload(this.settings.uploadKB ? this.settings.uploadKB * 1024 : -1)
      this.client.throttleDownload(this.settings.downloadKB ? this.settings.downloadKB * 1024 : -1)
    }
    await this._save('settings', this.settings)
    await this.sync()
    this._pump()
  }

  allowMetered () { this.allowed = this.net.name; return this.sync() }

  // A lasting exception for one network, by name.
  async trustNetwork ({ name, trusted }) {
    if (typeof name !== 'string' || !name) throw new Error('Имя сети неизвестно, для неё нельзя сделать исключение')
    const rest = this.settings.trusted.filter((n) => n !== name)
    this.settings.trusted = trusted ? [...rest, name] : rest
    if (!trusted && this.allowed === name) this.allowed = null
    await this._save('settings', this.settings)
    await this.sync()
  }

  // ---------- what the interface shows ----------
  _status (e) {
    if (e.item.paused) return 'paused'
    if (!this.client) return e.job.state.complete ? 'ready' : 'queued'
    if (e.job.phase) return e.job.phase
    if (e.error) return e.waiting ? 'waiting' : 'error'
    return e.job.state.complete ? 'ready' : 'queued'
  }

  snapshot () {
    const items = this.entries.map((e) => {
      const t = e.job.torrent && !e.job.torrent.destroyed ? e.job.torrent : null
      const h = this.health.by[e.item.hash]
      const bytes = e.job.bytes || (e.item.sizeGB || 0) * 1e9
      return {
        hash: e.item.hash, name: e.item.name, bytes, stored: Math.min(e.job.stored, bytes || Infinity), complete: e.job.state.complete,
        status: this._status(e), error: e.error, seeds: h ? h.seeds : null, leech: h ? h.leech : null, peers: t ? t.numPeers : 0,
        up: t ? t.uploadSpeed : 0, down: t ? t.downloadSpeed : 0, uploaded: this.stats.by[e.item.hash] || 0
      }
    })
    const days = []
    for (let i = 13; i >= 0; i--) {
      const d = new Date()
      d.setDate(d.getDate() - i)
      const k = today(d)
      days.push({ day: k, up: (this.stats.days[k] || {}).up || 0 })
    }
    const sum = (f) => items.reduce((a, x) => a + f(x), 0)
    return {
      running: !!this.client, reason: this.reason(), net: this.net, allowed: this.allowed !== null, settings: this.settings, items, days,
      totals: {
        uploaded: this.stats.uploaded, downloaded: this.stats.downloaded, since: this.stats.since, stored: sum((x) => x.stored), bytes: sum((x) => x.bytes),
        complete: items.filter((x) => x.complete).length, count: items.length, up: sum((x) => x.up), down: sum((x) => x.down), peers: sum((x) => x.peers),
        rare: items.filter((x) => x.complete && x.seeds !== null && x.seeds <= 2).length
      }
    }
  }

  async close () {
    this.closing = true
    clearInterval(this.timer)
    await this.sync()
    await this._flush()
  }
}

// Queue with many torrents, on 127.0.0.1 only: node test/test-queue.mjs [how many, default 60]
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import WebTorrent from 'webtorrent'
import { Server } from 'bittorrent-tracker'
import { Manager } from '../src/torrents/manager.mjs'

process.on('uncaughtException', (e) => { if (e.name !== 'AbortError') { console.error('FAIL', e); process.exit(1) } })
const N = Number(process.argv[2]) || 60
const DEAD = 10
const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 't2d-queue-'))
const opts = { dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false, webSeeds: false }
const guard = setTimeout(() => { console.error('TIMEOUT'); process.exit(1) }, 85000)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until (what, f, ms = 60000) { const end = Date.now() + ms; while (!(await f())) { if (Date.now() > end) throw new Error('Timed out: ' + what); await sleep(50) } }
let failed = false
try {
  const tracker = new Server({ udp: false, ws: false, http: true, stats: false })
  await new Promise((resolve) => tracker.listen(0, '127.0.0.1', resolve))
  const announce = [`http://127.0.0.1:${tracker.http.address().port}/announce`]
  const A = new WebTorrent({ ...opts, maxConns: 10 })
  const seed = (name, size) => new Promise((resolve) => A.seed(crypto.randomBytes(size), { name, announce, pieceLength: 32768 }, resolve))
  const live = []
  for (let i = 0; i < N; i++) live.push(await seed(`t${i}.bin`, 150000 + i))
  const drive = { root: path.join(tmp, 'drive', 'Torrents'), problem: null }
  await fsp.mkdir(drive.root, { recursive: true })
  const m = new Manager({ dir: path.join(tmp, 'data'), clientOpts: opts, jobOpts: { windowMB: 1, blockMB: 1, metaMs: 1500, idleMs: 1500 }, trackers: announce })
  await m.init()
  const dead = [...Array(DEAD)].map((_, i) => `magnet:?xt=urn:btih:${String(i + 1).padStart(40, 'd')}&dn=dead${i}`)
  const files = live.map((t) => ({ name: t.name + '.torrent', data: t.torrentFile }))
  await m.add({ text: dead.join('\n'), files }) // the dead ones are ahead in the list
  await m.setDrive(drive)
  await m.setNetwork({ state: 'free', name: 'x' })
  const t0 = Date.now()
  const show = () => { const c = {}; for (const i of m.snapshot().items) c[i.status] = (c[i.status] || 0) + 1; console.log(((Date.now() - t0) / 1000).toFixed(0) + ' s', JSON.stringify(c), (process.memoryUsage().rss / 1048576).toFixed(0) + ' MB') }
  const progress = setInterval(show, 10000)
  await until('all live torrents stored and seeding', () => m.snapshot().items.filter((i) => i.status === 'seeding').length === N)
  clearInterval(progress)
  assert.ok(m.entries.filter((e) => e.loading).length <= 3)
  console.log(`OK: ${N} live torrents stored in ${((Date.now() - t0) / 1000).toFixed(0)} s in spite of ${DEAD} dead ones, memory ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB, connections per torrent ${m.client.maxConns}`)
  await until('dead ones step aside', () => m.snapshot().items.filter((i) => i.status === 'waiting').length === DEAD, 20000)
  assert.ok(m.entries.filter((e) => e.waiting).every((e) => e.retryAt > Date.now() + 5 * 60000))
  console.log('OK: torrents without sources free the slot and wait')

  // the source goes away in the middle: the torrent waits and still gives away what it has
  const S = new WebTorrent({ ...opts, uploadLimit: 1200000 })
  const big = await new Promise((resolve) => S.seed(crypto.randomBytes(9 * 1048576), { name: 'big.bin', announce, pieceLength: 65536 }, resolve))
  const meta = Buffer.from(big.torrentFile)
  await m.add({ files: [{ name: 'big.torrent', data: meta }] })
  const e = m.entries.find((x) => x.item.hash === big.infoHash)
  await until('some parts', () => e.job.state.files.length >= 3)
  await new Promise((resolve) => S.destroy(resolve))
  await until('sharing while waiting', () => e.job.phase === 'sharing', 20000)
  const kept = e.job.state.files.length
  assert.ok(kept >= 3 && !e.job.state.complete)
  const C = new WebTorrent(opts)
  const ct = C.add(meta, { path: path.join(tmp, 'c') })
  await until('parts from the waiting torrent', () => ct.downloaded >= 3 * 1048576 - 131072, 20000)
  assert.ok(m.stats.by[big.infoHash] > 0)
  console.log(`OK: a waiting torrent gives away its ${kept} stored parts`)

  // a torrent that names only a tracker nobody uses is found through the common ones
  const buf = crypto.randomBytes(200000)
  const make = (o) => new Promise((resolve) => A.seed(buf, { name: 'lonely.bin', pieceLength: 32768, ...o }, resolve))
  const first = await make({ announce: ['http://127.0.0.1:9/announce'] })
  const lonely = Buffer.from(first.torrentFile)
  await new Promise((resolve) => first.destroy(resolve))
  await make({ announce })
  await m.add({ files: [{ name: 'lonely.torrent', data: lonely }] })
  await until('found through the common tracker', () => m.snapshot().items.some((i) => i.name === 'lonely.bin' && i.status === 'seeding'), 15000)
  const job = m.entries.find((x) => x.item.name === 'lonely.bin').job
  job.private = true
  assert.deepEqual(job._announce(), {}, 'private torrents must not be announced elsewhere')
  console.log('OK: announced on the common trackers, private torrents are not')

  // order: by hand, then begun, then the rarest alive, then unknown, then dead
  const fake = (name, o) => ({ item: { hash: name, first: o.first }, job: { state: { files: o.begun ? [0] : [] }, webSeeds: !!o.ws, bytes: 1 }, retryAt: 0 })
  const q = new Manager({ dir: tmp })
  q.entries = [fake('dead', {}), fake('unknown', {}), fake('common', {}), fake('rare', {}), fake('mirror', { ws: 1 }), fake('begun', { begun: 1 }), fake('hand', { first: 5 })]
  q.health.by = { dead: { seeds: 0 }, common: { seeds: 20 }, rare: { seeds: 1 }, mirror: { seeds: 0 } }
  assert.deepEqual(q._queue().map((x) => x.item.hash), ['hand', 'begun', 'mirror', 'rare', 'common', 'unknown', 'dead'])
  console.log('OK: order of the queue')
  await new Promise((resolve) => C.destroy(resolve))
  await m.close()
  await new Promise((resolve) => A.destroy(resolve))
  tracker.close()
  console.log('ALL OK')
} catch (e) { failed = true; console.error('FAIL', e) } finally {
  clearTimeout(guard)
  await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {})
  process.exit(failed ? 1 : 0)
}

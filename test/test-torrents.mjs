// End-to-end test on 127.0.0.1 with a private tracker: nothing goes to the internet.
//   node test/test-torrents.mjs        a torrent with a few files
//   node test/test-torrents.mjs many   a torrent with many small files
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import WebTorrent from 'webtorrent'
import { Server } from 'bittorrent-tracker'
import { Manager, scrape } from '../src/torrents/manager.mjs'
import { MB } from '../src/torrents/engine.mjs'
import { parseLine } from '../src/torrents/network.mjs'

process.on('uncaughtException', (e) => { if (e.name !== 'AbortError') { console.error('FAIL', e); process.exit(1) } })
const many = process.argv[2] === 'many'
const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 't2d-torrents-'))
const opts = { dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false, webSeeds: false }
const guard = setTimeout(() => { console.error('TIMEOUT'); process.exit(1) }, 58000)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until (what, f, ms = 20000) {
  const end = Date.now() + ms
  while (!(await f())) { if (Date.now() > end) throw new Error('Timed out: ' + what); await sleep(20) }
}
const free = { state: 'free', name: 'home' }
const metered = { state: 'metered', name: 'phone' }
let failed = false
try {
  // network lines from Windows
  assert.equal(parseLine('Fixed|False|False|Wi|Fi').state, 'metered')
  assert.equal(parseLine('Fixed|False|False|Wi|Fi').name, 'Wi|Fi')
  assert.equal(parseLine('Unrestricted|False|False|LAN').state, 'free')
  assert.equal(parseLine('Unrestricted|True|False|SIM').state, 'metered')
  assert.equal(parseLine('offline').state, 'offline')
  assert.equal(parseLine('error').state, 'unknown')
  console.log('OK: network state')

  const tracker = new Server({ udp: true, ws: false, http: true, stats: false })
  await new Promise((resolve) => tracker.listen(0, { http: '127.0.0.1', udp: '127.0.0.1', udp6: '::1' }, resolve))
  const announce = `http://127.0.0.1:${tracker.http.address().port}/announce`

  const src = path.join(tmp, 'src', 'set')
  const data = { 'a.bin': 7 * MB + 123, 'b.bin': 333, [path.join('sub', 'c.bin')]: 12 * MB + 77777 }
  if (many) for (let i = 0; i < 60; i++) data[path.join('many', `${i}.txt`)] = 100 + i * 37
  for (const [n, s] of Object.entries(data)) { await fsp.mkdir(path.dirname(path.join(src, n)), { recursive: true }); await fsp.writeFile(path.join(src, n), crypto.randomBytes(s)) }
  const same = async (dir) => { for (const n of Object.keys(data)) assert.ok((await fsp.readFile(path.join(dir, n))).equals(await fsp.readFile(path.join(src, n))), n) }
  const A = new WebTorrent({ ...opts, uploadLimit: 6 * MB })
  const at = await new Promise((resolve) => A.seed(src, { announce: [announce], pieceLength: 256 * 1024 }, resolve))

  const dir = path.join(tmp, 'data')
  const drive = { root: path.join(tmp, 'drive', 'Torrents'), problem: null }
  await fsp.mkdir(drive.root, { recursive: true })
  const create = async () => { const m = new Manager({ dir, clientOpts: opts, jobOpts: { windowMB: 2, blockMB: 1 }, trackers: [announce] }); await m.init(); return m }
  let m = await create()
  const item = () => m.snapshot().items.find((i) => i.hash === at.infoHash)

  // rules: nothing starts without a drive, on an unknown or on a metered network
  assert.equal(m.settings.meteredStop, true, 'stopping on metered networks must be the default')
  assert.equal(m.reason(), 'drive')
  await m.setDrive({ ...drive, problem: 'cache' }); assert.equal(m.reason(), 'cache')
  await m.setDrive(drive); assert.equal(m.reason(), 'checking')
  await m.setNetwork(metered); assert.equal(m.reason(), 'metered'); assert.equal(m.client, null)
  await m.allowMetered(); assert.ok(m.client)
  await m.setNetwork({ state: 'metered', name: 'other phone' }); assert.equal(m.client, null, 'the permission must not carry over to another network')
  await m.trustNetwork({ name: 'other phone', trusted: true }); assert.ok(m.client, 'an exception starts the work')
  await m.setNetwork(metered); assert.equal(m.reason(), 'metered', 'the exception is for one network')
  await m.setNetwork({ state: 'metered', name: 'other phone' }); assert.ok(m.client, 'the exception lasts')
  assert.deepEqual(JSON.parse(await fsp.readFile(path.join(dir, 'settings.json'), 'utf8')).trusted, ['other phone'])
  await m.trustNetwork({ name: 'other phone', trusted: false }); assert.equal(m.client, null)
  await assert.rejects(m.trustNetwork({ name: '', trusted: true }))
  console.log('OK: stays off without a drive and on metered networks; permission is per network')

  // batch input: links glued together, a duplicate, a broken one, a .torrent and a .txt
  const link = (n) => `magnet:?xt=urn:btih:${n.toString(16).padStart(40, '0')}&dn=t${n}`
  const batch = { text: `${link(1)}${link(2)}\n${link(1)} magnet:?xt=urn:btih:zzz`, files: [{ name: 'x.torrent', data: new Uint8Array(at.torrentFile) }, { name: 'l.txt', data: Buffer.from(link(3)) }, { name: 'bad.torrent', data: Buffer.from('junk') }] }
  const pre = await m.preview(batch)
  assert.deepEqual([pre.items.length, pre.repeated, pre.bad.length], [4, 1, 2])
  assert.equal((await m.add(batch)).added, 4)
  assert.equal((await m.add(batch)).added, 0)
  for (const n of [1, 2, 3]) await m.remove({ hash: n.toString(16).padStart(40, '0') })
  assert.equal(m.snapshot().items.length, 1)
  console.log('OK: batch adding and removing')

  // download, then the network becomes metered in the middle
  await m.setNetwork(free)
  await until('first parts', () => m.entries[0].job.state.files.length >= 4)
  await m.setNetwork(metered)
  assert.equal(m.client, null)
  const kept = m.entries[0].job.state.files.length
  const traffic = m.stats.downloaded
  assert.ok(kept >= 4 && !item().complete, 'should have been caught half way')
  await sleep(700)
  assert.equal(m.stats.downloaded, traffic, 'traffic after the stop')
  assert.equal(item().status, 'queued')
  console.log(`OK: metered network stops the transfer, ${kept} parts kept, no traffic afterwards`)

  // the app restarts and continues
  await m.close()
  m = await create()
  assert.equal(m.entries[0].job.state.files.length, kept)
  await m.setDrive(drive)
  await m.setNetwork(free)
  await until('seeding', () => item().status === 'seeding', 30000)
  assert.ok(m.entries[0].job.stored === at.length)
  if (many) assert.ok((await fsp.readdir(path.join(drive.root, at.infoHash.slice(0, 8)))).includes('all-files.blocks'))
  console.log('OK: continued after a restart and finished')

  await m.restore({ hash: at.infoHash, out: path.join(tmp, 'out') }).then(() => assert.fail('must refuse the drive itself'), (e) => assert.match(e.message, /обычном диске/))
  const good = m.trackers
  m.trackers = ['http://127.0.0.1:9/announce'] // nobody listens there
  const e0 = m.entries[0]
  const own = [e0.job.meta, e0.item.magnet] // the torrent names a working tracker too: hide it
  e0.job.meta = null
  e0.item.magnet = 'magnet:?xt=urn:btih:' + at.infoHash
  await m.checkHealth()
  assert.ok(Date.now() - m.health.at > 28 * 60000, 'an unanswered check must be repeated soon')
  m.trackers = good
  ;[e0.job.meta, e0.item.magnet] = own
  await m.checkHealth()
  assert.ok(item().seeds >= 1, 'seeders from the tracker')
  const unknown = 'ab'.repeat(20)
  const udp = `udp://127.0.0.1:${tracker.udp.address().port}/announce`
  for (const t of [udp, announce]) for (const list of [[at.infoHash], [at.infoHash, unknown]]) {
    const r = await scrape(t, list)
    assert.ok(r.found[at.infoHash] && r.found[at.infoHash].seeds >= 1, `${t} ${JSON.stringify(r)}`)
    assert.equal(r.found[unknown], undefined, 'an unknown torrent has no count')
  }

  // the source disappears: a stranger gets everything from the drive copy, and it is counted
  await new Promise((resolve) => A.destroy(resolve))
  const C = new WebTorrent(opts)
  await new Promise((resolve, reject) => { const t = C.add(Buffer.from(at.torrentFile), { path: path.join(tmp, 'c') }); t.on('done', resolve); t.on('error', reject) })
  await same(path.join(tmp, 'c', 'set'))
  await new Promise((resolve) => C.destroy(resolve))
  const s = m.snapshot()
  assert.ok(s.totals.uploaded >= at.length * 0.95, `counted ${s.totals.uploaded}`)
  assert.equal(s.days.at(-1).up, s.totals.uploaded)
  assert.ok(item().uploaded > 0)
  console.log('OK: a stranger downloaded everything from the drive copy, contribution counted')

  // pause and resume one torrent and everything
  await m.pauseItem({ hash: at.infoHash, paused: true }); assert.equal(item().status, 'paused')
  await m.pauseItem({ hash: at.infoHash, paused: false }); await until('resume', () => item().status === 'seeding')
  await m.set({ paused: true }); assert.equal(m.client, null); assert.equal(item().status, 'ready')
  await m.set({ paused: false }); await until('resume all', () => item().status === 'seeding')
  console.log('OK: pause and resume')

  // the drive vanishes for a while: the progress must survive
  await fsp.rename(path.join(tmp, 'drive'), path.join(tmp, 'gone'))
  await m.set({ paused: true }); await m.set({ paused: false })
  await until('error shown', () => item().status === 'error')
  assert.equal(m.entries[0].job.state.complete, true)
  await fsp.rename(path.join(tmp, 'gone'), path.join(tmp, 'drive'))
  m.entries[0].retryAt = 0
  await until('back', () => item().status === 'seeding')
  // the copy itself was deleted: say so, never fetch it again unasked
  const copy = path.join(drive.root, at.infoHash.slice(0, 8))
  await m.set({ paused: true })
  await fsp.rename(copy, copy + '-x')
  await m.set({ paused: false })
  await until('missing copy', () => item().status === 'paused')
  assert.match(item().error, /удалена/)
  assert.equal(m.entries[0].job.state.complete, true)
  console.log('OK: a lost drive or copy never triggers a new download by itself')

  await m.close()
  tracker.close()
  console.log('ALL OK')
} catch (e) { failed = true; console.error('FAIL', e) } finally {
  clearTimeout(guard)
  await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {})
  process.exit(failed ? 1 : 0)
}

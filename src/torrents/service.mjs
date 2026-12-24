// Runs in its own process (Electron utilityProcess): a torrent failure must never freeze the drive.
import { Manager } from './manager.mjs'
import { watchNetwork } from './network.mjs'

const port = process.parentPort
const send = (m) => port.postMessage(m)
const log = (...a) => send({ type: 'log', text: a.join(' ') })

// WebTorrent's tracker client throws an AbortError from a timer when requests are cancelled on stop.
process.on('uncaughtException', (e) => {
  if (e && e.name === 'AbortError') return
  log('Torrents: unexpected error:', (e && e.stack) || e)
  setTimeout(() => process.exit(1), 200)
})
process.on('unhandledRejection', (e) => { if (!e || e.name !== 'AbortError') log('Torrents:', (e && e.message) || e) })

let manager = null
let stopWatching = () => {}
const COMMANDS = new Set(['preview', 'add', 'pauseItem', 'top', 'remove', 'restore', 'set', 'allowMetered', 'trustNetwork', 'setDrive', 'checkHealth'])

port.on('message', async ({ data: m }) => {
  if (m.type === 'init') {
    try {
      manager = new Manager({ dir: m.dir, log })
      await manager.init(m.importDir)
      await manager.setDrive(m.drive)
      stopWatching = watchNetwork((n) => manager.setNetwork(n))
      setInterval(() => send({ type: 'state', state: manager.snapshot() }), 1000)
      send({ type: 'ready' })
    } catch (e) { log('Torrents: could not start:', e.message); setTimeout(() => process.exit(1), 200) }
    return
  }
  if (m.type === 'close') {
    stopWatching()
    if (manager) await manager.close()
    send({ type: 'closed' })
    setTimeout(() => process.exit(0), 100)
    return
  }
  try {
    if (!manager || !COMMANDS.has(m.cmd)) throw new Error('Поддержка раздач ещё запускается')
    const data = await manager[m.cmd](m.arg)
    send({ type: 'reply', id: m.id, ok: true, data })
    send({ type: 'state', state: manager.snapshot() })
  } catch (e) { send({ type: 'reply', id: m.id, ok: false, error: e.message }) }
})

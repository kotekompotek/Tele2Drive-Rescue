// Reading magnet links and .torrent files
import parseTorrent, { toMagnetURI } from 'parse-torrent'

export async function describe (source) { // magnet string or .torrent bytes
  const p = await parseTorrent(source)
  if (!p || !/^[0-9a-f]{40}$/.test(p.infoHash || '')) throw new Error('not a supported torrent (v1 info hash is missing)')
  const magnet = typeof source === 'string' ? source : toMagnetURI(p)
  const item = { hash: p.infoHash, name: p.name || p.infoHash, own: true, magnet }
  if (p.length) item.sizeGB = +(p.length / 1e9).toFixed(2)
  return item
}

// All magnet links in a text, even when they are glued together without line breaks.
export function findMagnets (text) {
  return text.split(/(?=magnet:\?)/i).map((s) => (s.match(/^magnet:\?[^\s"'<>]+/i) || [])[0]).filter(Boolean)
}

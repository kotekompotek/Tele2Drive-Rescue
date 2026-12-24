// Watches whether Windows treats the current connection as metered (Settings > Network > Metered connection,
// mobile internet, roaming). One hidden PowerShell process reports the state every 10 seconds.
import { spawn } from 'node:child_process'
import path from 'node:path'

const SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$null = [Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]
function Get-Line($p) { $c = $p.GetConnectionCost(); '{0}|{1}|{2}|{3}' -f $c.NetworkCostType, $c.Roaming, $c.OverDataLimit, $p.ProfileName }
while (Get-Process -Id PARENT -ErrorAction SilentlyContinue) {
  try {
    $p = [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()
    if (-not $p) { $o = 'offline' } else {
      $o = Get-Line $p
      # a VPN always looks unlimited: check the real connection underneath
      if ($p.NetworkAdapter.IanaInterfaceType -notin 6, 71, 243, 244) {
        foreach ($q in [Windows.Networking.Connectivity.NetworkInformation]::GetConnectionProfiles()) {
          if ($q.GetNetworkConnectivityLevel() -ne 'None' -and $q.GetConnectionCost().NetworkCostType -in 'Fixed', 'Variable') { $o = Get-Line $q; break }
        }
      }
    }
  } catch { $o = 'error' }
  [Console]::Out.WriteLine($o)
  Start-Sleep -Seconds 10
}`

export function parseLine (line) {
  const s = line.trim()
  if (!s) return null
  if (s === 'offline') return { state: 'offline', name: '' }
  const [cost, roaming, over, ...name] = s.split('|')
  if (!['Unrestricted', 'Fixed', 'Variable', 'Unknown'].includes(cost)) return { state: 'unknown', name: '' }
  const metered = cost === 'Fixed' || cost === 'Variable' || roaming === 'True' || over === 'True'
  return { state: metered ? 'metered' : 'free', name: name.join('|') }
}

export function watchNetwork (onChange) {
  let proc = null
  let stopped = false
  let last = ''
  let heard = Date.now()
  const report = (n) => {
    heard = Date.now()
    const k = JSON.stringify(n)
    if (k !== last) { last = k; onChange(n) }
  }
  const start = () => {
    if (stopped) return
    heard = Date.now()
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const encoded = Buffer.from(SCRIPT.replace('PARENT', String(process.pid)), 'utf16le').toString('base64')
    proc = spawn(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let rest = ''
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (d) => {
      const lines = (rest + d).split(/\r?\n/)
      rest = lines.pop()
      for (const l of lines) { const n = parseLine(l); if (n) report(n) }
    })
    proc.on('error', () => {})
    proc.on('close', () => { proc = null; if (!stopped) { report({ state: 'unknown', name: '' }); setTimeout(start, 15000) } })
  }
  start()
  // Silence means we do not know: better to wait than to spend someone's traffic.
  const timer = setInterval(() => {
    if (Date.now() - heard > 90000) { report({ state: 'unknown', name: '' }); if (proc) proc.kill() }
  }, 15000)
  return () => { stopped = true; clearInterval(timer); if (proc) proc.kill() }
}

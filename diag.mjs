import { spawn } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'

const dir = join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-pet-bridge')
const play = join(dir, 'play.ps1')

const files = readdirSync(tmpdir()).filter((f) => f.startsWith('dsh-pet-tts-') && f.endsWith('.mp3')).sort()
const mp3 = join(tmpdir(), files[files.length - 1])

const variants = [
  { name: 'not-detached + ignore', o: { stdio: 'ignore', windowsHide: true } },
  { name: 'not-detached + ignore + unref', o: { stdio: 'ignore', windowsHide: true }, unref: true },
]

for (const v of variants) {
  await new Promise((resolve) => {
    const t0 = Date.now()
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', play, mp3,
    ], v.o)
    if (v.unref) child.unref()
    child.on('error', (e) => { console.log(v.name, 'ERROR', e.message); resolve() })
    child.on('exit', (code) => {
      console.log(v.name, 'exit=', code, 'ms=', Date.now() - t0)
      resolve()
    })
  })
}

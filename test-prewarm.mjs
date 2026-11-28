// 验证「语音预热」：apply 后 5 秒会给授权提醒的固定念白合成 mp3 并落进缓存目录。
// 只合成、不播放（所以不会出声）。
import { mkdtempSync, readdirSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cacheDir = mkdtempSync(join(tmpdir(), 'tts-cache-test-'))
process.env.DSH_PET_TTS_CACHE = cacheDir
process.env.DSH_PET_SETTINGS = join(cacheDir, 'settings.json')

const { apply, PREWARM_LINES } = await import('./index.js')

const tools = []
const disposers = []
apply({
  tools: { register: (t) => tools.push(t) },
  webServer: { getOrigin: () => 'http://127.0.0.1:1' },
  effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  on: () => () => {},
})

console.log('等待预热（5s 延迟 + 6 句合成）…')
const deadline = Date.now() + 60_000
let files = []
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 2000))
  files = readdirSync(cacheDir).filter((f) => f.endsWith('.mp3'))
  if (files.length >= Object.keys(PREWARM_LINES).length) break
}

console.log(`缓存文件 ${files.length} / ${Object.keys(PREWARM_LINES).length}`)
for (const f of files) console.log('  ', f, statSync(join(cacheDir, f)).size, 'B')
console.log(files.length >= 3 ? '✔ 预热生效（至少 3 句已缓存）' : '✘ 预热没生效')

for (const d of disposers) d()
rmSync(cacheDir, { recursive: true, force: true })
process.exit(0)

// 验证常驻播放器：写两行路径，看第二次是不是几乎立刻开始播（不再有 0.7s 启动+编译）。
import { spawn } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const cache = join(homedir(), '.dsh', 'dsh-pet-bridge', 'tts-cache')
const files = readdirSync(cache).filter((f) => f.endsWith('.mp3')).slice(0, 2).map((f) => join(cache, f))
if (files.length < 1) { console.log('缓存里没有 mp3，先让它预热'); process.exit(1) }

const script = join(process.cwd(), 'player.ps1')
const t0 = Date.now()
const child = spawn('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', script,
], { stdio: ['pipe', 'ignore', 'inherit'], windowsHide: true })

console.log('已启动播放器，等 2.5s 让它编译好…')
setTimeout(() => {
  const t1 = Date.now()
  console.log(`写第 1 行 @ +${((t1 - t0) / 1000).toFixed(2)}s`)
  child.stdin.write(files[0] + '\n')
  // 等第一句播完（约 3 秒）再写第二句
  setTimeout(() => {
    const t2 = Date.now()
    console.log(`写第 2 行 @ +${((t2 - t0) / 1000).toFixed(2)}s（本次只花写管道的时间）`)
    child.stdin.write(files[1] + '\n')
    setTimeout(() => { child.stdin.end('__quit__\n'); console.log('done'); process.exit(0) }, 6000)
  }, 5000)
}, 2500)

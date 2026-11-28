/**
 * 冒烟：直接 import「已安装」的那份插件（不是工作区源码），确认打进去的版本能跑。
 *   node smoke-installed.mjs
 *   $env:DSH_PET_ORIGIN='http://127.0.0.1:6553'; node smoke-installed.mjs   # 指定正在跑的 GUI 端口
 */
import { join } from 'node:path'
import { homedir } from 'node:os'

process.env.DSH_PET_MUTE = '1'
process.env.DSH_PET_SETTINGS = join(process.cwd(), '.smoke-settings.json')
const ORIGIN = process.env.DSH_PET_ORIGIN ?? 'http://127.0.0.1:9371'

const installed = join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-pet-bridge', 'index.js')
const mod = await import('file:///' + installed.replace(/\\/g, '/'))
console.log('installed:', installed)
console.log('origin   :', ORIGIN)
console.log('name =', mod.name, '| inject =', mod.inject, '| apply =', typeof mod.apply)

const tools = []
const disposers = []
mod.apply({
  tools: { register: (t) => tools.push(t) },
  webServer: { getOrigin: () => ORIGIN },
  effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  on: () => () => {},
})

const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
console.log(`tools(${tools.length}): ${tools.map((t) => t.name).join(', ')}`)

const cat = await byName.pet_catalog.execute({ kind: 'memes', query: '可爱' })
console.log('\n[catalog]\n' + cat)

const st = JSON.parse(await byName.pet_state.execute({ pose: true }))
console.log('\n[state]', JSON.stringify({
  pets: st.pets, sleeping: st.sleeping, pose: st.pose,
  announce: st.announce, timeAnim: st.timeAnim, voice: st.voice,
}))

for (const d of disposers) d()
process.exit(0)

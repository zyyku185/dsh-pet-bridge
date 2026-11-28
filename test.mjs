/**
 * 本地联调 + 离线单测。
 *
 *   node test.mjs                       # 默认打 http://127.0.0.1:9371 里正在运行的 dsh-pet
 *   $env:DSH_PET_ORIGIN='http://127.0.0.1:8000'; node test.mjs
 *
 * 第一部分会真的驱动宠物（挪位、说两句、睡一下再叫醒），结尾恢复语音设置；
 * 第二部分用假的 fetch + 假的 ctx.on 跑播报判定，不碰真宠物、不出声。
 */
import { writeFileSync, unlinkSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const ORIGIN = process.env.DSH_PET_ORIGIN ?? 'http://127.0.0.1:9371'
process.env.DSH_PET_MUTE = '1'   // 全程静音，联调只看气泡

// 配置文件指向工作区里的临时文件：自测不会动到 %USERPROFILE%\.dsh 下的真设置。
const SETTINGS_FILE = join(process.cwd(), '.test-settings.json')
process.env.DSH_PET_SETTINGS = SETTINGS_FILE
process.env.DSH_PET_REMINDER_LOG = join(process.cwd(), '.test-reminder.log')
// 日志是追加写的：不清空就会把上一轮跑出来的 question-answered / (silent) 带进这一轮的断言
writeFileSync(process.env.DSH_PET_REMINDER_LOG, '')
process.env.DSH_PET_TTS_CACHE = join(process.cwd(), '.test-tts-cache')
// 记忆库的 IO 全部指到工作区，别碰真数据/真配置
process.env.DSH_PET_MEMORY_DIR = join(process.cwd(), '.test-memory')
process.env.DSH_PET_CHAT_MEMORY = join(process.cwd(), '.test-memory', 'chat-memory.json')
process.env.DSH_PET_CONFIG = join(process.cwd(), '.test-memory', 'main-config.jsonc')
writeFileSync(SETTINGS_FILE, JSON.stringify({
  announceMode: 'smart',
  longTaskSec: 45,
  balanceThreshold: 5,
  voice: true,
  engine: 'edge',
  edgeVoice: 'zh-CN-XiaoyiNeural',
  voicePitch: 0,
  voiceRate: 0,
}, null, 2), 'utf8')

const { apply, name, announceSummary, selectDueTodos, parseReminderIntent } = await import('./index.js')

const makeCtx = (over = {}) => {
  const tools = []
  const disposers = []
  const handlers = new Map()
  const ctx = {
    tools: { register: (t) => tools.push(t) },
    webServer: { getOrigin: () => ORIGIN },
    effect: (fn) => {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    on: (event, fn) => {
      handlers.set(event, [...(handlers.get(event) ?? []), fn])
      return () => {
        handlers.set(event, (handlers.get(event) ?? []).filter((h) => h !== fn))
      }
    },
    ...over,
  }
  apply(ctx)
  return { ctx, tools, disposers, handlers, byName: Object.fromEntries(tools.map((t) => [t.name, t])) }
}

let failures = 0
const step = async (label, fn, expectError = false) => {
  try {
    const out = await fn()
    if (expectError) {
      failures += 1
      console.log(`✘ ${label} —— 本该报错却成功了：${String(out).slice(0, 120)}`)
      return
    }
    console.log(`✔ ${label}\n  ${String(out).replace(/\n/g, '\n  ').slice(0, 700)}`)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (expectError) {
      console.log(`✔ ${label}（如期报错：${msg.slice(0, 90)}）`)
      return
    }
    failures += 1
    console.log(`✘ ${label}\n  ${msg}`)
  }
}

// ---------- 第一部分：打真宠物 ----------
const live = makeCtx()
const byName = live.byName
console.log(`plugin: ${name} @ ${ORIGIN}`)
console.log(`tools(${live.tools.length}): ${live.tools.map((t) => t.name).join(', ')}\n`)

await step('catalog · anims (filter 睡觉)', () => byName.pet_catalog.execute({ kind: 'anims', query: '睡觉' }))
await step('catalog · memes (filter 可爱)', () => byName.pet_catalog.execute({ kind: 'memes', query: '可爱' }))
await step('catalog · pets', () => byName.pet_catalog.execute({ kind: 'pets' }))

await step('state + pose', async () => {
  const s = JSON.parse(await byName.pet_state.execute({ pose: true }))
  return `sleeping=${JSON.stringify(s.sleeping)} pose=${JSON.stringify(s.pose)} work=${JSON.stringify(s.workStatus)}`
})

await step('say · 配图已关，带 meme 应被拒绝', () => byName.pet_say.execute({ text: '联调一下，别怕～', meme: '可爱', duration: 5000 }), true)
await step('say · 纯文本', () => byName.pet_say.execute({ text: '老大，我在呢～', duration: 4000 }))
await step('say · 带情绪念白', () => byName.pet_say.execute({ text: '我不高兴了', mood: '生气', duration: 3000 }))
await step('say · 不存在的表情包', () => byName.pet_say.execute({ text: 'x', meme: '这张不存在' }), true)

await step('react 开心', () => byName.pet_react.execute({ mood: '开心', text: '老大你看我！' }))
await step('react · 不存在的情绪', () => byName.pet_react.execute({ mood: '暴躁' }), true)

await step('anim · 名字写错要给近似', () => byName.pet_anim.execute({ name: '吃白饭饭' }), true)
await step('anim · 待机呼吸休闲', () => byName.pet_anim.execute({ name: '待机呼吸休闲' }))

await step('move · 摆位', () => byName.pet_move.execute({ x: 0.72, y: 0.28, mode: 'spring' }))
await step('move · 甩飞', () => byName.pet_move.execute({ angle: 75, power: 35 }))

await step('work · thinking + 文案', () => byName.pet_work.execute({ state: 'thinking', task: '正在整理交接摘要' }))
await step('work · 超长文案自动截断', () => byName.pet_work.execute({ state: 'working', task: '一'.repeat(60) }))
await step('work · clear', () => byName.pet_work.execute({ clear: true }))

await step('sleep', () => byName.pet_sleep.execute({ action: 'sleep' }))
await step('say · 睡觉期间被拒绝', () => byName.pet_say.execute({ text: '喂喂' }), true)
await step('wake', () => byName.pet_sleep.execute({ action: 'wake' }))

await step('clear bubble', () => byName.pet_clear.execute({}))
await step('announce · smart', () => byName.pet_announce.execute({ mode: 'smart', long_task_seconds: 45 }))

for (const d of live.disposers) d()

// ---------- 第二部分：离线单测播报判定 ----------
console.log('\n=== 离线播报单测（假 fetch）===\n')

const sent = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  const body = init?.body ? JSON.parse(init.body) : null
  sent.push({ url: String(url), body })
  return new Response(JSON.stringify({ ok: true, pets: { main: {} } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

const off = makeCtx()
const emit = (session, event) => {
  for (const h of off.handlers.get('session/event') ?? []) h(session, event)
}
const session = { header: { id: 'sess-1' } }
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms))
const broadcasts = () => sent.filter((s) => s.url.includes('/broadcast'))

const check = (label, cond, extra = '') => {
  if (cond) console.log(`✔ ${label}`)
  else { failures += 1; console.log(`✘ ${label} ${extra}`) }
}

// 1. 短任务 + smart：不该说话
sent.length = 0
emit(session, { type: 'turn/start' })
emit(session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '改好了。' }] } } })
emit(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
await sleepMs(50)
check('smart · 短任务不播报', broadcasts().length === 0, `实际 ${broadcasts().length} 条`)

// 2. 长任务 + smart：说话，且带上回复摘要
sent.length = 0
emit(session, { type: 'turn/start' })
emit(session, { type: 'tool/call' })
emit(session, { type: 'tool/call' })
emit(session, { type: 'tool/call' })
emit(session, {
  type: 'assistant/message',
  data: { message: { content: [{ type: 'text', text: '三个文件都改好了，顺手跑了测试。还顺手加了 README。' }] } },
})
emit(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
await sleepMs(50)
const longOne = broadcasts()[0]
check('smart · 长任务会播报', Boolean(longOne), '一条都没有')
check('smart · 播报里带回复摘要', Boolean(longOne?.body?.text?.includes('三个文件都改好了')), JSON.stringify(longOne?.body))

// 3. 出错：一定播
await sleepMs(3200)   // 越过 3 秒防抖
sent.length = 0
emit(session, { type: 'turn/start' })
emit(session, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: '模型超时' } } } })
await sleepMs(50)
check('error · 出错播报', Boolean(broadcasts()[0]?.body?.text?.includes('出错了')), JSON.stringify(broadcasts()[0]?.body))

// 4. 子代理会话：一律不播
await sleepMs(3200)
sent.length = 0
const sub = { header: { id: 'sess-sub', origin: 'subagent' } }
emit(sub, { type: 'turn/start' })
emit(sub, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'x' } } } })
await sleepMs(50)
check('subagent · 不播报', broadcasts().length === 0, `实际 ${broadcasts().length} 条`)

// 5. mode=off：全静音
await sleepMs(3200)
await off.byName.pet_announce.execute({ mode: 'off' })
sent.length = 0
emit(session, { type: 'turn/start' })
emit(session, { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'y' } } } })
await sleepMs(50)
check('off · 全静音', broadcasts().length === 0, `实际 ${broadcasts().length} 条`)

// ---------- 授权 / 提问提醒（独立于 announceMode，此时 mode 已经是 off）----------
console.log('\n=== 授权提醒单测 ===\n')

// 6. 授权请求：就算播报模式关了，也必须喊
sent.length = 0
emit(session, { type: 'approval/asked', data: { toolName: 'pwsh', reason: '要跑一条命令' } })
await sleepMs(80)
const askMsg = String(broadcasts()[0]?.body?.text ?? '')
check('approval/asked · 会提醒', askMsg.includes('授权'), JSON.stringify(askMsg))
check('approval/asked · 带工具名', askMsg.includes('pwsh'), JSON.stringify(askMsg))
check('approval/asked · 独立于 announceMode', broadcasts().length === 1, `实际 ${broadcasts().length}`)
emit(session, { type: 'tool/result' })   // 点了授权 → 停止催促

// 7. 模型提问（ask_user_question）
sent.length = 0
emit(session, {
  type: 'tool/call',
  data: { name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ question: '选哪个' }] }) },
})
await sleepMs(80)
check('ask_user_question · 会提醒', String(broadcasts()[0]?.body?.text ?? '').includes('问题'), JSON.stringify(broadcasts()[0]?.body))

// 8. 关掉开关后不喊
await off.byName.pet_announce.execute({ approval_reminder: false })
sent.length = 0
emit(session, { type: 'approval/asked', data: { toolName: 'pwsh' } })
await sleepMs(80)
check('开关关掉 · 不提醒', broadcasts().length === 0, `实际 ${broadcasts().length}`)

// 9. 子代理的授权不喊
await off.byName.pet_announce.execute({ approval_reminder: true })
sent.length = 0
emit(sub, { type: 'approval/asked', data: { toolName: 'pwsh' } })
await sleepMs(80)
check('subagent · 不提醒', broadcasts().length === 0, `实际 ${broadcasts().length}`)

// ---------- 提问提醒必须在"被回答"那一刻停 ----------
console.log('\n=== 提问提醒的停止条件 ===\n')
await off.byName.pet_announce.execute({ approval_reminder: true })
sent.length = 0
emit(session, {
  type: 'tool/call',
  data: { name: 'ask_user_question', callId: 'call_ASK_1', arguments: JSON.stringify({ questions: [{ question: 'x' }] }) },
})
await sleepMs(80)
check('提问 · 会提醒', broadcasts().some((b) => String(b.body?.text).includes('问题')), JSON.stringify(broadcasts().map((b) => b.body?.text)))

// 别的工具返回 → 不能停（0.6.4 的坑）
emit(session, { type: 'tool/result', data: { message: { source: { callId: 'call_OTHER' } } } })
await sleepMs(60)
let logText = readFileSync(process.env.DSH_PET_REMINDER_LOG, 'utf8')
check('别的工具返回 · 不停提醒', !logText.includes('question-answered'), '不该出现 question-answered')

// 这次提问自己返回 → 必须立刻停
emit(session, { type: 'tool/result', data: { message: { source: { callId: 'call_ASK_1' } } } })
await sleepMs(120)
logText = readFileSync(process.env.DSH_PET_REMINDER_LOG, 'utf8')
check('提问被回答 · 立刻停', logText.includes('question-answered'), logText.split('\n').filter(Boolean).slice(-2).join(' | '))

// ---------- 提问提醒不该反复打断作答 ----------
console.log('\n=== 提问提醒的节奏 ===\n')

// 默认：只喊一次 → 不进入重复（pendingAsks 里没有它）
await off.byName.pet_announce.execute({ approval_reminder: true, question_repeat: false, question_voice: true })
await off.byName.pet_announce.execute({ mode: 'off' })
sent.length = 0
emit(session, {
  type: 'tool/call',
  data: { name: 'ask_user_question', callId: 'call_ASK_2', arguments: JSON.stringify({ questions: [{ question: 'y' }] }) },
})
await sleepMs(100)
let stateText = String(await off.byName.pet_state.execute({}))
const ask1 = stateText.match(/"kind":\s?"question"[^}]*"maxRepeats":\s?(\d+)/)?.[1]
check('提问默认只喊一次（maxRepeats=1）', ask1 === '1', stateText.match(/"pendingAsks":\[[^\]]*\]/)?.[0] ?? '（无 pendingAsks 字段）')
check('提问会出声（默认 question_voice=true）', !readFileSync(process.env.DSH_PET_REMINDER_LOG, 'utf8').includes('(silent)'), '不该有 silent 标记')

// 打开重复 → 上限变成 4
await off.byName.pet_announce.execute({ question_repeat: true })
sent.length = 0
emit(session, {
  type: 'tool/call',
  data: { name: 'ask_user_question', callId: 'call_ASK_3', arguments: JSON.stringify({ questions: [{ question: 'z' }] }) },
})
await sleepMs(100)
stateText = String(await off.byName.pet_state.execute({}))
const ask2 = stateText.match(/"kind":\s?"question"[^}]*"maxRepeats":\s?(\d+)/)?.[1]
check('question_repeat=true 会重复催促（maxRepeats=4）', ask2 === '4', stateText.match(/"pendingAsks":\[[^\]]*\]/)?.[0] ?? '（无）')

// 静音提问 → 日志里有 silent 标记
await off.byName.pet_announce.execute({ question_voice: false })
sent.length = 0
emit(session, {
  type: 'tool/call',
  data: { name: 'ask_user_question', callId: 'call_ASK_4', arguments: JSON.stringify({ questions: [{ question: 'w' }] }) },
})
await sleepMs(100)
check('question_voice=false 静音', readFileSync(process.env.DSH_PET_REMINDER_LOG, 'utf8').includes('(silent)'), '日志里应有 silent 标记')

// ---------- 完成播报的摘要提取（"播报不全"的根因）----------
console.log('\n=== 播报摘要 ===\n')
check('摘要 · 不吃 markdown 星号', !announceSummary('**1. 结果** - 改成滚动加载', 32).includes('*'), announceSummary('**1. 结果** - 改成滚动加载', 32))
check('摘要 · 在冒号处收尾', announceSummary('选股页做了一版实用优化：\n\n**1. 结果不再只显示前 30 条**', 32) === '选股页做了一版实用优化', announceSummary('选股页做了一版实用优化：\n\n**1. 结果**', 32))
check('摘要 · 不加省略号', !announceSummary('这是一段没有任何标点的很长很长很长很长的句子一直说到超过限制还没停', 32).includes('…'), announceSummary('这是一段没有任何标点的很长很长很长很长的句子一直说到超过限制还没停', 32))
check('摘要 · 空文本返回空', announceSummary('', 32) === '', JSON.stringify(announceSummary('', 32)))

// ---------- 待办的语音播报：该念哪些 ----------
console.log('\n=== 待办语音 ===\n')
const now = 1_000_000
const todoList = [
  { id: 'a', text: '过期的', dueAt: now - 1000, done: false, lastRemindedAt: null },
  { id: 'b', text: '未来的', dueAt: now + 1000, done: false, lastRemindedAt: null },
  { id: 'c', text: '做完的', dueAt: now - 1000, done: true, lastRemindedAt: null },
  { id: 'd', text: '没有期限', dueAt: null, done: false, lastRemindedAt: null },
  { id: 'e', text: '念过的', dueAt: now - 1000, done: false, lastRemindedAt: null },
  { id: 'f', text: '重新排期了', dueAt: now - 5000, done: false, lastRemindedAt: null },
]
const picked = selectDueTodos(todoList, { e: String(now - 1000), f: '旧标记' }, now)
check('待办 · 只挑到点且没念过的', picked.map((t) => t.id).join(',') === 'a,f', JSON.stringify(picked))
check('待办 · 做完的不念', !picked.some((t) => t.id === 'c'), '')
check('待办 · 没期限的不念', !picked.some((t) => t.id === 'd'), '')

// ---------- 从她的聊天里认提醒 ----------
console.log('\n=== 聊天里认提醒 ===\n')
const base = new Date(2026, 10, 18, 10, 0, 0).getTime()   // 本地 2026-11-18 10:00
const rel1 = parseReminderIntent('1分钟后提醒我吃饭', base)
check('提醒 · N 分钟后', rel1 && rel1.seconds === 60 && rel1.subject === '吃饭', JSON.stringify(rel1))
const rel2 = parseReminderIntent('半小时后提醒我关火', base)
check('提醒 · 半小时后', rel2 && rel2.seconds === 1800 && rel2.subject === '关火', JSON.stringify(rel2))
const tomorrow = parseReminderIntent('明天9点提醒我开会', base)
check('提醒 · 明天几点', tomorrow && new Date(tomorrow.dueAt).getDate() === 19 && new Date(tomorrow.dueAt).getHours() === 9, JSON.stringify(tomorrow && new Date(tomorrow.dueAt).toString()))
const passed = parseReminderIntent('3点提醒我吃药', base)
check('提醒 · 说过的钟点算明天', passed && new Date(passed.dueAt).getDate() === 19 && new Date(passed.dueAt).getHours() === 3, JSON.stringify(passed && new Date(passed.dueAt).toString()))
check('提醒 · 没时间不认', parseReminderIntent('提醒我', base) === null, '')
check('提醒 · 反向说法不认', parseReminderIntent('我提醒他要交报告', base) === null, '')
check('提醒 · 闲聊不认', parseReminderIntent('今天天气不错', base) === null, '')

// ---------- 记忆库（纯函数）----------
console.log('\n=== 记忆库 ===\n')
const mem = await import('./memory.js')
const f1 = mem.extractFacts('我讨厌被打断')
check('记忆 · 抽偏好', f1.length === 1 && f1[0].p === '讨厌' && f1[0].o === '被打断', JSON.stringify(f1))
const f2 = mem.extractFacts('记住我喜欢喝美式')
check('记忆 · 剥掉"记住"壳子', f2.length === 1 && f2[0].p === '喜欢', JSON.stringify(f2))
check('记忆 · 闲聊不抽', mem.extractFacts('今天天气不错').length === 0, '')
let cards = []
for (const f of [...f1, ...f2]) cards = mem.mergeFact(cards, f).cards
const before = mem.effectiveWeight(cards[0])
cards = mem.mergeFact(cards, { s: '老大', p: '讨厌', o: '被打断' }).cards
check('记忆 · 同一条重复会加权', mem.effectiveWeight(cards[0]) > before, `${before.toFixed(2)} → ${mem.effectiveWeight(cards[0]).toFixed(2)}`)
check('记忆 · 注入块有标题', mem.buildMemoryBlock(cards).startsWith('【你还记得】'), mem.buildMemoryBlock(cards))
check('记忆 · 遗忘会衰减', mem.effectiveWeight(cards[0], Date.now() + 90 * 86400000) < mem.effectiveWeight(cards[0]) * 0.1, '')
globalThis.fetch = realFetch
for (const d of off.disposers) d()

// 收尾：删掉临时设置文件（真设置全程没被碰过）
try { unlinkSync(SETTINGS_FILE) } catch { /* ignore */ }

console.log(`\n${failures === 0 ? '全部通过 ✅' : `有 ${failures} 项没过 ❌`}`)
process.exit(failures === 0 ? 0 : 1)

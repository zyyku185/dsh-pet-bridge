import { spawn } from 'node:child_process'
import {
  writeFileSync, unlink, readFileSync, mkdirSync, existsSync, statSync, renameSync,
  readdirSync, unlinkSync, appendFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir, homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  extractFacts, mergeFact, buildMemoryBlock,
  splitArchived, effectiveWeight,
} from './memory.js'

export const name = 'dsh-pet-bridge'
export const inject = ['tools', 'webServer']

const HERE = dirname(fileURLToPath(import.meta.url))
const PLAY_SCRIPT = join(HERE, 'play.ps1')
const PLAYER_SCRIPT = join(HERE, 'player.ps1')
const SETTINGS_PATH = process.env.DSH_PET_SETTINGS
  || join(homedir(), '.dsh', 'dsh-pet-bridge', 'settings.json')

/** TTS 音频缓存：同一句话第二次念就不用再等合成（合成一次 ~2 秒，读缓存 ~0.4 秒）。 */
const TTS_CACHE_DIR = process.env.DSH_PET_TTS_CACHE
  || join(homedir(), '.dsh', 'dsh-pet-bridge', 'tts-cache')

/** 授权提醒的痕迹：收到没有、为什么被跳过、有没有真的喊出去。排查"没提醒"全靠它。 */
const REMINDER_LOG = process.env.DSH_PET_REMINDER_LOG
  || join(homedir(), '.dsh', 'dsh-pet-bridge', 'reminder.log')

// ---------- 记忆库的文件位置 ----------
/** 记忆相关文件的目录（测试时用 DSH_PET_MEMORY_DIR 指到临时目录，别碰真数据）。 */
const MEMORY_DIR = process.env.DSH_PET_MEMORY_DIR || join(homedir(), '.dsh', 'dsh-pet-bridge')
/** 事实卡（三元组）主体。 */
const MEMORY_CARDS_FILE = join(MEMORY_DIR, 'memory-cards.json')
/** 权重见底、长期没被想起的卡归档到这里（不删）。 */
const MEMORY_ARCHIVE_FILE = join(MEMORY_DIR, 'memory-archive.json')
/** 她自己的聊天记录（dsh-pet 写的），记忆的原料。 */
const PET_MEMORY_FILE = process.env.DSH_PET_CHAT_MEMORY || join(homedir(), '.dsh', 'dsh-pet', 'memory.json')
/** 她的用户配置，注入记忆要改写 whisperPrompt。 */
const PET_CONFIG_FILE = process.env.DSH_PET_CONFIG || join(homedir(), '.dsh', 'dsh-pet', 'main-config.jsonc')

const ROUTE = '/dsh-pet-7340'
const SURFACE = 'any'
const POLL_MS = 4000
const BALANCE_ALERT_COOLDOWN_MS = 10 * 60 * 1000
const CATALOG_TTL_MS = 5 * 60 * 1000
const WORK_STATES = ['thinking', 'working', 'result', 'waiting', 'success', 'error']
const WORK_STATE_LABEL = {
  thinking: '思考',
  working: '干活',
  result: '整理结果',
  waiting: '等你确认',
  success: '完成',
  error: '出错',
}

/**
 * 念白里对用户的称呼。默认「主人」，可在 settings.json 的 `address` 改，
 * 或用 `pet_voice(address="作者")` 一条命令改掉。
 * 之所以放在模块级：PREWARM_LINES / MOODS 是模块常量，插件加载时由 cfg 注入。
 */
let ADDRESS = '主人'

/**
 * 情绪预设：动画 + 表情包 + 台词 + **念白情绪**。
 *
 * emo 同时改四样（上次只改音高/语速，听不出来）：
 *   pitch    音高偏移（Hz），±20~35 才明显
 *   ratePct  语速百分比（叠加在全局语速上）
 *   volumePct 音量百分比
 *   tail/prefix/elongate  念出来的文本加的标点与语气（只影响 voice，不影响气泡）
 */
const MOODS = {
  开心: { anim: '点击回应-开心跃动', meme: '可爱', get line() { return `嘿嘿，${ADDRESS}回来啦～` },
    emo: { pitch: 30, ratePct: 15, volumePct: 12, tail: '～' } },
  害羞: { anim: '点击回应-害羞惊讶', meme: '除了调情没啥用', line: '呀……别一直看我啦',
    emo: { pitch: 18, ratePct: -8, volumePct: -6, tail: '……' } },
  生气: { anim: '点击回应-傲娇生气', meme: '要不直接骂他', line: '哼！我不高兴了',
    emo: { pitch: 26, ratePct: 22, volumePct: 20, tail: '！！' } },
  得意: { anim: '蓝鲸现世', meme: '厉害了我的鲸', line: '怎么样，我厉害吧！',
    emo: { pitch: 24, ratePct: 10, volumePct: 12, tail: '！' } },
  委屈: { anim: '工作状态-垂头叹气冒汗', meme: '哦鲸鲸', line: '诶……人家也没有办法嘛',
    emo: { pitch: -14, ratePct: -14, volumePct: -12, tail: '……', elongate: '～' } },
  累: { anim: '原地小憩沉眠', meme: '死掉了', line: '我不行了……让我歇会儿',
    emo: { pitch: -20, ratePct: -22, volumePct: -15, tail: '……', elongate: '……' } },
  困: { anim: '哈欠连天', meme: '深度睡眠', line: '哈啊……好困哦',
    emo: { pitch: -26, ratePct: -28, volumePct: -18, tail: '……', elongate: '～～' } },
  思考: { anim: '深度思考碎碎念', meme: '黎曼猜想没证明喵', line: '让我想想……',
    emo: { pitch: -6, ratePct: -14, volumePct: 0, tail: '……' } },
  庆祝: { anim: '点击回应-开心跃动', meme: '誓死践行开源精神', line: '耶！搞定啦',
    emo: { pitch: 34, ratePct: 20, volumePct: 15, tail: '！！' } },
  惊讶: { anim: '点击回应-害羞惊讶', meme: '大的要来啦', line: '哇……还有这种事？',
    emo: { pitch: 34, ratePct: 16, volumePct: 15, tail: '？！' } },
  吃: { anim: '大口吃零食', meme: '吃饱饱摸肚子', line: '饿了饿了，开饭！',
    emo: { pitch: 16, ratePct: 8, volumePct: 10, tail: '～' } },
  干活: { anim: '写代码', meme: '吃Token', line: '我去干活啦，别打扰我～',
    emo: { pitch: 4, ratePct: 12, volumePct: 6, tail: '！' } },
  摸鱼: { anim: '悠闲哼歌', meme: '先养着吧', line: '偷偷摸一会儿鱼……',
    emo: { pitch: -8, ratePct: -16, volumePct: -10, tail: '……' } },
  打招呼: { anim: '点击回应-元气挥手', meme: 'Ciallo', get line() { return `Ciallo～${ADDRESS}你好呀` },
    emo: { pitch: 26, ratePct: 12, volumePct: 12, tail: '～' } },
}

/**
 * 授权提醒的**固定念白**：这几句会在启动后预热成 mp3，开口时才没有合成延迟。
 * 气泡里仍然写工具名/原因（信息全），但嘴里念的是这些定长句子。
 */
export const PREWARM_LINES = {
  get approval() { return `${ADDRESS}，有个授权要你点` },
  get approvalRepeat() { return `${ADDRESS}，授权还没点呢` },
  get approvalUrgent() { return `${ADDRESS}！卡住了，等你点授权` },
  get question() { return `${ADDRESS}，有个问题要你回答` },
  get questionRepeat() { return `${ADDRESS}，那个问题还没答呢` },
  get questionUrgent() { return `${ADDRESS}！真的要你回一下才行` },
}

/** 授权提醒的「急」现在只剩语气词：音高/语速/音量三项已不参与合成（见 voiceArgs），
 *  这里的数值只为兼容旧调用点保留，真正生效的是句尾那个「！」。 */
export const URGENT_EMO = { pitch: 14, ratePct: 12, volumePct: 15, tail: '！' }

const text = (v) => [{ type: 'text', text: String(v) }]

/** 提醒日志涨到这个大小就轮转一份 `.1`：排查要看的是最近几百行，不是半年前的。 */
const REMINDER_LOG_MAX_BYTES = 1024 * 1024
let reminderLogWrites = 0

/** 往提醒日志里记一行（排查"没提醒"用；写失败不影响运行）。 */
function logReminder(line) {
  try {
    mkdirSync(dirname(REMINDER_LOG), { recursive: true })
    reminderLogWrites += 1
    if (reminderLogWrites % 100 === 0) {
      try {
        if (statSync(REMINDER_LOG).size > REMINDER_LOG_MAX_BYTES) renameSync(REMINDER_LOG, REMINDER_LOG + '.1')
      } catch { /* 文件不在或挪不动都不影响这一行 */ }
    }
    appendFileSync(REMINDER_LOG, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch { /* ignore */ }
}

/**
 * 从完整回复里摘一句"能念出口"的话，用来做完成播报。
 *
 * 之前用的是 firstSentence()，但那个是给气泡短标题用的：它不洗 markdown，
 * 于是会把「**1. 结果不再只显示前 30 条** - …」这种直接念出来，还要在 36 字处硬切加省略号——
 * 听起来就是"话说一半"（作者反馈的"播报不全"）。
 *
 * 现在：先洗掉代码块/链接/markdown 记号 → 跳过明显的标题/列表/表格行 → 取第一句 →
 * 超长时退到最近的标点处收尾，**不加省略号**（TTS 会把「…」读成停顿，更像卡住）。
 */
export function announceSummary(raw, max = 32) {
  let s = String(raw ?? '')
  s = s.replace(/```[\s\S]*?```/g, '\n')
  s = s.replace(/`([^`]*)`/g, '$1')
  s = s.replace(/!\[[^\]]*]\([^)]*\)/g, ' ')
  s = s.replace(/\[([^\]]*)]\([^)]*\)/g, '$1')
  s = s.replace(/https?:\/\/\S+/g, ' ')
  s = s.replace(/[*_~|]+/g, '')
  s = s.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '')
  // 逐行看：跳过标题/表格/项目符号，挑第一行像人话的当摘要来源
  const lines = s.split(/\r?\n/).map((l) => l.replace(/^\s*(?:[-+•]|\d+[.、)）]|#{1,6})\s*/, '').trim()).filter(Boolean)
  const prose = lines.find((l) => {
    const n = Array.from(l).length
    return n >= 6 && !/^[#>|]/.test(l) && !/^[-\d]/.test(l)
  }) ?? lines[0] ?? ''
  if (!prose) return ''
  const sentence = (prose.split(/(?<=[。！？!?；;])/)[0] ?? prose).trim()
  if (Array.from(sentence).length <= max) {
    const short = sentence.replace(/[，、：；,;:]+$/, '').trim()
    return Array.from(short).length >= 2 ? short : ''
  }
  const clamped = clampToClause(sentence, max)
  // 太短就没意义（比如整段只剩一个"一"），交给调用方只念"搞定啦"
  return Array.from(clamped).length >= 5 ? clamped : ''
}

/** 截到 max 字以内：优先在句末标点收尾，其次逗号，最后硬截并去掉半截引号。不加省略号。 */
function clampToClause(text, max) {
  const chars = Array.from(text)
  if (chars.length <= max) return text.trim().replace(/[，、：；,;:]+$/, '')
  const limit = Math.min(chars.length, max)
  const enders = /[。！？!?；;：:]/
  const commas = /[，、,]/
  let cutEnd = -1
  let cutComma = -1
  for (let i = 0; i < limit; i += 1) {
    if (enders.test(chars[i])) cutEnd = i
    else if (commas.test(chars[i])) cutComma = i
  }
  let keep
  if (cutEnd >= 5) keep = chars.slice(0, cutEnd + 1).join('')
  else if (cutComma >= Math.floor(max * 0.4)) keep = chars.slice(0, cutComma).join('')
  else keep = chars.slice(0, max).join('')
  // 切在引文中间（左引号比右引号多）就把整段引文去掉
  const opens = (keep.match(/[“「『]/g) ?? []).length
  const closes = (keep.match(/[”」』]/g) ?? []).length
  if (opens > closes) {
    const at = Math.max(keep.lastIndexOf('“'), keep.lastIndexOf('「'), keep.lastIndexOf('『'))
    if (at > 0) keep = keep.slice(0, at)
  }
  return keep.trim().replace(/[，、：；,;:]+$/, '')
}

/**
 * 从待办列表里挑出"该念了"的条目（纯函数，方便单测）。
 * 规则：没做完 + 有到期时间 + 已到点 + 这条**期限**还没念过。
 * 标记只用 dueAt：她自己的待办循环会一直推进 lastRemindedAt（逾期后每 30 分钟一轮），
 * 拿它当标记会让同一件事每半小时被念一遍；改成「一个期限念一次」，改期限才会重新念。
 */
export function selectDueTodos(list, voiced, now = Date.now()) {
  const out = []
  for (const t of Array.isArray(list) ? list : []) {
    if (!t || t.done || typeof t.text !== 'string' || !t.text.trim()) continue
    const due = typeof t.dueAt === 'number' ? t.dueAt : null
    if (due === null || due > now) continue
    const stamp = String(due)
    if (voiced && voiced[t.id] === stamp) continue
    out.push({ id: t.id, text: t.text.trim(), stamp })
  }
  return out
}

/**
 * 中文数字（够 0~99 用）。认不出来返回 NaN。
 */
function cnNumber(raw) {
  const s = String(raw ?? '').trim()
  if (s === '') return Number.NaN
  if (/^\d+$/.test(s)) return Number(s)
  const DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  if (s === '半') return 0.5
  if (s === '十') return 10
  if (s.length === 1) return DIGIT[s] ?? Number.NaN
  const m = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(s)
  if (m) return (m[1] ? DIGIT[m[1]] : 1) * 10 + (m[2] ? DIGIT[m[2]] : 0)
  return Number.NaN
}

/** 去掉时间短语后剩下的正文：清掉「提醒我/记得/一下」这些壳子。 */
function cleanRemindSubject(raw) {
  let s = String(raw ?? '').replace(/\s+/g, ' ').trim()
  for (let i = 0; i < 4; i += 1) {
    const before = s
    s = s.replace(/^[\s，,。.!！、；;：:]+/, '')
    s = s.replace(/^(到时候|到点|时候|然后|顺便|帮我|麻烦你?|请你?|给我)/, '')
    s = s.replace(/^(提醒我|提醒|叫我|喊我|记得|别忘(了)?|要|去|该)/, '')
    if (s === before) break
  }
  s = s.replace(/[\s，,。.!！、；;：:]+$/, '')
  return s.trim()
}

/**
 * 从一句中文里认出「N 分钟/小时/明天几点 提醒我做某事」。
 *
 * 只做保守解析：必须带提醒/叫我/喊我这类意图词，且不是「我提醒他」这种反向说法；
 * 认不出时间或正文就返回 null（宁可不设，也别设错）。纯函数，时间基准由调用方给。
 *
 * @param raw - 用户说的一句话。
 * @param now - 基准时刻（毫秒）；"明天 9 点" 按它算日历。
 * @returns {{ dueAt: number, subject: string, seconds: number } | null}
 */
export function parseReminderIntent(raw, now = Date.now()) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (!s || s.length > 120) return null
  if (!/(提醒|叫我|喊我|别忘|记着)/.test(s)) return null
  // 反向说法（我提醒他/她）不是让宠物记的
  if (/^我?(要|会|想)?(提醒|叫|喊)(你|他|她)/.test(s)) return null
  if (/(提醒|叫|喊)(他|她)/.test(s)) return null

  const UNIT = { 秒: 1, 分钟: 60, 分: 60, 小时: 3600, 钟头: 3600, 天: 86400 }
  // 「1 分钟/半小时/两小时/3 天」+ 后
  const rel = /(半|\d+|[一二两三四五六七八九十]+)\s*(?:个)?\s*(秒|分钟|分|小时|钟头|天)\s*(?:之|以)?后/.exec(s)
  if (rel) {
    const n = cnNumber(rel[1])
    const unit = UNIT[rel[2]]
    if (!Number.isFinite(n) || !unit || n <= 0) return null
    const seconds = Math.round(n * unit)
    if (seconds < 5 || seconds > 86400 * 7) return null
    const subject = cleanRemindSubject(s.slice(0, rel.index) + ' ' + s.slice(rel.index + rel[0].length))
    if (!subject) return null
    return { dueAt: now + seconds * 1000, subject, seconds }
  }

  // 「明天 9 点（半）」「今天 21:30 」
  const clock = /(今天|明天|后天)?\s*(\d{1,2}|[一二两三四五六七八九十]+)\s*[点:：]\s*(半|\d{1,2}|[一二两三四五六七八九十]+)?\s*分?/.exec(s)
  if (clock) {
    const hour = cnNumber(clock[2])
    if (!Number.isFinite(hour) || hour < 0 || hour > 24) return null
    let minute = 0
    if (clock[3] !== undefined) {
      const mm = clock[3] === '半' ? 30 : cnNumber(clock[3])
      if (!Number.isFinite(mm) || mm < 0 || mm > 59) return null
      minute = mm
    }
    const base = new Date(now)
    const dayShift = clock[1] === '明天' ? 1 : clock[1] === '后天' ? 2 : 0
    const target = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayShift, Math.min(hour, 23), minute, 0, 0)
    // 没说「明天」又说的是已经过去的钟点，按明天算
    if (dayShift === 0 && target.getTime() <= now) target.setDate(target.getDate() + 1)
    const subject = cleanRemindSubject(s.slice(0, clock.index) + ' ' + s.slice(clock.index + clock[0].length))
    if (!subject) return null
    return { dueAt: target.getTime(), subject, seconds: Math.round((target.getTime() - now) / 1000) }
  }
  return null
}

function origin(ctx) {
  const ws = ctx.webServer
  if (!ws) throw new Error('webServer 服务未就绪')
  const base = typeof ws.getOrigin === 'function'
    ? ws.getOrigin()
    : `http://127.0.0.1:${ws.port}`
  if (!base) throw new Error('拿不到 webServer 地址')
  return base + ROUTE
}

async function call(ctx, path, init = {}) {
  const url = origin(ctx) + path
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) })
  const raw = await res.text()
  let parsed = raw
  try { parsed = JSON.parse(raw) } catch { /* keep raw */ }
  if (!res.ok) {
    const msg = typeof parsed === 'string'
      ? parsed
      : (parsed?.message ?? parsed?.error ?? raw)
    throw new Error(`dsh-pet ${res.status}: ${msg}`)
  }
  if (parsed && typeof parsed === 'object' && parsed.ok === false) {
    throw new Error(`dsh-pet 拒绝：${parsed.reason ?? 'unknown'}${parsed.message ? ' — ' + parsed.message : ''}`)
  }
  return parsed
}

const postJson = (ctx, path, body) => call(ctx, path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body ?? {}),
})

async function petIds(ctx) {
  try {
    const s = await call(ctx, '/state')
    const ids = Object.keys(s?.pets ?? {})
    return ids.length ? ids : ['main']
  } catch {
    return ['main']
  }
}

async function resolvePet(ctx, wanted) {
  if (wanted) return wanted
  const ids = await petIds(ctx)
  return ids[0]
}

const qs = (pet) => `?pet=${encodeURIComponent(pet)}&surface=${SURFACE}`

function cnyTotal(balance) {
  const wallets = balance?.data?.wallets
  if (!Array.isArray(wallets) || wallets.length === 0) return null
  const w = wallets.find((x) => x.currency === 'CNY') ?? wallets[0]
  const n = Number(w.total)
  return Number.isFinite(n) ? n : null
}

/** 从一段文本里取第一句（给人看的短摘要）。 */
function firstSentence(raw, max = 40) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  const cut = s.split(/(?<=[。！？!?；;…\n])/).find((part) => part.trim().length > 0) ?? s
  const head = cut.replace(/^[#>*\-\s]+/, '').trim()
  const chars = Array.from(head)
  return chars.length > max ? chars.slice(0, max).join('') + '…' : head
}

/** 把一段时长写成人话：45秒 / 20分钟 / 1小时20分。 */
function spanText(ms) {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec}秒`
  const min = Math.round(sec / 60)
  if (min < 60) return `${min}分钟`
  const hour = Math.floor(min / 60)
  const rest = min % 60
  return rest ? `${hour}小时${rest}分` : `${hour}小时`
}

/** 本地时钟 HH:MM：回执里写「几点」比只写「还有多久」好认。 */
function clockText(ms) {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 朗读前的清洗：去掉代码块、链接、markdown 记号和 emoji，只留能念出来的话。 */
function ttsClean(raw, max = 160) {
  let s = String(raw ?? '')
  s = s.replace(/```[\s\S]*?```/g, ' ')
  s = s.replace(/`([^`]*)`/g, '$1')
  s = s.replace(/!\[[^\]]*]\([^)]*\)/g, ' ')
  s = s.replace(/\[([^\]]*)]\([^)]*\)/g, '$1')
  s = s.replace(/https?:\/\/\S+/g, ' ')
  s = s.replace(/[*_~#>|]+/g, ' ')
  s = s.replace(/^\s*[-+•]\s*/gm, '')
  s = s.replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu, '')
  s = s.replace(/\s+/g, ' ').trim()
  const chars = Array.from(s)
  return chars.length > max ? chars.slice(0, max).join('') + '…' : s
}

export function apply(ctx) {
  const cfg = {
    // 'off' 不播报 / 'error' 只播出错 / 'smart' 长任务完成 + 出错（默认）/ 'all' 每轮完成都播
    announceMode: 'smart',
    longTaskSec: 45,
    balanceThreshold: 5,
    // 授权/提问提醒：作者不在电脑前时，这条比任何播报都重要，所以独立开关、不受 announceMode 影响
    approvalReminder: true,
    approvalRepeatSec: 90,      // 没点之前每 90 秒再喊一次
    approvalMaxRepeats: 4,      // 最多喊 4 次（含第一次），之后安静
    // 提醒的念白语气：true = 急调（提音高/语速/音量 + 「！」，0.6.5 起的效果，作者要的就是这个）
    //                  false = 平调（原音色，像叫你一声）
    urgentReminder: true,
    // 提问（ask_user_question）的提醒节奏：默认只喊一次、会出声。
    // 作者作答时被重复打断最烦，所以提问**不跟着授权那套 90 秒×4**。
    questionRepeat: false,   // true = 让提问也按 approvalRepeatSec/approvalMaxRepeats 重复
    questionVoice: true,     // false = 提问只冒气泡、不出声（最不打断思路）
    // 记忆库：从她的聊天记录里抽事实卡 → 遗忘曲线 → 检索后注入她的提示词
    memoryEnabled: true,
    memoryLastTs: 0,         // 已处理到哪条聊天（毫秒时间戳）
    memoryBasePersona: '',   // 人设底稿（注入记忆时用它 + 【你还记得】块）
    // 待办到点也念出来（dsh-pet 自己的待办提醒只冒泡、60 秒一跳、文案截断，所以这里补语音）
    todoVoice: true,
    todoVoiced: {},          // id → 已念过的期限（dueAt），一个期限只念一次，防重复念
    // 定时提醒的语音总开关（pet_remind 建的那些待办）：关掉只是不念，待办仍留在面板里
    remindVoice: true,
    remindIds: {},           // id → dueAt：哪些待办是「提醒」，念完就撤（她自己的待办不动）
    chatRemindLastTs: 0,     // 从她的聊天里认提醒，处理到哪一条了
    voice: true,
    edgeVoice: 'zh-CN-XiaoyiNeural',
    pythonPath: '',                       // 指定带 edge_tts 的 python（留空=自动探测）
    address: '主人',                      // 念白里怎么称呼用户
    voicePitch: 0,                        // 音高偏移（Hz），-50 ~ 50；+8 左右是偏萌的口味
    voiceRate: 0,
    voiceStyle: 'single',                 // 迁移标记：'single' = 已经按「一个声音」校准过，别再自动抬音高
    lastNotifyCounter: null,
    lastBalanceAlertAt: 0,
  }

  const PERSIST_KEYS = [
    'announceMode', 'longTaskSec', 'balanceThreshold',
    'approvalReminder', 'approvalRepeatSec', 'approvalMaxRepeats', 'urgentReminder',
    'questionRepeat', 'questionVoice',
    'todoVoice', 'todoVoiced', 'remindVoice', 'remindIds', 'chatRemindLastTs',
    'memoryEnabled', 'memoryLastTs', 'memoryBasePersona',
    'voice', 'edgeVoice', 'voicePitch', 'voiceRate', 'voiceStyle', 'address', 'pythonPath',
  ]

  function loadPersisted() {
    try {
      const raw = readFileSync(SETTINGS_PATH, 'utf8')
      const saved = JSON.parse(raw)
      // 0.5.x 的配置文件没有 longTaskSec 键：说明它是在「只有 off/error/all」那版写的，
      // 那版默认 error。0.6.0 起默认改成 smart（长任务完成 + 出错），这里一次性迁移过去，
      // 之后用户自己的选择（含特意改回 error）就会正常保留。
      const legacy = Boolean(saved) && saved.longTaskSec === undefined
      for (const k of PERSIST_KEYS) {
        if (saved && saved[k] !== undefined && saved[k] !== null) cfg[k] = saved[k]
      }
      if (legacy && cfg.announceMode === 'error') {
        cfg.announceMode = 'smart'
        savePersisted()
      }
      // 2026-11-10 迁移：作者要求「她只能有一个声音」，音高一刀切到 +8Hz。
      // 老配置里存着 voicePitch: 0（以前靠情绪变调撑音色），第一次加载时抬到 8 并打上标记；
      // 之后作者用 pet_voice 特意改的值（含改回 0）都照原样保留，不会反复被抬回去。
      if (saved && saved.voiceStyle !== 'single') {
        cfg.voicePitch = 8
        cfg.voiceStyle = 'single'
        savePersisted()
      }
    } catch { /* 没有配置文件就用默认 */ }
  }

  function savePersisted() {
    try {
      mkdirSync(dirname(SETTINGS_PATH), { recursive: true })
      const out = {}
      for (const k of PERSIST_KEYS) out[k] = cfg[k]
      writeFileSync(SETTINGS_PATH, JSON.stringify(out, null, 2), 'utf8')
    } catch { /* 写失败不影响运行 */ }
  }

  /** 把 cfg.address 同步到模块级的 ADDRESS（PREWARM_LINES / MOODS 用），空值回落到「主人」。 */
  function applyAddress() {
    const a = typeof cfg.address === 'string' ? cfg.address.trim() : ''
    ADDRESS = a || '主人'
  }

  loadPersisted()
  applyAddress()

  // ---------- Python / TTS ----------
  /**
   * 找带 edge_tts 的 python。找不到就只冒泡不出声——没有第二个音色可以退。
   * 顺序：环境变量 → settings.pythonPath → DSH 自带的 python → PATH 里的 python/py。
   *
   * DSH 自带的那个不能靠某个环境变量猜（宿主的 env 里不一定有 DSH_NODE_EXECUTABLE），
   * 所以从「当前进程自己的可执行文件」往上逐层找，三种布局都试：
   *   <安装目录>\resources\runtime\primary-runtime\dependencies\python\python.exe
   *   <...>\runtime\primary-runtime\dependencies\python\python.exe
   *   <...>\dependencies\python\python.exe
   * 这样换机器、换 DSH 安装位置都不写死盘符。
   */
  function findDshPython(startFile) {
    let dir = startFile ? dirname(startFile) : null
    for (let i = 0; i < 7 && dir; i += 1) {
      for (const rel of [
        ['resources', 'runtime', 'primary-runtime', 'dependencies', 'python', 'python.exe'],
        ['runtime', 'primary-runtime', 'dependencies', 'python', 'python.exe'],
        ['python', 'python.exe'],
      ]) {
        const p = join(dir, ...rel)
        if (existsSync(p)) return p
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return null
  }
  const dshPython = findDshPython(process.env.DSH_NODE_EXECUTABLE) || findDshPython(process.execPath)
  /** 候选列表每次现算，这样 pet_voice(python=...) 改完不用重启就能重新探测。 */
  const pythonCandidates = () => [
    process.env.DSH_PET_PYTHON,
    cfg.pythonPath,
    dshPython,
    'python',
    'py',
  ].filter(Boolean)
  let pyPath
  let pyProbed = false

  function runCmd(cmd, args, timeoutMs = 30000) {
    return new Promise((resolve) => {
      let done = false
      const finish = (code) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(code)
      }
      const child = spawn(cmd, args, { windowsHide: true, stdio: 'ignore' })
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* ignore */ }
        finish(-1)
      }, timeoutMs)
      child.on('error', () => finish(-1))
      child.on('exit', (code) => finish(code ?? -1))
    })
  }

  async function resolvePython() {
    if (pyProbed) return pyPath
    pyProbed = true
    const tried = []
    for (const cand of pythonCandidates()) {
      const code = await runCmd(cand, ['-c', 'import edge_tts'], 20000)
      if (code === 0) { pyPath = cand; logReminder(`py ok: ${cand}`); break }
      tried.push(cand)
    }
    if (!pyPath) logReminder(`py none（试过：${tried.join(' | ')}）`)
    return pyPath
  }

  const rateArg = (pct) => {
    const v = Math.round(pct)
    return (v >= 0 ? '+' : '') + v + '%'
  }

  const pitchArg = (hz) => {
    const v = Math.round(hz)
    return (v >= 0 ? '+' : '') + v + 'Hz'
  }

  const volumeArg = (pct) => {
    const v = Math.round(pct)
    return (v >= 0 ? '+' : '') + v + '%'
  }

  /**
   * 念白参数：作者 2026-11-10 定的规矩 ——「她只能有一个声音」。
   *
   * 以前是「全局设置 + 情绪偏移」叠加：14 种情绪在 ±26~34Hz、±28% 语速之间跳，
   * 同一个晓伊听起来像好几个人（作者听完 A/B 直接否了 2/3/4 三条）。
   * 现在音高/语速/音量**只认全局设置**（默认 voicePitch = +8Hz 的微萌音），
   * 情绪不再碰这三项，只保留念白文本上的语气词（尾缀「～」「……」「！」），
   * 所以音色始终是同一个人。
   *
   * rateBoost 是给「播报类」留的唯一例外：完成/出错/截断/待办这几句是信息播报，
   * 作者 2026-11-10 反馈「那句感觉有些慢」，所以固定 +8% 语速，比提醒快一点。音高原样不动。
   */
  function voiceArgs(rateBoost = 0) {
    return {
      pitch: Math.max(-50, Math.min(50, Math.round(cfg.voicePitch))),
      ratePct: Math.max(-90, Math.min(100, Math.round(cfg.voiceRate * 10 + rateBoost))),
      volumePct: 0,
    }
  }

  /** 只改「念出来的」文本：加语气词/拖长音/加重标点。气泡里显示的仍是原文。 */
  function applyEmoText(clean, emo) {
    if (!clean || !emo) return clean
    let s = clean
    if (emo.prefix) s = emo.prefix + s
    if (emo.tail) {
      // 已经有句末标点就替换掉，避免出现「！！？？」
      s = s.replace(/[。！？!?…~～]+$/u, '')
      s = s + emo.tail
    }
    if (emo.elongate) {
      // 把句末的语气拖长：好困哦 → 好困哦～～
      s = s.replace(/([\u4e00-\u9fa5])([！？!?～~]*)$/u, '$1$2' + emo.elongate)
    }
    return s
  }

  /** 这句话对应的缓存文件（音色 / 音高 / 语速 / 音量 / 文本任一不同就是另一条）。 */
  function cachePathFor(clean, rateBoost = 0) {
    const args = voiceArgs(rateBoost)
    const key = createHash('sha1')
      .update(`${cfg.edgeVoice}|${args.pitch}|${args.ratePct}|${args.volumePct}|${clean}`)
      .digest('hex')
    return join(TTS_CACHE_DIR, key + '.mp3')
  }

  /** 常驻播放器：只起一次，之后每句话只是往它 stdin 写一行路径（省掉 ~0.7s 启动+编译）。 */
  let playerProc = null

  function ensurePlayer() {
    if (playerProc && playerProc.exitCode === null && !playerProc.killed) return playerProc
    try {
      const child = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
        '-File', PLAYER_SCRIPT,
      ], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
      child.on('exit', () => { if (playerProc === child) playerProc = null })
      child.on('error', () => { if (playerProc === child) playerProc = null })
      child.unref()
      if (child.stdin) child.stdin.on('error', () => { /* EPIPE：下次 ensurePlayer 会重建 */ })
      playerProc = child
      return child
    } catch {
      playerProc = null
      return null
    }
  }

  function stopPlayer() {
    const p = playerProc
    playerProc = null
    if (!p) return
    try { p.stdin?.end('__quit__\n') } catch { /* ignore */ }
    try { p.kill() } catch { /* ignore */ }
  }

  /** 播一个 mp3 文件：优先塞给常驻播放器，失败了退回一次性 play.ps1。 */
  function playMp3(file) {
    const player = ensurePlayer()
    if (player && player.stdin && player.stdin.writable) {
      try {
        player.stdin.write(file + '\n')
        return true
      } catch { /* 管道断了就往下走 */ }
    }
    try {
      const child = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass',
        '-File', PLAY_SCRIPT, file,
      ], { stdio: 'ignore', windowsHide: true })
      child.unref()
      return true
    } catch {
      return false
    }
  }

  /** 合成到指定文件；成功返回 true。不负责播放（预热与正常朗读共用）。 */
  async function synthEdgeTo(clean, dest, rateBoost = 0) {
    const py = await resolvePython()
    if (!py) return false
    const args = voiceArgs(rateBoost)
    // 用 --rate=... 这种「等号形式」：负值（如 -26Hz）当独立参数传会被 argparse 当成选项，直接报错
    const code = await runCmd(py, [
      '-m', 'edge_tts',
      '--voice', cfg.edgeVoice,
      '--text', clean,
      '--write-media', dest,
      `--rate=${rateArg(args.ratePct)}`,
      `--pitch=${pitchArg(args.pitch)}`,
      `--volume=${volumeArg(args.volumePct)}`,
    ], 60000)
    if (code !== 0) return false
    try { return statSync(dest).size > 0 } catch { return false }
  }

  /** 只合成、不播放：把音频塞进缓存（预热与「预判播报」共用）。 */
  async function fillCache(clean, rateBoost = 0) {
    if (!clean || !cfg.voice) return false
    if (process.env.DSH_PET_MUTE === '1') return false   // 联调/自测：不合成
    const cached = cachePathFor(clean, rateBoost)
    try {
      if (existsSync(cached) && statSync(cached).size > 0) return true
    } catch { /* 缓存坏了就当没有 */ }
    const tmp = join(tmpdir(), `dsh-pet-warm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.mp3`)
    try {
      const ok = await synthEdgeTo(clean, tmp, rateBoost)
      if (!ok) return false
      try {
        mkdirSync(TTS_CACHE_DIR, { recursive: true })
        renameSync(tmp, cached)
      } catch { /* 挪不进去就算了，真播时再合成 */ }
      return true
    } finally {
      try { unlink(tmp, () => {}) } catch { /* ignore */ }
    }
  }

  /**
   * 唯一的朗读路径：edge-tts 合成 mp3，再交给常驻播放器。
   *
   * 只有一副嗓子，所以合成失败**不换音色**：先重试一次，仍失败就安静
   * （气泡照样显示）。宁可她不出声，也不要突然变成另一个人的声音。
   */
  async function speakEdge(clean, opts = {}) {
    const rateBoost = Number(opts.rateBoost) || 0
    const cached = cachePathFor(clean, rateBoost)
    try {
      if (existsSync(cached) && statSync(cached).size > 0) {
        logReminder('tts cache-hit')
        playMp3(cached)
        markSpeechPlayed(cached)
        return
      }
    } catch { /* 缓存坏了就当没有 */ }

    const synthAt = Date.now()
    const tmp = join(tmpdir(), `dsh-pet-tts-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.mp3`)
    let ok = await synthEdgeTo(clean, tmp, rateBoost)
    if (!ok) {
      logReminder('tts synth failed → retry')
      ok = await synthEdgeTo(clean, tmp, rateBoost)
    }
    if (!ok) {
      logReminder('tts synth gave up → 只冒泡不出声')
      return
    }
    logReminder(`tts synth ${Date.now() - synthAt}ms`)

    // 挪进缓存再播（同一块盘上是原子 rename；跨盘失败就直接播临时文件）
    let target = tmp
    try {
      mkdirSync(TTS_CACHE_DIR, { recursive: true })
      renameSync(tmp, cached)
      target = cached
    } catch { /* 留在 tmp */ }

    if (!playMp3(target)) return
    markSpeechPlayed(target)
    if (target !== cached) {
      setTimeout(() => { try { unlink(tmp, () => {}) } catch { /* ignore */ } }, 30000).unref?.()
    }
  }

  /** 这一声大概什么时候说完（按 48kbps 定码率估时长）：撤气泡要等它，别在句子中间消失。 */
  function markSpeechPlayed(file) {
    try {
      const bytes = statSync(file).size
      const ms = Math.round((bytes * 8 / 48000) * 1000) + 250
      speechBusyUntil = Math.max(speechBusyUntil, Date.now() + ms)
    } catch { /* 估不出来就算了 */ }
  }

  /** 朗读队列：一句接一句，不叠音。 */
  const speechQueue = []
  let speechBusy = false
  /** 这一声大概播到什么时候（ms 时间戳）：撤气泡要等它说完。 */
  let speechBusyUntil = 0

  async function drainSpeech() {
    if (speechBusy) return
    speechBusy = true
    try {
      while (speechQueue.length > 0) {
        const job = speechQueue.shift()
        try { await job() } catch { /* 一句失败不影响后面 */ }
      }
    } finally {
      speechBusy = false
    }
  }

  function speak(msg, max = 160, emo = null, opts = {}) {
    if (!cfg.voice) return
    if (process.env.DSH_PET_MUTE === '1') return   // 联调/自测用：只出气泡不出声
    const base = ttsClean(msg, max)
    if (!base) return
    // 情绪只改「念出来的文本语气」（尾缀/拖长），不改音高语速音量 —— 见 voiceArgs()
    const clean = applyEmoText(base, emo)
    speechQueue.push(() => speakQueued(clean, opts))
    void drainSpeech()
  }

  /**
   * 排队执行一次朗读。
   *
   * 只有 edge 一条路：没装 python / 没装 edge_tts 就只出气泡不出声。
   * 日志里留一行原因，免得「她怎么不说话了」无从查起。
   */
  async function speakQueued(clean, opts = {}) {
    if (!(await resolvePython())) {
      logReminder('tts no python → 只冒泡')
      return
    }
    await speakEdge(clean, opts)
  }

  // ---------- 语音预热 ----------
  // 授权提醒是"必须马上听见"的话，但 edge-tts 合成一次要 ~2 秒（python 启动 + 联网）。
  // 所以启动后把这几个固定念白先合成好放进缓存：真用到时只走"读文件 + 播放"（~0.4 秒）。
  /** 缓存超过 300 条就按最旧的删掉一部分（播报摘要这类天天变，不能无限长）。 */
  function pruneTtsCache(maxFiles = 300) {
    try {
      const files = readdirSync(TTS_CACHE_DIR).filter((f) => f.endsWith('.mp3'))
      if (files.length <= maxFiles) return
      const entries = files.map((f) => {
        const p = join(TTS_CACHE_DIR, f)
        let t = 0
        try { t = statSync(p).mtimeMs } catch { /* ignore */ }
        return { p, t }
      }).sort((a, b) => a.t - b.t)
      for (const e of entries.slice(0, entries.length - maxFiles)) {
        try { unlinkSync(e.p) } catch { /* ignore */ }
      }
    } catch { /* 缓存目录不存在等：不管 */ }
  }

  function prewarmVoice() {
    if (!cfg.voice) return
    const timer = setTimeout(() => {
      void (async () => {
        pruneTtsCache()
        // 音色现在只有一个调子（voiceArgs 不随情绪变），这里预热两种**文本**：
        // 带「！」的急调用句（urgentReminder=true 时真的会念它）和不带的那版。
        for (const emo of [null, URGENT_EMO]) {
          for (const line of Object.values(PREWARM_LINES)) {
            try {
              // 必须和 speak() 走同一套清洗 + 同一套情绪变换，否则缓存键对不上
              const clean = applyEmoText(ttsClean(line), emo)
              if (!clean) continue
              await fillCache(clean)
            } catch { /* 预热失败无所谓，真用到时再合成 */ }
          }
        }
      })()
    }, 5000)
    if (typeof timer.unref === 'function') timer.unref()
  }

  prewarmVoice()

  // 启动 8 秒后先把现有聊天吞进记忆库（之后靠轮询增量）
  ctx.effect(() => {
    const timer = setTimeout(() => {
      try {
        loadMemoryCards()
        const added = ingestChatters()
        if (added > 0 || memoryCards.length > 0) rebuildPersonaPrompt()
      } catch (e) {
        logReminder('memory boot failed: ' + String(e?.message ?? e))
      }
    }, 8000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearTimeout(timer)
  }, 'dsh-pet-bridge: memory boot')

  // 插件卸载/重载时把常驻播放器收掉，别留孤儿进程
  ctx.effect(() => () => stopPlayer(), 'dsh-pet-bridge: player cleanup')

  // ---------- 素材目录 ----------
  let catalogCache = { at: 0, data: null }

  /** /config 返回的是「按种类分层」的对象（{ main: {...} }）；逐层合并出动画与表情包。 */
  function readLayers(raw) {
    const layers = Object.values(raw ?? {}).filter((v) => v && typeof v === 'object' && !Array.isArray(v))
    const merged = { animations: null, memes: {}, pets: [] }
    for (const layer of layers) {
      if (!merged.animations && layer.animations && typeof layer.animations === 'object') {
        merged.animations = layer.animations
      }
      if (layer.memes && typeof layer.memes === 'object') {
        Object.assign(merged.memes, layer.memes)
      }
      if (Array.isArray(layer.pets) && merged.pets.length === 0) merged.pets = layer.pets
    }
    return merged
  }

  async function loadCatalog(force = false) {
    if (!force && catalogCache.data && Date.now() - catalogCache.at < CATALOG_TTL_MS) {
      return catalogCache.data
    }
    const raw = await call(ctx, '/config')
    const { animations, memes, pets } = readLayers(raw)
    const a = animations ?? {}
    const groups = []
    const push = (label, names) => {
      const list = (names ?? []).filter((n) => typeof n === 'string' && n)
      if (list.length) groups.push({ label, names: list })
    }
    push('待机', a.idle)
    push('转向', a.turn)
    push('拖拽', a.drag)
    push('点击回应', a.clicks)
    push('移动', (a.moves?.actions ?? []).map((m) => m?.name).filter(Boolean))
    for (const c of a.categories ?? []) push(`分类·${c?.id ?? '?'}`, c?.actions)
    for (const [name, slots] of Object.entries(a.events ?? {})) {
      const list = []
      for (const slot of Array.isArray(slots) ? slots : [slots]) {
        if (Array.isArray(slot)) list.push(slot.join('|'))
        else if (typeof slot === 'string') list.push(slot)
      }
      push(`事件·${name}`, list)
    }
    const sleepSets = Array.isArray(a.sleep) ? a.sleep : []
    const sleepNames = sleepSets.flatMap((s) => [...(s?.start ?? []), ...(s?.loop ?? []), ...(s?.end ?? [])])
    push('睡觉', sleepNames)

    const anims = new Set()
    for (const g of groups) {
      for (const n of g.names) {
        for (const part of n.split('|')) anims.add(part)
      }
    }
    const data = {
      groups,
      anims,
      memes: memes ?? {},
      pets: pets.map((p) => ({ id: p?.id ?? '', name: p?.name ?? '', size: p?.size ?? 0, display: p?.display ?? '' })),
    }
    catalogCache = { at: Date.now(), data }
    return data
  }

  async function tryCatalog() {
    try { return await loadCatalog() } catch { return null }
  }

  // ---------- 基础动作 ----------
  async function say(msg, opts = {}) {
    const pet = opts.pet && opts.pet.length ? opts.pet : await resolvePet(ctx)
    const body = { text: msg }
    if (typeof opts.duration === 'number') body.duration = opts.duration
    if (opts.anim) body.anim = opts.anim
    if (opts.image) body.image = opts.image
    if (opts.url) body.url = opts.url
    await postJson(ctx, '/broadcast' + qs(pet), body)
    if (opts.voice !== false) speak(opts.speech ?? msg, 160, opts.emo ?? null, { rateBoost: opts.rateBoost ?? 0 })
    return pet
  }

  async function isSleeping(pet) {
    try {
      const s = await call(ctx, '/state')
      return s?.pets?.[pet]?.sleep?.data?.sleeping === true
    } catch {
      return false
    }
  }

  /**
   * 「一定要让作者看到/听到」的那种话：她睡着也把她叫醒再说。
   * 只给授权提醒用 —— 平时的话不该为了播报把睡着的宠物喊起来。
   */
  async function notifyLoud(msg, opts = {}) {
    const options = { duration: 15000, ...opts }
    try {
      await say(msg, options)
      return true
    } catch (e) {
      logReminder('say failed: ' + String(e?.message ?? e) + ' → 尝试叫醒重试')
    }
    try {
      const pet = await resolvePet(ctx)
      await postJson(ctx, '/wake' + qs(pet), {})
      await say(msg, options)
      return true
    } catch (e) {
      logReminder('wake+say also failed: ' + String(e?.message ?? e))
      return false
    }
  }

  // ---------- 工具 ----------
  ctx.tools.register({
    name: 'pet_say',
    description: '让 dsh-pet 桌宠在头顶气泡里说一句话（可指定时长、动画、表情包配图）。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要说的话' },
        duration: { type: 'number', description: '气泡停留毫秒数，可选（默认 10 秒）' },
        anim: { type: 'string', description: '说话时播放的动画名，可选' },
        mood: { type: 'string', description: '念白情绪（开心/害羞/生气/得意/委屈/累/困/思考/庆祝/惊讶/吃/干活/摸鱼/打招呼），可选；只影响语气，不改台词' },
        meme: { type: 'string', description: '配一张表情包（名字须在目录里，见 pet_catalog），可选' },
        voice: { type: 'boolean', description: '是否朗读，默认跟随全局开关' },
        pet: { type: 'string', description: '目标桌宠 id，可选' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      const body = { text: args.text }
      if (typeof args.duration === 'number') body.duration = args.duration
      if (args.anim) body.anim = args.anim
      const pet = await resolvePet(ctx, args.pet)
      if (args.meme) {
        const cat = await tryCatalog()
        if (cat && !Object.prototype.hasOwnProperty.call(cat.memes, args.meme)) {
          throw new Error(`没有这张表情包：${args.meme}（用 pet_catalog 看清单）`)
        }
        body.image = args.meme
      }
      await postJson(ctx, '/broadcast' + qs(pet), body)
      const emo = MOODS[args.mood]?.emo ?? null
      if (args.voice !== false) speak(args.text, 160, emo)
      const extra = [
        args.meme ? `配图「${args.meme}」` : '',
        args.mood ? `语气「${args.mood}」` : '',
        cfg.voice && args.voice !== false ? '已朗读' : '',
      ].filter(Boolean).join(' · ')
      return `「${pet}」说：${args.text}${extra ? `（${extra}）` : ''}`
    },
  })

  ctx.tools.register({
    name: 'pet_anim',
    description: '让 dsh-pet 桌宠播放指定动画（按名字或素材 url）。名字从 pet_catalog 里挑。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '动画名，如“待机呼吸休闲”' },
        url: { type: 'string', description: 'webm 的 url，可选' },
        facing: { type: 'string', enum: ['left', 'right'], description: '朝向，可选' },
        pet: { type: 'string', description: '目标桌宠 id，可选' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      if (!args.name && !args.url) throw new Error('name 和 url 至少给一个')
      const pet = await resolvePet(ctx, args.pet)
      if (args.name) {
        const cat = await tryCatalog()
        if (cat && cat.anims.size > 0 && !cat.anims.has(args.name)) {
          const near = [...cat.anims].filter((n) => n.includes(args.name) || args.name.includes(n)).slice(0, 5)
          throw new Error(`没有这个动画：${args.name}${near.length ? `（像的有：${near.join('、')}）` : '（用 pet_catalog 看清单）'}`)
        }
      }
      const body = {}
      if (args.name) body.name = args.name
      if (args.url) body.url = args.url
      if (args.facing) body.facing = args.facing
      const r = await postJson(ctx, '/anim' + qs(pet), body)
      return `「${pet}」正在播 ${args.name ?? args.url}（playbackId=${r?.playbackId ?? '?'}）`
    },
  })

  ctx.tools.register({
    name: 'pet_react',
    description: '让桌宠按情绪演一小段：内置 14 种情绪的动画 + 表情包 + 台词组合。情绪：' +
      Object.keys(MOODS).join(' / '),
    parameters: {
      type: 'object',
      properties: {
        mood: { type: 'string', description: '情绪名，见工具描述' },
        text: { type: 'string', description: '自定义台词，不给就用该情绪的默认台词' },
        voice: { type: 'boolean', description: '是否朗读，默认跟随全局开关' },
        pet: { type: 'string', description: '目标桌宠 id，可选' },
      },
      required: ['mood'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      const mood = String(args.mood ?? '').trim()
      const preset = MOODS[mood]
      if (!preset) throw new Error(`没有这个情绪：${mood}（可用：${Object.keys(MOODS).join(' / ')}）`)
      const pet = await resolvePet(ctx, args.pet)
      const cat = await tryCatalog()
      const line = String(args.text ?? preset.line)
      const body = { text: line, duration: 8000 }
      if (!cat || cat.anims.has(preset.anim)) body.anim = preset.anim
      if (!cat || Object.prototype.hasOwnProperty.call(cat.memes, preset.meme)) body.image = preset.meme
      await postJson(ctx, '/broadcast' + qs(pet), body)
      if (args.voice !== false) speak(line, 160, preset.emo)
      const used = [
        body.anim ? `动画「${body.anim}」` : '',
        body.image ? `表情包「${body.image}」` : '',
      ].filter(Boolean).join(' + ')
      return `「${pet}」演了一段「${mood}」：${line}${used ? `（${used}）` : ''}`
    },
  })

  ctx.tools.register({
    name: 'pet_catalog',
    description: '查看这只桌宠能用什么：动画清单（按待机/点击/移动/分类/事件分组）、表情包及描述、宠物列表。选动画和前先查一下。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['anims', 'memes', 'pets', 'all'], description: '看哪一类，默认 anims' },
        query: { type: 'string', description: '关键词过滤，可选（如“吃”“睡觉”）' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      const kind = args.kind === 'memes' || args.kind === 'pets' || args.kind === 'all' ? args.kind : 'anims'
      const q = typeof args.query === 'string' ? args.query.trim() : ''
      const cat = await loadCatalog(true)
      const lines = []
      if (kind === 'pets' || kind === 'all') {
        lines.push('宠物：' + (cat.pets.length
          ? cat.pets.map((p) => `${p.id}（${p.name} · ${p.display} · size ${p.size}）`).join(' ， ')
          : '（没读到）'))
      }
      if (kind === 'anims' || kind === 'all') {
        lines.push(`动画：共 ${cat.anims.size} 个`)
        for (const g of cat.groups) {
          const names = q ? g.names.filter((n) => n.includes(q)) : g.names
          if (!names.length) continue
          lines.push(`[${g.label}] ${names.join(' / ')}`)
        }
        if (q) lines.push(`（已按「${q}」过滤；没结果就换个词）`)
      }
      if (kind === 'memes' || kind === 'all') {
        const entries = Object.entries(cat.memes).filter(([n, d]) => !q || String(n).includes(q) || String(d).includes(q))
        lines.push(`表情包：共 ${Object.keys(cat.memes).length} 张`)
        for (const [n, d] of entries) lines.push(`  ${n} — ${firstSentence(d, 46)}`)
        if (!entries.length) lines.push(`（没有匹配「${q}」的表情包）`)
      }
      const out = lines.join('\n')
      return out.length > 6000 ? out.slice(0, 6000) + '\n…（太长了，加 query 缩小范围）' : out
    },
  })

  ctx.tools.register({
    name: 'pet_state',
    description: '读取桌宠状态：宠物列表、工作状态、余额、最近通知、当前播报与语音设置；pose=true 再读实时位置朝向。',
    parameters: {
      type: 'object',
      properties: {
        pose: { type: 'boolean', description: 'true = 附带实时姿态（位置/朝向），默认 false' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      const s = await call(ctx, '/state')
      const pets = Object.keys(s?.pets ?? {})
      const out = {
        pets,
        workStatus: s?.sections?.workStatus?.data ?? null,
        balance: s?.sections?.balance?.data ?? null,
        notify: s?.sections?.notify?.data ?? null,
        sleeping: Object.fromEntries(pets.map((p) => [p, s?.pets?.[p]?.sleep?.data?.sleeping === true])),
        announce: cfg.announceMode,
        longTaskSec: cfg.longTaskSec,
        approvalReminder: cfg.approvalReminder !== false
          ? { enabled: true, repeatSec: cfg.approvalRepeatSec, maxRepeats: cfg.approvalMaxRepeats }
          : { enabled: false },
        // 正在催的提醒（排查"还在喊"用）：kind/count/上限
        pendingAsks: [...pendingAsk.entries()].map(([sid, p]) => ({
          sid: sid.slice(0, 8), kind: p.kind, count: p.count, maxRepeats: p.maxRepeats,
        })),
        balanceThreshold: cfg.balanceThreshold,
        voice: {
          enabled: cfg.voice,
          voice: cfg.edgeVoice,
          pitch: cfg.voicePitch,
          rate: cfg.voiceRate,
        },
      }
      if (args.pose === true) {
        try {
          const pet = pets[0] ?? 'main'
          out.pose = await call(ctx, '/pose' + qs(pet))
        } catch (e) {
          out.pose = { error: e instanceof Error ? e.message : String(e) }
        }
      }
      return JSON.stringify(out, null, 2).slice(0, 4000)
    },
  })

  ctx.tools.register({
    name: 'pet_move',
    description: '移动桌宠：给 x/y（屏幕归一化 0~1，宠物中心）摆位；或给 angle/power 把她甩出去。两种二选一。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number', description: '水平位置 0~1（左→右）' },
        y: { type: 'number', description: '垂直位置 0~1（上→下）' },
        mode: { type: 'string', enum: ['instant', 'spring', 'line'], description: 'instant 瞬移 / spring 弹一下 / line 走直线（默认 spring）' },
        duration: { type: 'number', description: 'line 模式的时长（秒），可选' },
        angle: { type: 'number', description: '甩飞角度（度，90 = 竖直向上），与 power 一起用' },
        power: { type: 'number', description: '甩飞力度，与 angle 一起用' },
        pet: { type: 'string', description: '目标桌宠 id，可选' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      const pet = await resolvePet(ctx, args.pet)
      const thrown = typeof args.angle === 'number' || typeof args.power === 'number'
      if (thrown) {
        await postJson(ctx, '/throw' + qs(pet), { angle: args.angle ?? 90, power: args.power ?? 40 })
        return `已把「${pet}」甩出去（角度 ${args.angle ?? 90} · 力度 ${args.power ?? 40}）`
      }
      if (typeof args.x !== 'number' && typeof args.y !== 'number') {
        throw new Error('要么给 x/y 摆位，要么给 angle/power 甩出去')
      }
      const body = { mode: args.mode ?? 'spring' }
      if (typeof args.x === 'number') body.x = args.x
      if (typeof args.y === 'number') body.y = args.y
      if (typeof args.duration === 'number') body.duration = args.duration
      const r = await postJson(ctx, '/position' + qs(pet), body)
      const px = typeof r?.x === 'number' ? r.x.toFixed(2) : '?'
      const py = typeof r?.y === 'number' ? r.y.toFixed(2) : '?'
      return `「${pet}」已移动到 (${px}, ${py})（${body.mode}）`
    },
  })

  ctx.tools.register({
    name: 'pet_work',
    description: '把工作状态推给桌宠（外部通道）：让她播对应档位动画并显示一句任务文案，比如 thinking + “正在翻文件”。clear=true 恢复空闲。',
    parameters: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: WORK_STATES, description: '档位：thinking / working / result / waiting / success / error' },
        task: { type: 'string', description: '任务文案（≤40 字），可选；不给就保留上一条' },
        clear: { type: 'boolean', description: 'true = 清空回到空闲' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      if (args.clear === true) {
        await call(ctx, '/work-status', { method: 'DELETE' })
        return '工作状态已清空（回到空闲）'
      }
      if (!WORK_STATES.includes(args.state)) {
        throw new Error(`state 必须是 ${WORK_STATES.join(' / ')} 之一`)
      }
      const body = { state: args.state }
      if (typeof args.task === 'string' && args.task.trim()) {
        // 宿主上限 40 个码点：在这里先截，别让用户拿到一个「格式错」的报错
        const chars = Array.from(args.task.trim())
        body.task = chars.length > 40 ? chars.slice(0, 40).join('') : args.task.trim()
      }
      const r = await postJson(ctx, '/work-status', body)
      const clipped = body.task !== undefined && body.task !== args.task.trim()
      return `工作状态 → ${WORK_STATE_LABEL[r?.state ?? args.state] ?? args.state}` +
        (r?.task ? `：${r.task}` : '') +
        (clipped ? '（文案超 40 字，已截断）' : '')
    },
  })

  ctx.tools.register({
    name: 'pet_sleep',
    description: '让桌宠睡觉（播入睡→睡循环），或用 action=wake 叫醒。睡觉期间她不理打扰类指令。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['sleep', 'wake'], description: 'sleep 睡 / wake 醒，默认 sleep' },
        pet: { type: 'string', description: '目标桌宠 id，可选' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      const pet = await resolvePet(ctx, args.pet)
      const wake = args.action === 'wake'
      const r = await postJson(ctx, (wake ? '/wake' : '/sleep') + qs(pet), {})
      if (wake) return `已叫醒「${pet}」`
      return `「${pet}」睡了（${r?.start ?? '入睡'} → ${r?.loop ?? '循环'}）${r?.changed === false ? '，本来就是睡着的' : ''}`
    },
  })

  ctx.tools.register({
    name: 'pet_clear',
    description: '收起桌宠当前正在显示的气泡（说话气泡，不动余额/工作状态气泡）。',
    parameters: {
      type: 'object',
      properties: { pet: { type: 'string', description: '目标桌宠 id，可选' } },
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      const pet = await resolvePet(ctx, args.pet)
      await postJson(ctx, '/bubble/clear' + qs(pet), {})
      return `已收起「${pet}」的气泡`
    },
  })

  ctx.tools.register({
    name: 'pet_announce',
    description: '自动播报模式：off 关闭 / error 只播出错 / smart 长任务完成+出错（默认）/ all 每轮完成都播。' +
      '另有 approval_reminder：有人要你授权或回答问题时，让她催你（默认开）。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['off', 'error', 'smart', 'all'], description: 'off / error / smart / all' },
        long_task_seconds: { type: 'number', description: 'smart 模式下「算长任务」的门槛秒数，默认 45' },
        approval_reminder: { type: 'boolean', description: '授权/提问提醒开关：默认开，不受 mode 影响' },
        approval_repeat_seconds: { type: 'number', description: '没点之前每隔多少秒催一次，默认 90' },
        approval_max_repeats: { type: 'number', description: '最多催几次，默认 4' },
        urgent_reminder: { type: 'boolean', description: '提醒念白用急调（提音高语速+叹号）：默认 true；设 false 换成平调' },
        question_repeat: { type: 'boolean', description: '提问提醒是否重复：默认 false = 只喊一次（避免打断作答）' },
        question_voice: { type: 'boolean', description: '提问提醒是否出声：默认 true；false = 只冒气泡' },
        todo_voice: { type: 'boolean', description: '待办到点是否念出来：默认 true（dsh-pet 自己的待办提醒不出声）' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      const mode = ['off', 'error', 'smart', 'all'].includes(args.mode) ? args.mode : cfg.announceMode
      cfg.announceMode = mode
      if (typeof args.long_task_seconds === 'number' && Number.isFinite(args.long_task_seconds)) {
        cfg.longTaskSec = Math.max(5, Math.min(3600, Math.round(args.long_task_seconds)))
      }
      if (typeof args.approval_reminder === 'boolean') cfg.approvalReminder = args.approval_reminder
      if (typeof args.approval_repeat_seconds === 'number' && Number.isFinite(args.approval_repeat_seconds)) {
        cfg.approvalRepeatSec = Math.max(20, Math.min(900, Math.round(args.approval_repeat_seconds)))
      }
      if (typeof args.approval_max_repeats === 'number' && Number.isFinite(args.approval_max_repeats)) {
        cfg.approvalMaxRepeats = Math.max(1, Math.min(20, Math.round(args.approval_max_repeats)))
      }
      if (typeof args.urgent_reminder === 'boolean') cfg.urgentReminder = args.urgent_reminder
      if (typeof args.question_repeat === 'boolean') cfg.questionRepeat = args.question_repeat
      if (typeof args.question_voice === 'boolean') cfg.questionVoice = args.question_voice
      if (typeof args.todo_voice === 'boolean') cfg.todoVoice = args.todo_voice
      savePersisted()
      const label = {
        off: '已关闭',
        error: '只播出错',
        smart: `长任务（≥${cfg.longTaskSec} 秒）完成 + 出错`,
        all: '每轮完成都播',
      }[mode]
      const approval = cfg.approvalReminder === false
        ? '授权提醒：已关'
        : `授权提醒：开（每 ${cfg.approvalRepeatSec} 秒催一次，最多 ${cfg.approvalMaxRepeats} 次）`
      const question = cfg.questionRepeat === true
        ? `提问提醒：跟授权同节奏${cfg.questionVoice === false ? '·静音' : ''}`
        : `提问提醒：只喊一次${cfg.questionVoice === false ? '·静音' : ''}（避免打断作答）`
      return `自动播报：${label}\n${approval}\n${question}`
    },
  })

  ctx.tools.register({
    name: 'pet_remind',
    description: '定时提醒：写进她自己的待办（todos.json），到点她自己念出来。重启 DSH 不丢，' +
      '头顶待办面板里也能看/勾/删。action=add（默认，要 after_seconds + text）/ list / cancel / off（关掉提醒语音）/ on。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'list', 'cancel', 'off', 'on'], description: 'add 新建（默认）/ list 看 / cancel 取消某条 / off 关掉提醒语音 / on 重新打开' },
        after_seconds: { type: 'number', description: '多少秒后提醒（5–86400）' },
        text: { type: 'string', description: '提醒内容；cancel 时可用它模糊匹配' },
        id: { type: 'string', description: 'cancel 时可直接给待办 id' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      const action = ['add', 'list', 'cancel', 'off', 'on'].includes(args.action) ? args.action : 'add'

      if (action === 'off' || action === 'on') {
        cfg.remindVoice = action === 'on'
        savePersisted()
        return cfg.remindVoice
          ? '提醒语音：已打开，到点她会念。'
          : '提醒语音：已关。待办还留着（面板里能看），到点不再念；想彻底清掉就说取消。'
      }

      if (action === 'list') {
        const r = await call(ctx, '/todos')
        const list = (Array.isArray(r?.todos) ? r.todos : []).filter((t) => t && !t.done)
        if (list.length === 0) return '她手头没有待办。'
        const now = Date.now()
        const lines = list.map((t) => {
          const due = typeof t.dueAt === 'number' ? t.dueAt : null
          const when = due === null
            ? '没定期限'
            : due <= now ? `已逾期 ${spanText(now - due)}` : `还有 ${spanText(due - now)}（${clockText(due)}）`
          return `· ${t.text} — ${when}（${t.id}）`
        })
        return [`她的待办 ${list.length} 条：`, ...lines].join('\n')
      }

      if (action === 'cancel') {
        const r = await call(ctx, '/todos')
        const all = Array.isArray(r?.todos) ? r.todos : []
        const id = String(args.id ?? '').trim()
        const needle = String(args.text ?? '').trim()
        if (!id && !needle) return 'cancel 需要 id 或 text'
        const hits = all.filter((t) => (id ? t.id === id : String(t.text ?? '').includes(needle)))
        if (hits.length === 0) return `没找到${id ? ` id=${id}` : `「${needle}」`}的待办`
        let removed = 0
        const names = []
        for (const t of hits) {
          const res = await call(ctx, `/todos/${encodeURIComponent(t.id)}`, { method: 'DELETE' })
          if (res?.removed) {
            removed += 1
            names.push(t.text)
            if (cfg.remindIds) delete cfg.remindIds[t.id]
          }
        }
        if (removed > 0) savePersisted()
        return removed > 0 ? `取消了 ${removed} 条：${names.join('、')}` : '没取消掉，她可能不在线'
      }

      const text0 = String(args.text ?? '').trim()
      if (!text0) return 'add 需要 text（提醒内容）'
      const rawSec = Number(args.after_seconds)
      if (!Number.isFinite(rawSec) || rawSec <= 0) return 'add 需要 after_seconds（多少秒后）'
      const sec = Math.round(Math.max(5, Math.min(86400, rawSec)))
      const dueAt = Date.now() + sec * 1000
      const created = await postJson(ctx, '/todos', { text: text0, dueAt })
      if (!created?.todo?.id) return '她的待办没收下这条，稍后再试'
      // 记一笔「这是提醒」：念完她就自己把这条撤掉，不留在面板里当垃圾
      if (!cfg.remindIds || typeof cfg.remindIds !== 'object') cfg.remindIds = {}
      cfg.remindIds[created.todo.id] = dueAt
      savePersisted()
      return `记下了：${clockText(dueAt)}（${spanText(sec * 1000)}后）提醒你「${text0}」，到点她念一句，念完这条就不留了。`
    },
  })

  ctx.tools.register({
    name: 'pet_memory',
    description: '她的记忆库（事实卡/遗忘/注入）：status 看概况 · list 看权重最高的 · search 搜 · add 手动记一条 · forget 忘掉 · rebuild 重建注入块。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'list', 'search', 'add', 'forget', 'rebuild'] },
        query: { type: 'string', description: 'search / forget 的匹配词（谓词或宾语包含即可）' },
        predicate: { type: 'string', description: 'add 时的谓词，如 讨厌 / 喜欢 / 约定' },
        object: { type: 'string', description: 'add 时的宾语，如 被打断 / 周五看直播' },
        limit: { type: 'number', description: 'list / search 返回条数，默认 12' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      loadMemoryCards()
      const action = String(args.action ?? 'status')
      const limit = Math.max(1, Math.min(50, Number(args.limit) || 12))

      if (action === 'add') {
        const p = String(args.predicate ?? '').trim()
        const o = String(args.object ?? '').trim()
        if (!p || !o) return 'add 需要 predicate 和 object'
        const merged = mergeFact(memoryCards, { s: ADDRESS, p, o, explicit: true, src: 'manual' })
        memoryCards = merged.cards
        saveMemoryCards()
        rebuildPersonaPrompt()
        return `已记住：${ADDRESS}${p}${o}（${merged.added ? '新增' : '加权'}，共 ${memoryCards.length} 条）`
      }

      if (action === 'forget') {
        const q = String(args.query ?? '').trim()
        if (!q) return 'forget 需要 query'
        const before = memoryCards.length
        memoryCards = memoryCards.filter((c) => !(`${c.p}${c.o}`.includes(q)))
        const removed = before - memoryCards.length
        saveMemoryCards()
        rebuildPersonaPrompt()
        return removed > 0 ? `忘了 ${removed} 条（剩 ${memoryCards.length} 条）` : `没有匹配「${q}」的记忆`
      }

      if (action === 'rebuild') {
        const added = ingestChatters()
        const changed = rebuildPersonaPrompt()
        return `吞进 ${added} 条新事实；提示词${changed ? '已更新' : '无需改动'}（共 ${memoryCards.length} 条记忆）`
      }

      if (action === 'search') {
        const q = String(args.query ?? '').trim().toLowerCase()
        const now = Date.now()
        const hits = memoryCards
          .filter((c) => `${c.p}${c.o}`.toLowerCase().includes(q))
          .map((c) => ({ c, w: effectiveWeight(c, now) }))
          .sort((a, b) => b.w - a.w)
          .slice(0, limit)
        if (hits.length === 0) return `没有匹配「${q}」的记忆`
        return hits.map(({ c, w }) => `· ${ADDRESS}${c.p}${c.o}  权重 ${w.toFixed(2)} · 提到 ${c.hits ?? 1} 次`).join('\n')
      }

      if (action === 'list') {
        const now = Date.now()
        const top = memoryCards
          .map((c) => ({ c, w: effectiveWeight(c, now) }))
          .sort((a, b) => b.w - a.w)
          .slice(0, limit)
        if (top.length === 0) return '记忆库还是空的（等她聊几句，或 pet_memory add 一条）'
        return top.map(({ c, w }) => `· ${ADDRESS}${c.p}${c.o}  权重 ${w.toFixed(2)} · 提到 ${c.hits ?? 1} 次`).join('\n')
      }

      // status
      const now = Date.now()
      const weights = memoryCards.map((c) => effectiveWeight(c, now))
      const alive = weights.filter((w) => w >= 0.06).length
      let archived = 0
      try {
        const prev = JSON.parse(readFileSync(MEMORY_ARCHIVE_FILE, 'utf8'))
        archived = Array.isArray(prev?.cards) ? prev.cards.length : 0
      } catch { /* 没有归档 */ }
      const block = buildMemoryBlock(memoryCards)
      return [
        `记忆 ${memoryCards.length} 条（活跃 ${alive} · 归档 ${archived}）`,
        `平均权重 ${(weights.reduce((a, b) => a + b, 0) / (weights.length || 1)).toFixed(2)}`,
        `注入块 ${Array.from(block).length} 字（预算 150）`,
        `已处理到聊天 ${
          cfg.memoryLastTs ? new Date(Number(cfg.memoryLastTs)).toLocaleString() : '（还没吞过）'
        }`,
        block ? `\n当前注入内容：\n${block}` : '\n（现在没有可注入的记忆）',
      ].join('\n')
    },
  })

  ctx.tools.register({
    name: 'pet_watch_balance',
    description: '设置余额告警阈值：余额低于该值（元）时桌宠主动提醒；0 表示关闭。默认 5 元。',
    parameters: {
      type: 'object',
      properties: { threshold: { type: 'number', description: '阈值（元），0 关闭' } },
      required: ['threshold'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      const n = Number(args.threshold)
      cfg.balanceThreshold = Number.isFinite(n) && n >= 0 ? n : 5
      cfg.lastBalanceAlertAt = 0
      savePersisted()
      return cfg.balanceThreshold > 0
        ? `余额低于 ¥${cfg.balanceThreshold} 时提醒`
        : '余额告警已关闭'
    },
  })

  ctx.tools.register({
    name: 'pet_voice',
    description: '语音设置：开关朗读、选音色、音高、语速、称呼。音色只有 edge-tts 一种（系统 SAPI 不考虑）。',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'true 开 / false 关' },
        voice: {
          type: 'string',
          description: '音色名。zh-CN-XiaoxiaoNeural / XiaoyiNeural / YunxiNeural / YunjianNeural / YunxiaNeural / YunyangNeural / liaoning-XiaobeiNeural / shaanxi-XiaoniNeural',
        },
        rate: { type: 'number', description: '语速 -10~10，默认 0' },
        pitch: { type: 'number', description: '音高偏移 Hz，-50~50，默认 0；+8 左右更“萌”' },
        address: { type: 'string', description: '念白里怎么称呼你，默认「主人」' },
        python: { type: 'string', description: '带 edge_tts 的 python.exe 绝对路径；留空=自动探测' },
        list: { type: 'boolean', description: '只列出可用音色，不改设置' },
      },
      required: [],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      if (args.list === true) {
        return [
          'edge 可用中文音色：',
          '  zh-CN-XiaoyiNeural     女 · 活泼（当前默认）',
          '  zh-CN-XiaoxiaoNeural   女 · 温暖',
          '  zh-CN-YunxiNeural      男 · 阳光',
          '  zh-CN-YunjianNeural    男 · 激情',
          '  zh-CN-YunxiaNeural     男 · 可爱',
          '  zh-CN-YunyangNeural    男 · 播音',
          '  zh-CN-liaoning-XiaobeiNeural 女 · 东北话',
          '  zh-CN-shaanxi-XiaoniNeural   女 · 陕西话',
        ].join('\n')
      }
      if (typeof args.enabled === 'boolean') cfg.voice = args.enabled
      if (typeof args.voice === 'string' && args.voice.trim()) cfg.edgeVoice = args.voice.trim()
      if (typeof args.rate === 'number' && Number.isFinite(args.rate)) {
        cfg.voiceRate = Math.max(-10, Math.min(10, Math.round(args.rate)))
      }
      if (typeof args.pitch === 'number' && Number.isFinite(args.pitch)) {
        cfg.voicePitch = Math.max(-50, Math.min(50, Math.round(args.pitch)))
      }
      if (typeof args.address === 'string' && args.address.trim()) {
        cfg.address = args.address.trim()
        applyAddress()
      }
      if (typeof args.python === 'string') {
        cfg.pythonPath = args.python.trim()
        pyProbed = false
        pyPath = undefined
      }
      savePersisted()
      if (!cfg.voice) return '语音朗读已关闭（只显示气泡）'
      return `语音：${cfg.edgeVoice} · 音高 ${cfg.voicePitch >= 0 ? '+' : ''}${cfg.voicePitch}Hz · 语速 ${cfg.voiceRate} · 称呼「${ADDRESS}」（已保存）`
    },
  })

  ctx.tools.register({
    name: 'pet_api',
    description: '直接调用 dsh-pet 任意接口（逃生通道）：有 body 就 POST，没有就 GET。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '如 /position、/bubble/clear、/sleep' },
        body: { type: 'object', additionalProperties: true, description: '请求体，可选' },
        pet: { type: 'string', description: '目标桌宠 id，可选' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_a, v) => text(v) },
    async execute(args) {
      const pet = await resolvePet(ctx, args.pet)
      const hasBody = args.body !== undefined
      const r = await call(ctx, args.path + qs(pet), {
        method: hasBody ? 'POST' : 'GET',
        headers: hasBody ? { 'content-type': 'application/json' } : undefined,
        body: hasBody ? JSON.stringify(args.body) : undefined,
      })
      return JSON.stringify(r).slice(0, 3000)
    },
  })

  // ---------- 自动播报：监听会话事件，按「长任务」判断 ----------
  function announceLines(kind) {
    const pool = kind === 'error'
      ? ['哎呀，出错了', '唔……出问题了', '主人，出错啦']
      : ['搞定啦', '弄完了哦', '收工～']
    return pool[Math.floor(Math.random() * pool.length)]
  }

  // 授权/提问的催促循环：sessionId → { timer, count, kind, callId, maxRepeats }
  // 提到 apply 作用域（不在 setupSessionWatch 里），因为 pet_state 要读它来排查"还在喊"。
  const pendingAsk = new Map()
  // 授权请求的「等一拍」定时器：sessionId → timeout
  // 有些授权是**自动放行**的（白名单/策略），approval/asked 与 approval/decided 相隔只有几毫秒；
  // 立刻喊就会变成「没有授权也报授权」。
  // 但作者要「实时」：所以只等 500 毫秒 —— 自动放行是毫秒级，够拦住；真授权时
  // 500ms + 合成时间，听觉上仍是立刻开口。
  const APPROVAL_SETTLE_MS = 500
  const shoutTimers = new Map()
  /** 每一单授权/提问一个序号：延后撤气泡时用来判断「这是不是还是当初那一单」。 */
  let askEpoch = 0

  function setupSessionWatch() {
    if (typeof ctx.on !== 'function') return false
    const turns = new Map()       // sessionId → { t0, tools }
    const replyText = new Map()   // sessionId → 最后一段回复
    // 3 秒节流按会话算：以前是全局一个时间戳，两个会话同时收尾时后一条会被无声吞掉。
    const lastSpokeAtBySid = new Map()
    // sid 都在 "session-" 前缀后面才不一样，日志里截掉前缀才看得出是哪个会话
    const sidTag = (s) => String(s).replace(/^session-/, '').slice(0, 8)

    /**
     * 播报 + 落日志。作者 2026-11-13 反馈「有的不播报」，所以这里连「为什么没播」也记进
     * reminder.log：dropped(3s) = 被节流吞掉，fire = 真的开口了。
     */
    const speakAnnounce = (sid, msg, duration, why = '') => {
      const since = Date.now() - (lastSpokeAtBySid.get(sid) ?? 0)
      if (since < 3000) {
        logReminder(`announce dropped(3s) sid=${sidTag(sid)} since=${since}ms why=${why}`)
        return false
      }
      lastSpokeAtBySid.set(sid, Date.now())
      logReminder(`announce fire sid=${sidTag(sid)} why=${why}`)
      // 播报类固定 +8% 语速：作者反馈「搞定啦：…」那句听着慢。音高不动，还是同一个声音。
      say(msg, { duration, rateBoost: 8 }).catch(() => {})
      return true
    }

    /** 完成播报的那句话（气泡和念白共用）。 */
    const completionLine = (reply) => {
      const summary = announceSummary(reply, 36)
      // 用逗号不用全角冒号：冒号会让 TTS 停一大拍，听起来像卡了一下
      return summary ? `${announceLines('ok')}，${summary}` : announceLines('ok')
    }

    /**
     * 撤掉头顶那张「等你点授权 / 等你回答」的气泡。
     *
     * 这条就是根上的做法：`POST /bubble/clear` 会把 say 那一格改成 `{clear:true}`，
     * dsh-pet 客户端认这个标记（consumeSay → clearWhisper），气泡随即消失。
     * 点完到消失之间还有 1~2 秒的空档，那是**她窗口自己同步状态的周期**，
     * 插件这边已经是「一 decided 就发」，再快就得改 dsh-pet 的客户端（推送而不是轮询）。
     */
    const clearAskBubble = () => {
      const fire = (epoch) => () => {
        // 这期间又来了新的一单：别把新气泡抹掉
        if (epoch !== askEpoch) return
        try { postJson(ctx, '/bubble/clear', {}).catch(() => { /* 清不掉不影响什么 */ }) } catch { /* ignore */ }
      }
      const left = speechBusyUntil - Date.now()
      if (left <= 200) { fire(askEpoch)(); return }
      const t = setTimeout(fire(askEpoch), Math.min(left, 20000))
      if (typeof t.unref === 'function') t.unref()
      logReminder(`bubble clear deferred ${Math.round(left)}ms（等她把话说完）`)
    }

    /** 停掉某会话的催促（授权被点了 / 问题被答了 / 回合结束了）。 */
    const stopAsk = (sid, why = '') => {
      const p = pendingAsk.get(sid)
      if (!p) return
      clearInterval(p.timer)
      pendingAsk.delete(sid)
      logReminder(`stop  sid=${sidTag(sid)} after=${p.count} why=${why}`)
      // 'replaced' 是「马上要弹新气泡」，这时候清会把新的那张也抹掉
      if (why !== 'replaced') clearAskBubble()
    }

    /** 掐掉还没喊出去的那一声（授权被点了 / 这一轮结束了）。 */
    const cancelShout = (sid, why = '') => {
      const t = shoutTimers.get(sid)
      if (!t) return
      clearTimeout(t)
      shoutTimers.delete(sid)
      logReminder(`skip:decided-before-shout sid=${sidTag(sid)} why=${why}`)
    }

    /** 最近一次真正喊出去的时间：事件通道和轮询兜底通道靠它去重，避免同一件事喊两遍。 */
    let lastAskAt = 0

    /**
     * 兜底入口：轮询看到 dsh-pet 自己写的 `sections.notify` 里的授权帧时走这里。
     * 双通道 + 15 秒去重：事件通道明明到了就不会重复喊。
     */
    const notifyApprovalFromPoll = (kind, label) => {
      if (Date.now() - lastAskAt < 15000) {
        logReminder(`skip:dedupe(poll) kind=${kind}`)
        return
      }
      startAsk(`poll-${Date.now()}`, kind, label)
    }

    /**
     * 开始催促：立刻喊一次，之后每 approvalRepeatSec 秒再喊一次，到上限停下。
     * 这是唯一会把她叫醒的提醒 —— 作者不在电脑前时错过授权，整个任务就卡住了。
     *
     * 气泡里带工具名/原因（信息全），**嘴里念固定句子**（音频预热过，开口几乎没延迟）。
     */
    /**
     * 提醒用哪种声音。
     * 默认就是 0.6.5 的「急调」（+14Hz/+12%/+15%/加「！」）—— 作者明确要的就是这个。
     * 留 `urgent_reminder=false` 只是给以后想换平调时用的开关，别默认关掉。
     */
    const reminderEmo = () => (cfg.urgentReminder === false ? null : URGENT_EMO)

    const startAsk = (sid, kind, label, callId = null) => {
      if (cfg.approvalReminder === false) {
        logReminder(`skip:disabled kind=${kind}`)
        return
      }
      stopAsk(sid, 'replaced')
      askEpoch += 1
      lastAskAt = Date.now()
      const isQuestion = kind === 'question'
      const head = isQuestion
        ? `${ADDRESS}，我在等你回答一个问题`
        : `${ADDRESS}，「${label}」在等你授权`
      // 提问默认只喊一次、且可以静音只冒气泡 —— 作者正在作答时被重复打断是最烦的。
      // 授权仍然重复（那是为"人不在电脑前"设计的）。
      const voiceEnabled = isQuestion ? cfg.questionVoice !== false : true
      logReminder(`fire kind=${kind} sid=${sidTag(sid)} label=${label}${callId ? ' call=' + String(callId).slice(-6) : ''}${voiceEnabled ? '' : ' (silent)'}`)
      void notifyLoud(head, {
        duration: 15000,
        speech: isQuestion ? PREWARM_LINES.question : PREWARM_LINES.approval,
        emo: reminderEmo(),
        voice: voiceEnabled,
      }).then(() => logReminder('sent ok'))
        .catch((e) => logReminder('send FAILED: ' + String(e?.message ?? e)))

      let count = 1
      const everySec = Math.max(20, Math.min(900, Number(cfg.approvalRepeatSec) || 90))
      const cap = Math.max(1, Math.min(20, Number(cfg.approvalMaxRepeats) || 4))
      // 提问：默认不重复（questionRepeat=false → 只喊这一次）
      const maxRepeats = isQuestion ? (cfg.questionRepeat === true ? cap : 1) : cap
      // 无论要不要重复都登记一条：停止逻辑（比如"问题被回答"）要靠它拿到 callId。
      // 只喊一次时 timer 为 null。
      let timer = null
      if (maxRepeats > 1) {
        timer = setInterval(() => {
          count += 1
          if (count > maxRepeats) { stopAsk(sid); return }
          const line = isQuestion
            ? (count <= 2 ? `${ADDRESS}，那个问题还没答呢` : `${ADDRESS}！真的要你回一下才行`)
            : (count <= 2 ? `${ADDRESS}，授权还没点（「${label}」）` : `${ADDRESS}！「${label}」卡着等你点授权`)
          const speech = isQuestion
            ? (count <= 2 ? PREWARM_LINES.questionRepeat : PREWARM_LINES.questionUrgent)
            : (count <= 2 ? PREWARM_LINES.approvalRepeat : PREWARM_LINES.approvalUrgent)
          void notifyLoud(line, { duration: 15000, speech, emo: reminderEmo(), voice: voiceEnabled })
        }, everySec * 1000)
        if (typeof timer.unref === 'function') timer.unref()
      }
      pendingAsk.set(sid, { timer, count, kind, callId, maxRepeats })
    }

    const onEvent = (session, event) => {
      // 事件回调里抛错会影响同一事件上的其他监听者（dsh-pet 自己也在这条链上），一律吞掉。
      try {
        handleSessionEvent(session, event)
      } catch { /* 播报出错不影响会话 */ }
    }

    const handleSessionEvent = (session, event) => {
      const type = event?.type
      if (!type) return
      const header = session?.header ?? null
      const sid = String(header?.id ?? session?.id ?? 'unknown')
      if (header?.origin === 'subagent' || Number(header?.delegationDepth ?? 0) > 0) {
        if (type === 'approval/asked') logReminder(`skip:subagent sid=${sidTag(sid)}`)
        else if (type === 'turn/end') logReminder(`announce skip: subagent sid=${sidTag(sid)}`)
        return
      }

      // ---- 授权/提问提醒：独立于 announceMode（关了播报也照样提醒）----
      if (type === 'approval/asked') {
        const tool = String(event?.data?.toolName ?? '').trim()
        const reason = firstSentence(String(event?.data?.reason ?? ''), 28)
        logReminder(`got approval/asked sid=${sidTag(sid)} tool=${tool}`)
        // 先等一拍再喊：自动放行的授权几毫秒内就会 decided，那一声不该发出来。
        const prevTimer = shoutTimers.get(sid)
        if (prevTimer) clearTimeout(prevTimer)
        const shoutTimer = setTimeout(() => {
          shoutTimers.delete(sid)
          startAsk(sid, 'approval', reason ? `${tool || '这个操作'}·${reason}` : (tool || '这个操作'))
        }, APPROVAL_SETTLE_MS)
        if (typeof shoutTimer.unref === 'function') shoutTimer.unref()
        shoutTimers.set(sid, shoutTimer)
        return
      }
      if (type === 'tool/call' && String(event?.data?.name ?? '') === 'ask_user_question') {
        startAsk(sid, 'question', '', event?.data?.callId ?? null)
      }
      // 「问题被答了」的信号：那次提问自己返回了 tool/result。
      // 必须按 callId 精确匹配 —— 否则一轮里别的工具一返回就会误停（0.6.6 之前就是这么错的）。
      if (type === 'tool/result') {
        const answeredCall = String(event?.data?.message?.source?.callId ?? '')
        const pending = pendingAsk.get(sid)
        if (pending && pending.kind === 'question' && answeredCall && pending.callId === answeredCall) {
          stopAsk(sid, 'question-answered')
        }
      }
      // 授权/提问"结束"信号：approval/decided（你点了）、turn/end（这轮结束）、turn/start（新一轮）。
      // 注意：**不要**再听任意 tool/result —— 那是 0.6.4 的坑（并行工具会误停催促）。
      if (type === 'approval/decided') { cancelShout(sid, 'decided'); stopAsk(sid, 'decided') }
      if (type === 'turn/end') { cancelShout(sid, 'turn-end'); stopAsk(sid, 'turn-end') }

      if (cfg.announceMode === 'off') return

      if (type === 'turn/start') {
        stopAsk(sid, 'turn-start')
        turns.set(sid, { t0: Date.now(), tools: 0 })
        replyText.delete(sid)
        return
      }
      if (type === 'tool/call') {
        const t = turns.get(sid)
        if (t) t.tools += 1
        return
      }
      if (type === 'assistant/message') {
        const content = event?.data?.message?.content
        if (Array.isArray(content)) {
          for (let i = content.length - 1; i >= 0; i -= 1) {
            const block = content[i]
            if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
              replyText.set(sid, block.text)
              break
            }
          }
        }
        return
      }
      if (type !== 'turn/end') return

      const turn = turns.get(sid) ?? { t0: Date.now(), tools: 0 }
      turns.delete(sid)
      const elapsed = Math.max(0, Math.round((Date.now() - turn.t0) / 1000))
      const kind = event?.data?.reason?.kind
      const reply = String(replyText.get(sid) ?? event?.data?.text ?? '')
      replyText.delete(sid)

      if (kind === 'error') {
        const msg = String(event?.data?.reason?.error?.message ?? '未知错误')
        speakAnnounce(sid, `出错了，${firstSentence(msg, 40)}`, 10000, 'error')
        return
      }
      if (kind === 'max-tokens') {
        speakAnnounce(sid, '输出被截断了，要不要我继续？', 9000, 'max-tokens')
        return
      }
      if (kind !== 'completed') {
        // 中止/取消/打断的回合：以前是静默 return，查不到原因；现在留一行
        logReminder(`announce skip: kind=${kind ?? 'none'} sid=${sidTag(sid)} ${elapsed}s tools=${turn.tools}`)
        return
      }

      const isLong = elapsed >= cfg.longTaskSec || turn.tools >= 3
      if (cfg.announceMode === 'all' || (cfg.announceMode === 'smart' && isLong)) {
        const line = completionLine(reply)
        speakAnnounce(sid, line, Math.min(14000, 6000 + Array.from(line).length * 120),
          `completed ${elapsed}s tools=${turn.tools} mode=${cfg.announceMode}`)
      } else {
        logReminder(`announce skip: short ${elapsed}s tools=${turn.tools} need=${cfg.longTaskSec}s|3tools sid=${sidTag(sid)}`)
      }
    }

    ctx.effect(() => {
      const dispose = ctx.on('session/event', onEvent)
      return () => {
        if (typeof dispose === 'function') dispose()
        for (const sid of [...pendingAsk.keys()]) stopAsk(sid)
        for (const t of shoutTimers.values()) clearTimeout(t)
        shoutTimers.clear()
        turns.clear()
        replyText.clear()
      }
    }, 'dsh-pet-bridge: announce')

    /**
     * 事件通道漏掉 approval/decided 时的兜底：你已经点了，但插件没收到 decided，
     * 于是一直按 90 秒催、还念「授权还没点呢」——这就是"点了还说没点"的来源。
     * 这里每趟轮询对一次账：那条授权所属会话的 workStatus 已经收尾（success/error/result），
     * 就当成已处理，停催并撤气泡。只看这三档，避免把仍在 waiting 的授权误停。
     */
    const reconcileAsks = (stateSnap) => {
      if (pendingAsk.size === 0) return
      const ws = stateSnap?.sections?.workStatus?.data ?? null
      const st = ws?.state
      if (st !== 'success' && st !== 'error' && st !== 'result') return
      for (const [sid, p] of [...pendingAsk.entries()]) {
        if (p.kind !== 'approval') continue
        if (ws?.sessionId && ws.sessionId !== sid) continue
        cancelShout(sid, 'state')
        stopAsk(sid, `state-${st}`)
      }
    }

    return { ok: true, notifyApproval: notifyApprovalFromPoll, reconcileAsks }
  }

  const watch = setupSessionWatch()
  const watchOk = watch.ok

  // ---------- 待办的语音播报 ----------
  // dsh-pet 自己有待办提醒：60 秒一跳、**只冒气泡**、文案截断到 18 字，而且没有订阅者时直接跳过。
  // 所以这里补一条自己的通道：16 秒轮询 /todos，到点用我这套语音念**完整**内容。
  // 气泡仍然交给 dsh-pet（这里不重复冒泡）。
  // 重启时只吞掉「逾期超过 10 分钟」的待办，免得一开机把陈年待办全念一遍；
  // 宽限期内到点的那条照念——DSH 重启就几秒，不该把刚到的提醒吞掉。
  const TODO_SEED_GRACE_MS = 10 * 60 * 1000
  // 提醒念完就撤；万一没念出去（语音关着/她睡着），最多留 24 小时再清
  const REMIND_KEEP_MS = 24 * 60 * 60 * 1000
  let todoVoiceSeeded = false

  /** 撤掉一条提醒：从记账表里删掉，再把待办本身删掉（她自己的待办不在此列）。 */
  async function dropReminder(id) {
    if (cfg.remindIds) delete cfg.remindIds[id]
    try {
      await call(ctx, `/todos/${encodeURIComponent(id)}`, { method: 'DELETE' })
    } catch { /* 已经被删了就算了 */ }
  }

  /**
   * 清扫她的提醒：作者勾掉的（done）、手动删掉的、以及 24 小时还没念出去的。
   *
   * 「勾掉就立刻删」——她面板里那条划掉的提醒不该继续占着清单；念完的在上面的播报里已撤。
   * 不依赖语音开关：语音关着的时候勾掉，同样立刻清掉。
   */
  async function sweepReminders() {
    if (!cfg.remindIds || typeof cfg.remindIds !== 'object') { cfg.remindIds = {}; return false }
    const ids = Object.keys(cfg.remindIds)
    if (ids.length === 0) return false
    let r
    try { r = await call(ctx, '/todos') } catch { return false }
    const list = Array.isArray(r?.todos) ? r.todos : []
    const byId = new Map()
    for (const t of list) if (t && t.id) byId.set(t.id, t)
    const now = Date.now()
    let changed = false
    for (const id of ids) {
      const todo = byId.get(id)
      if (!todo) { delete cfg.remindIds[id]; changed = true; continue }
      if (todo.done === true) {
        logReminder(`remind checked-off id=${id}`)
        await dropReminder(id)
        changed = true
        continue
      }
      if (now - Number(cfg.remindIds[id]) > REMIND_KEEP_MS) {
        logReminder(`remind stale id=${id}`)
        await dropReminder(id)
        changed = true
      }
    }
    return changed
  }

  function pruneTodoVoiced() {
    const keys = Object.keys(cfg.todoVoiced ?? {})
    if (keys.length <= 60) return
    const keep = keys.slice(keys.length - 60)
    const next = {}
    for (const k of keep) next[k] = cfg.todoVoiced[k]
    cfg.todoVoiced = next
  }

  async function checkTodoVoice() {
    if (cfg.todoVoice === false || !cfg.voice) return
    if (!cfg.todoVoiced || typeof cfg.todoVoiced !== 'object') cfg.todoVoiced = {}
    let r
    try { r = await call(ctx, '/todos') } catch { return }
    const list = Array.isArray(r?.todos) ? r.todos : []
    const now = Date.now()

    // 启动后的第一拍：把"已经过期"的待办记为已播过，免得一重启就把陈年待办全念一遍
    if (!todoVoiceSeeded) {
      todoVoiceSeeded = true
      let seeded = 0
      for (const t of list) {
        if (!t || t.done) continue
        const due = typeof t.dueAt === 'number' ? t.dueAt : null
        if (due !== null && now - due > TODO_SEED_GRACE_MS) {
          cfg.todoVoiced[t.id] = String(due)
          seeded += 1
        }
      }
      if (seeded > 0) savePersisted()
      logReminder(`todo-voice seeded=${seeded}`)
      // 这里不 return：宽限期内到点的那条交给下面的正常循环念一次
    }

    let changed = false
    for (const t of selectDueTodos(list, cfg.todoVoiced, now)) {
      cfg.todoVoiced[t.id] = t.stamp
      changed = true
      const isReminder = Object.prototype.hasOwnProperty.call(cfg.remindIds ?? {}, t.id)
      // 关着提醒语音时仍然记标记：这样再打开不会把关着期间积下的待办一口气念出来
      if (cfg.remindVoice === false) {
        logReminder(`todo-voice muted id=${t.id}`)
        continue
      }
      logReminder(`todo-voice fire id=${t.id} text=${t.text.slice(0, 40)}`)
      speak(`「${t.text}」到点啦`, 140, null, { rateBoost: 8 })
      // 提醒念完就撤（作者：完成后不用留存）；她自己建的待办照旧留着
      if (isReminder) await dropReminder(t.id)
    }
    if (changed) {
      pruneTodoVoiced()
      savePersisted()
    }
  }

  // ---------- 记忆库：从她的聊天里抽事实 → 遗忘 → 检索 → 注入提示词 ----------
  let memoryCards = []
  let memoryCardsLoaded = false

  function loadMemoryCards() {
    if (memoryCardsLoaded) return
    memoryCardsLoaded = true
    try {
      const parsed = JSON.parse(readFileSync(MEMORY_CARDS_FILE, 'utf8'))
      memoryCards = Array.isArray(parsed?.cards) ? parsed.cards : []
    } catch {
      memoryCards = []
    }
  }

  function saveMemoryCards() {
    try {
      mkdirSync(dirname(MEMORY_CARDS_FILE), { recursive: true })
      writeFileSync(MEMORY_CARDS_FILE, JSON.stringify({ version: 1, cards: memoryCards }, null, 2), 'utf8')
    } catch (e) {
      logReminder('memory save failed: ' + String(e?.message ?? e))
    }
  }

  /** 把权重见底的卡挪到归档文件（不删）。 */
  function archiveColdCards() {
    const { active, archived } = splitArchived(memoryCards)
    if (archived.length === 0) return 0
    memoryCards = active
    try {
      let list = []
      try {
        const prev = JSON.parse(readFileSync(MEMORY_ARCHIVE_FILE, 'utf8'))
        list = Array.isArray(prev?.cards) ? prev.cards : []
      } catch { /* 首次归档 */ }
      list.push(...archived)
      writeFileSync(MEMORY_ARCHIVE_FILE, JSON.stringify({ version: 1, cards: list.slice(-500) }, null, 2), 'utf8')
    } catch { /* 归档失败不影响主流程 */ }
    return archived.length
  }

  /** 读她自己的聊天记录（dsh-pet 写的 memory.json）。 */
  function readPetMessages() {
    try {
      const parsed = JSON.parse(readFileSync(PET_MEMORY_FILE, 'utf8'))
      const bucket = parsed?.main?.main?.messages
      return Array.isArray(bucket) ? bucket : []
    } catch {
      return []
    }
  }

  /**
   * 从她的聊天里认「N 分钟后提醒我…」，替她把话落地成待办。
   *
   * 她自己的聊天面板没有工具：对着她说「1 分钟后提醒我吃饭」，她只会嘴上答应。
   * 这里把这类说法接成和 pet_remind 同一条路（写待办 → 到点念 → 念完撤），
   * 只认明确的时间说法，认不出来就不动，宁可不设也不设错。
   */
  async function captureChatReminders() {
    const msgs = readPetMessages()
    if (msgs.length === 0) return 0
    const last = Number(cfg.chatRemindLastTs) || 0
    const fresh = msgs.filter((m) => m && m.role === 'user' && Number(m.ts) > last)
    if (fresh.length === 0) return 0
    const now = Date.now()
    let mark = last
    const intents = []
    for (const m of fresh) {
      mark = Math.max(mark, Number(m.ts) || mark)
      const intent = parseReminderIntent(m.content, now)
      if (intent && intent.dueAt > now) intents.push(intent)
    }
    cfg.chatRemindLastTs = mark
    if (intents.length === 0) { savePersisted(); return 0 }
    let existing = []
    try {
      const r = await call(ctx, '/todos')
      existing = Array.isArray(r?.todos) ? r.todos : []
    } catch { savePersisted(); return 0 }
    let created = 0
    for (const intent of intents) {
      const dup = existing.some((t) => t && t.text === intent.subject && Number(t.dueAt) === intent.dueAt)
      if (dup) continue
      try {
        const res = await postJson(ctx, '/todos', { text: intent.subject, dueAt: intent.dueAt })
        const id = res?.todo?.id
        if (!id) continue
        if (!cfg.remindIds || typeof cfg.remindIds !== 'object') cfg.remindIds = {}
        cfg.remindIds[id] = intent.dueAt
        created += 1
        logReminder(`chat remind ${clockText(intent.dueAt)} ${intent.subject.slice(0, 30)}`)
      } catch (e) {
        logReminder('chat remind failed: ' + String(e?.message ?? e))
      }
    }
    savePersisted()
    return created
  }

  /** 把新聊天里的事实吞进记忆库；返回新增卡片数。 */
  function ingestChatters() {
    if (cfg.memoryEnabled === false) return 0
    loadMemoryCards()
    const msgs = readPetMessages()
    if (msgs.length === 0) return 0
    let last = Number(cfg.memoryLastTs) || 0
    const fresh = msgs.filter((m) => m && m.role === 'user' && Number(m.ts) > last)
    if (fresh.length === 0) return 0
    let added = 0
    for (const m of fresh) {
      for (const fact of extractFacts(m.content, ADDRESS)) {
        const merged = mergeFact(memoryCards, { ...fact, src: 'chat' })
        memoryCards = merged.cards
        if (merged.added) added += 1
      }
      last = Math.max(last, Number(m.ts) || last)
    }
    cfg.memoryLastTs = last
    const cold = archiveColdCards()
    saveMemoryCards()
    savePersisted()
    logReminder(`memory ingest +${added} 归档${cold} 共${memoryCards.length} 条`)
    return added
  }

  /** 改写她配置里的 whisperPrompt（人设底稿 + 【你还记得】）。 */
  function rebuildPersonaPrompt() {
    if (cfg.memoryEnabled === false) return false
    let raw
    try { raw = readFileSync(PET_CONFIG_FILE, 'utf8') } catch { return false }
    const re = /("whisperPrompt"\s*:\s*)"((?:[^"\\]|\\.)*)"/
    const m = raw.match(re)
    if (!m) return false
    let current = ''
    try { current = JSON.parse(`"${m[2]}"`) } catch { current = m[2] }
    // 底稿 = 去掉记忆块后的部分；第一次运行时从配置里取
    const stripped = current.replace(/\n*【你还记得】[\s\S]*$/, '').trim()
    if (stripped && !cfg.memoryBasePersona) {
      cfg.memoryBasePersona = stripped
      savePersisted()
    }
    const base = cfg.memoryBasePersona || stripped
    if (!base) return false
    const block = buildMemoryBlock(memoryCards)
    const next = block ? `${base}\n\n${block}` : base
    if (next === current) return false
    const out = raw.replace(re, `$1${JSON.stringify(next)}`)
    try {
      const tmp = `${PET_CONFIG_FILE}.tmp`
      writeFileSync(tmp, out, 'utf8')
      renameSync(tmp, PET_CONFIG_FILE)
      logReminder(`memory prompt 更新（${Array.from(block).length} 字记忆块）`)
      return true
    } catch (e) {
      logReminder('memory prompt 写入失败: ' + String(e?.message ?? e))
      return false
    }
  }


  ctx.effect(() => {
    let stopped = false
    let todoTick = 0

    const tick = async () => {
      if (stopped) return
      let s
      try { s = await call(ctx, '/state') } catch { return }
      if (stopped) return

      // 兜底通道：dsh-pet 自己也会把授权/提问请求写进 sections.notify（帧类型 approval/requested /
      // question/requested）。事件通道万一没送到，这里 4 秒内也能发现 —— 双通道 + 15 秒去重。
      const frameSection = s?.sections?.notify
      const frame = frameSection?.data
      const frameCounter = frameSection?.counter ?? 0
      if (frame && typeof frame === 'object' && frame.type !== undefined) {
        if (cfg.lastApprovalFrameCounter === undefined || cfg.lastApprovalFrameCounter === null) {
          cfg.lastApprovalFrameCounter = frameCounter
        } else if (frameCounter !== cfg.lastApprovalFrameCounter) {
          cfg.lastApprovalFrameCounter = frameCounter
          if (frame.type === 'approval/requested') {
            const label = frame.toolName
              ? (frame.reason ? `${frame.toolName}·${firstSentence(String(frame.reason), 24)}` : String(frame.toolName))
              : '这个操作'
            logReminder(`got approval frame (poll) tool=${frame.toolName ?? '?'}`)
            if (watch.notifyApproval) watch.notifyApproval('approval', label)
          } else if (frame.type === 'question/requested') {
            logReminder('got question frame (poll)')
            if (watch.notifyApproval) watch.notifyApproval('question', '')
          }
        }
      }

      // 事件通道可能漏掉 decided：靠 state 对账，别一直催「授权还没点呢」
      if (watchOk && watch.reconcileAsks) watch.reconcileAsks(s)

      if (!watchOk) {
        const notify = s?.sections?.notify
        const counter = notify?.counter ?? 0
        if (cfg.lastNotifyCounter === null) {
          cfg.lastNotifyCounter = counter
        } else if (counter !== cfg.lastNotifyCounter) {
          cfg.lastNotifyCounter = counter
          const ev = notify?.data?.event
          if (cfg.announceMode !== 'off' && ev?.type === 'turn/end') {
            const kind = ev?.data?.reason?.kind
            if (kind === 'completed' && cfg.announceMode === 'all') say(announceLines('ok'), { rateBoost: 8 }).catch(() => {})
            else if (kind === 'error') {
              const msg = String(ev?.data?.reason?.error?.message ?? ev?.data?.message ?? '未知错误')
              say(`出错了，${firstSentence(msg, 40)}`, { rateBoost: 8 }).catch(() => {})
            }
          }
        }
      }

      // 待办语音：4 秒一拍太密，每 4 拍（约 16 秒）查一次
      todoTick += 1
      if (todoTick % 4 === 0) void checkTodoVoice()

      // 提醒清扫（勾掉即删 / 手动删掉的摘掉记账 / 24 小时没念的兜底清）：跟语音开关无关
      if (todoTick % 4 === 0) {
        void sweepReminders().then((did) => { if (did) savePersisted() }).catch(() => {})
      }

      // 记忆库：每 5 拍（约 20 秒）吞一次新聊天；变了才重写她的提示词
      if (todoTick % 5 === 0 && cfg.memoryEnabled !== false) {
        const added = ingestChatters()
        if (added > 0) rebuildPersonaPrompt()
      }

      // 她的聊天里说「N 分钟后提醒我…」→ 真的落一条待办（她那个面板没有工具，只会嘴上答应）
      if (todoTick % 5 === 0) void captureChatReminders()

      if (cfg.balanceThreshold > 0) {
        const total = cnyTotal(s?.sections?.balance?.data)
        if (total !== null && total < cfg.balanceThreshold
          && Date.now() - cfg.lastBalanceAlertAt > BALANCE_ALERT_COOLDOWN_MS) {
          cfg.lastBalanceAlertAt = Date.now()
          say(`余额只剩 ¥${total.toFixed(2)} 了`, { duration: 10000, rateBoost: 8 }).catch(() => {})
        }
      }
    }

    const timer = setInterval(tick, POLL_MS)
    if (typeof timer.unref === 'function') timer.unref()
    tick()

    return () => {
      stopped = true
      clearInterval(timer)
    }
  })
}

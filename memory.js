/**
 * 记忆库（三元组事实卡 + 遗忘曲线 + 检索）
 *
 * 设计原则：**记忆是"我的处境的产物"，不是聊天记录**。
 * 所以这里只存"事实卡"（主语-谓词-宾语），不存原话；每张卡带权重、情绪、命中次数、最后出现时间。
 *
 * 遗忘用艾宾浩斯：w_eff = w · e^(−(Δt/τ))，τ 随情绪强度变长（情绪强的记得久）。
 * 检索用加权打分：关键词重合 + 实体命中 + 时间近因 + 权重。
 *
 * 这个文件是纯函数库：不碰 IO、不碰配置，方便单测。
 */

/** 遗忘时间常数（天）；情绪强度会把它拉长。 */
export const TAU_DAYS = 12

/** 低于这个有效权重就归档（不再注入，但也不删）。 */
export const ARCHIVE_THRESHOLD = 0.06

/** 一次注入的 token 预算（按字符近似：中文 1 字 ≈ 1 token）。 */
export const INJECT_CHAR_BUDGET = 150

/** 情绪词表：谓词 → 效价（-1..1）。用来给卡片标情绪。 */
const SENTIMENT = {
  喜欢: 0.6, 爱: 0.7, 讨厌: -0.7, 不喜欢: -0.5, 烦: -0.6, 怕: -0.5,
  习惯: 0.2, 约定: 0.3, 提醒: 0.2, 记住: 0.4, 别忘: 0.4, 难受: -0.7, 开心: 0.7,
}

/** 从一句话里抽谓词和宾语（规则版，够用且零成本）。 */
const PATTERNS = [
  // 「我讨厌被打断」「我不喜欢吵」
  { re: /^我\s*(不)?(喜欢|爱|讨厌|烦|怕|习惯)(.+)$/, verb: (m) => (m[1] ? '不喜欢' : m[2]), obj: (m) => m[3] },
  // 「记住我喜欢咖啡」「记一下：周五看直播」→ 先把里面的东西再抽一遍
  { re: /^(记住|记一下|别忘了|别忘)[：:，,]?\s*(.+)$/, verb: () => '要记住', obj: (m) => m[2], inner: (m) => m[2] },
  // 「以后叫我老板」「你以后就叫大肥鱼」「就叫你大肥鱼」
  { re: /^(?:你)?(?:以后)?(?:就)?(?:叫|名叫|叫做)(.+)$/, verb: () => '叫我', obj: (m) => m[1].replace(/^(我|做|你)/, '') },
  // 「周五 20:00 看直播」「每天 8 点提醒我喝水」
  { re: /^(?:每[天周月日]|周[一二三四五六日天]|明[天晚]|后天|\d{1,2}[点:：]\d{0,2}).*(提醒我|做|看|听|开会|交|上班)(.*)$/, verb: () => '约定', obj: (m) => m[0] },
  // 「我的生日是 3 月 5 日」「我家在杭州」→ 谓语用属性名，念出来是「老大生日是3月5日」
  { re: /^我(的)?(.{1,6}?)(是|在)(.{1,20})$/, verb: (m) => `${m[2]}${m[3]}`, obj: (m) => m[4] },
]

function clean(text) {
  return String(text ?? '')
    .replace(/^[了啦呀哦、，,：:\s]+/, '')
    .replace(/[。！？!?，,；;：:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function clip(text, max) {
  const chars = Array.from(String(text ?? ''))
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('')
}

/** 情绪效价：优先看谓词，其次看词表里出现的词。 */
export function sentimentOf(verb, obj) {
  if (SENTIMENT[verb] !== undefined) return SENTIMENT[verb]
  for (const key of Object.keys(SENTIMENT)) {
    if (String(obj).includes(key)) return SENTIMENT[key]
  }
  return 0
}

/**
 * 从一句「用户说的话」里抽事实卡。
 * @param {string} text 原话
 * @param {string} [subject] 卡片的主语（就是用户对桌宠的称呼），默认「主人」
 * @returns {{s: string, p: string, o: string, sent: number, explicit: boolean}[]}
 */
export function extractFacts(text, subject = '主人') {
  const raw = clean(text)
  if (!raw || raw.length < 3) return []
  const out = []
  const explicit = /记住|记一下|别忘|以后|每次|每天|每周/.test(raw)
  // 太长的话按标点切成短句再抽（一句话里常有两件事）
  const parts = raw.split(/[，,；;。]/).map((s) => s.trim()).filter((s) => s.length >= 3)
  for (const part of [raw, ...parts]) {
    for (const rule of PATTERNS) {
      const m = part.match(rule.re)
      if (!m) continue
      // 「记住 X」这种壳子：X 里面如果本来就有事实，抽 X，不要抽壳
      if (rule.inner) {
        const inner = extractFacts(rule.inner(m))
        if (inner.length > 0) {
          for (const card of inner) {
            card.explicit = true
            if (!out.some((c) => c.p === card.p && c.o === card.o)) out.push(card)
          }
          break
        }
      }
      const p = rule.verb(m)
      const o = clip(clean(rule.obj(m)), 24)
      if (!o || Array.from(o).length < 1) continue
      // 疑问句不记（「你叫什么」不是一条事实）
      if (/[？?]\s*$/.test(part)) continue
      if (/^(什么|啥|谁|哪|几点|多少|怎么|为什么|干嘛)/.test(o)) continue
      const card = { s: subject, p: clip(p, 8), o, sent: 0, explicit }
      card.sent = sentimentOf(card.p, card.o)
      if (!out.some((c) => c.p === card.p && c.o === card.o)) out.push(card)
      break
    }
  }
  return out.slice(0, 3)
}

/** 这张卡现在还剩多少权重（0..1）。 */
export function effectiveWeight(card, now = Date.now()) {
  const last = Number(card.lastSeen ?? card.created ?? now)
  const ageDays = Math.max(0, (now - last) / 86400000)
  const tau = TAU_DAYS * (1 + Math.abs(card.sent ?? 0) * 1.5)
  const decayed = Math.exp(-ageDays / tau)
  const base = Math.min(1, Math.max(0.05, Number(card.w ?? 0.5)))
  return Math.max(0, Math.min(1, base * decayed))
}

/** 关键词集合（中文按 2 字滑窗，够粗糙但有效）。 */
export function keywordsOf(text) {
  const s = String(text ?? '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
  const set = new Set()
  for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2))
  return set
}

/**
 * 给一张卡打分（越大越该被想起来）。
 * @param {object} card
 * @param {{now?: number, context?: string}} opts context 是"当前在聊什么"
 */
export function scoreCard(card, opts = {}) {
  const now = opts.now ?? Date.now()
  const w = effectiveWeight(card, now)
  const ageDays = Math.max(0, (now - Number(card.lastSeen ?? card.created ?? now)) / 86400000)
  const recency = 1 / (1 + ageDays / 7)
  let overlap = 0
  if (opts.context) {
    const kw = keywordsOf(opts.context)
    const hay = `${card.p}${card.o}`
    for (const k of kw) if (hay.includes(k)) overlap += 1
    overlap = Math.min(1, overlap / 6)
  }
  const hits = Math.min(1, Number(card.hits ?? 1) / 5)
  return w * 0.45 + recency * 0.2 + overlap * 0.25 + hits * 0.1
}

/**
 * 挑出该注入的卡片：按分数排序，塞进字符预算。
 * @returns {string[]} 形如 "老大讨厌被打断" 的短句
 */
export function pickForInjection(cards, opts = {}) {
  const now = opts.now ?? Date.now()
  const budget = opts.budget ?? INJECT_CHAR_BUDGET
  const scored = (cards ?? [])
    .map((card) => ({ card, score: scoreCard(card, { now, context: opts.context }) }))
    .filter((x) => effectiveWeight(x.card, now) >= ARCHIVE_THRESHOLD)
    .sort((a, b) => b.score - a.score)
  const lines = []
  let used = 0
  for (const { card } of scored) {
    const line = `${card.s}${card.p}${card.o}`
    const cost = Array.from(line).length + 1
    if (used + cost > budget) break
    lines.push(line)
    used += cost
  }
  return lines
}

/** 组装注入块；没有内容返回空串。 */
export function buildMemoryBlock(cards, opts = {}) {
  const lines = pickForInjection(cards, opts)
  if (lines.length === 0) return ''
  return `【你还记得】\n${lines.map((l) => `- ${l}`).join('\n')}`
}

/** 合并一条新事实进卡片列表（同 p+o 就加权，否则新增）。不修改传入的数组和卡片。 */
export function mergeFact(cards, fact, now = Date.now(), subject = '主人') {
  const list = Array.isArray(cards) ? cards.slice() : []
  const idx = list.findIndex((c) => c.p === fact.p && c.o === fact.o)
  if (idx >= 0) {
    const hit = list[idx]
    list[idx] = {
      ...hit,
      hits: Number(hit.hits ?? 1) + 1,
      w: Math.min(1, Number(hit.w ?? 0.5) + 0.18),
      lastSeen: now,
    }
    return { cards: list, added: false }
  }
  list.push({
    s: fact.s ?? subject,
    p: fact.p,
    o: fact.o,
    sent: fact.sent ?? 0,
    w: fact.explicit ? 0.72 : 0.55,
    hits: 1,
    created: now,
    lastSeen: now,
    src: fact.src ?? 'chat',
  })
  return { cards: list, added: true }
}

/** 把长期没被想起、且权重见底的卡移出（返回 {active, archived}）。 */
export function splitArchived(cards, now = Date.now()) {
  const active = []
  const archived = []
  for (const card of cards ?? []) {
    if (effectiveWeight(card, now) < ARCHIVE_THRESHOLD && Number(card.hits ?? 1) <= 1) archived.push(card)
    else active.push(card)
  }
  return { active, archived }
}

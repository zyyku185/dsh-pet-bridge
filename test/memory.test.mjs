/**
 * memory.js 的纯函数单测 —— 不需要 DSH、不需要桌宠、不联网。
 * 跑法：npm test（或 node --test test/）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  extractFacts, mergeFact, effectiveWeight, splitArchived,
  buildMemoryBlock, TAU_DAYS, ARCHIVE_THRESHOLD,
} from '../memory.js'

test('extractFacts 能抽出「讨厌 X」', () => {
  const facts = extractFacts('记住，我最讨厌被打断')
  assert.ok(facts.length >= 1, '应该至少抽出一条')
  const f = facts[0]
  assert.equal(f.s, '主人', '默认主语是「主人」')
  assert.ok(f.o.length > 0)
  assert.equal(f.explicit, true, '「记住」算显式')
})

test('extractFacts 支持自定义主语', () => {
  const facts = extractFacts('我讨厌香菜', '老大')
  assert.equal(facts[0].s, '老大')
})

test('疑问句不记成事实', () => {
  assert.deepEqual(extractFacts('你叫什么名字？'), [])
})

test('mergeFact 同一条只加权、不新增', () => {
  const now = Date.now()
  const a = mergeFact([], { s: '主人', p: '讨厌', o: '被打断' }, now)
  assert.equal(a.added, true)
  const b = mergeFact(a.cards, { s: '主人', p: '讨厌', o: '被打断' }, now + 1000)
  assert.equal(b.added, false)
  assert.equal(b.cards.length, 1)
  assert.ok(b.cards[0].w > a.cards[0].w, '再次提到应该加权')
  assert.equal(b.cards[0].hits, 2)
})

test('effectiveWeight 随天数衰减，且在 0..1 之间', () => {
  const now = Date.now()
  const card = { p: '喜欢', o: '周五看直播', w: 0.8, hits: 3, lastSeen: now }
  const fresh = effectiveWeight(card, now)
  const old = effectiveWeight(card, now + TAU_DAYS * 86400000)
  assert.ok(fresh > old, '旧的应该更轻')
  assert.ok(old > 0 && old < 1)
  assert.ok(fresh <= 1)
})

test('splitArchived 把见底且只提过一次的卡归档', () => {
  const now = Date.now()
  const stale = { p: '讨厌', o: '很旧的事', w: 0.05, hits: 1, lastSeen: now - 365 * 86400000 }
  const alive = { p: '喜欢', o: '一直在提', w: 0.9, hits: 5, lastSeen: now }
  const { active, archived } = splitArchived([stale, alive], now)
  assert.equal(active.length, 1)
  assert.equal(archived.length, 1)
  assert.equal(archived[0].o, '很旧的事')
  assert.ok(effectiveWeight(stale, now) < ARCHIVE_THRESHOLD)
})

test('buildMemoryBlock 空卡片返回空串，有卡片带标题', () => {
  assert.equal(buildMemoryBlock([]), '')
  const block = buildMemoryBlock([
    { s: '主人', p: '喜欢', o: '吃火锅', w: 0.9, hits: 3, lastSeen: Date.now() },
  ])
  assert.match(block, /【你还记得】/)
  assert.match(block, /吃火锅/)
})

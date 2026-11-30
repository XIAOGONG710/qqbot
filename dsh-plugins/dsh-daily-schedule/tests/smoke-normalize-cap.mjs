/**
 * smoke-normalize-cap.mjs —— 段数超过上限时合并相邻段，不许把当天最后几小时截掉。
 * 正例：48 段连续覆盖 00:00–24:00，压到 40 段后仍从 00:00 连续到 24:00。
 * 反例：正常段数不动；非法段仍被丢弃并由兜底补成整天。
 */
import assert from 'node:assert/strict'
import { normalizeItems } from '../lib/schedule.js'
import { parseClock } from '../lib/time.js'

const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
const continuous = (items) => {
  assert.equal(parseClock(items[0].start), 0, '应从 00:00 起')
  assert.equal(parseClock(items[items.length - 1].end), 1440, '应到 24:00 止')
  for (let i = 1; i < items.length; i++) {
    assert.equal(parseClock(items[i - 1].end), parseClock(items[i].start), `第 ${i} 段不该有断口`)
  }
}

// 正例：48 个 30 分钟段
const many = Array.from({ length: 48 }, (_, i) => ({ start: clock(i * 30), end: clock((i + 1) * 30), activity: `事${i}`, location: '宿舍', detail: `细节${i}` }))
const capped = normalizeItems(many)
assert.equal(capped.length, 40, '超过 40 段应压到 40')
continuous(capped)
assert.ok(capped.issues.some((x) => /超过 40/.test(x)), '应记录压缩原因')

// 反例：正常段数一字不动（连 detail 也不合）
const normal = [
  { start: '00:00', end: '08:00', activity: '睡觉', location: '宿舍', detail: '睡得沉' },
  { start: '08:00', end: '24:00', activity: '上课', location: '教室', detail: '听了一天' },
]
const same = normalizeItems(normal)
assert.equal(same.length, 2)
assert.equal(same[0].detail, '睡得沉')
assert.equal(same[1].activity, '上课')

// 反例：非法段丢弃后兜底补整天，仍然连续
const fixed = normalizeItems([{ start: '不是时间', end: '24:00', activity: 'x' }])
continuous(fixed)

console.log('ALL NORMALIZE-CAP TESTS PASSED')

/**
 * smoke-usable-items.mjs —— 模型给出的可用段数要在使用 normalizeItems 补空之前检查。
 * 正例：4 段真内容（含截断捞回的）照旧解析成功。
 * 反例：空对象 / 只有起止没有活动 / 时间倒挂 / 段数不足 → 抛错，让 generateDay 走类型模板兜底。
 */
import assert from 'node:assert/strict'
import { parseSchedule } from '../lib/generate.js'

const item = (h, activity) => ({ start: `${String(h).padStart(2, '0')}:00`, end: `${String(h + 2).padStart(2, '0')}:00`, activity, location: '宿舍', detail: '细节' })
const four = [item(0, '睡觉'), item(7, '上课'), item(12, '吃饭'), item(19, '自习')]
const json = (items) => `{"title":"具体的一天啊","mood":"腿有点酸想躺着","items":${JSON.stringify(items)}}`

// 正例：4 段真内容
assert.equal(parseSchedule(json(four), '2026-12-01').items.length >= 4, true)

// 正例：截断后捞回 4 段仍能用
const cut = json(four).replace(/\]\s*}$/, ',')
assert.equal(parseSchedule(cut, '2026-12-01').items.length >= 4, true)

// 反例：空对象 / 无活动 / 倒挂 / 只有 3 段 —— 过去会被 normalizeItems 补成 12 段冒充 LLM 生成
for (const [label, items] of [
  ['空对象', [{}]],
  ['没有活动', four.map(({ activity, ...rest }) => rest)],
  ['时间倒挂', [{ ...four[0], start: '08:00', end: '07:00' }, ...four.slice(1)]],
  ['不足 4 段', four.slice(0, 3)],
]) {
  assert.throws(() => parseSchedule(json(items), '2026-12-01'), /至少 4 段|太短/, label)
}

console.log('ALL USABLE-ITEMS TESTS PASSED')

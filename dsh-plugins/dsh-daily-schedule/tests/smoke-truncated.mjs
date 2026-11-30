/**
 * smoke-truncated.mjs —— 模型输出被截断时的正例 / 反例。
 * 正例：已有 ≥4 段写完整，捞回来继续用（整日不再退回模板）。
 * 反例：段数不足、没有 items、根本没有 JSON —— 仍按解析失败抛错。
 */
import assert from 'node:assert/strict'
import { parseSchedule, salvageTruncated } from '../lib/generate.js'

const item = (h, m, activity) => ({ start: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`, end: `${String(h + 1).padStart(2, '0')}:${String(m).padStart(2, '0')}`, activity, location: '宿舍', detail: '写了一句具体的事' })
const six = [item(0, 0, '睡觉'), item(7, 0, '起床'), item(8, 0, '上课'), item(12, 0, '吃午饭'), item(19, 0, '自习'), item(23, 0, '洗澡')]
const head = `{"title":"被作业按在桌上的一天","mood":"腿有点酸，想早点躺下","items":[`
const cut = `${head}${six.slice(0, 5).map((x) => JSON.stringify(x)).join(',')},${JSON.stringify(six[5])},`

// 正例 1：截在最后一段之后，没有收尾的 ] }
const salvaged = salvageTruncated(cut)
assert.equal(salvaged.items.length, 6, '截断文本应捞回 6 段')
assert.equal(salvaged.title, '被作业按在桌上的一天')
assert.equal(salvaged.mood, '腿有点酸，想早点躺下')
const parsed = parseSchedule(cut, '2026-12-01')
assert.equal(parsed.items.length >= 6, true, 'parseSchedule 应接受截断文本')
assert.equal(parsed.title, '被作业按在桌上的一天')
assert.equal(parsed.items[0].start, '00:00')
assert.equal(parsed.items[parsed.items.length - 1].end, '24:00')

// 正例 2：尾逗号 + 有收尾括号、但整体 JSON 非法时也能捞回
const trailing = `${head}${six.map((x) => JSON.stringify(x)).join(',')},]}`
assert.equal(salvageTruncated(trailing).items.length, 6)

// 反例 1：只写完整 2 段，不够一天
const tooShort = `${head}${six.slice(0, 2).map((x) => JSON.stringify(x)).join(',')},`
assert.equal(salvageTruncated(tooShort), null)
assert.throws(() => parseSchedule(tooShort, '2026-12-01'), /解析失败/)

// 反例 2：没有 items 段
assert.equal(salvageTruncated('{"title":"t","mood":"m","oops":'), null)
assert.throws(() => parseSchedule('{"title":"t","mood":"m","oops":', '2026-12-01'), /解析失败/)

// 反例 3：根本没有 JSON
assert.throws(() => parseSchedule('模型只回了一句解释，没有对象', '2026-12-01'), /没有返回 JSON/)

// 反例 4：完整 JSON 仍走原路径，行为不变
const complete = `${head}${six.map((x) => JSON.stringify(x)).join(',')}]}`
assert.equal(parseSchedule(complete, '2026-12-01').items.length >= 6, true)

console.log('ALL TRUNCATED TESTS PASSED')

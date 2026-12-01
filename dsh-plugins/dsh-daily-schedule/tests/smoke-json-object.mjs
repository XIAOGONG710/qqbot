/**
 * smoke-json-object.mjs —— 模型在 JSON 后面补一句带 } 的说明时，整份日程不能作废。
 *
 * 以前用 lastIndexOf('}') 收尾：模型写完 JSON 又补一句「格式是 {"items":[...]} 这种}」，
 * lastIndexOf 抓到说明里的那个 }，JSON.parse 失败，这一天就退回模板了。
 */
import assert from 'node:assert/strict'
import { jsonObjectEnd, parseSchedule } from '../lib/generate.js'

// ── 函数本身 ──
const flat = '{"a":1}'
assert.equal(jsonObjectEnd(flat, 0), flat.length - 1, '平的对象')

const nested = '{"a":{"b":[1,2]},"c":3}'
assert.equal(jsonObjectEnd(nested, 0), nested.length - 1, '嵌套对象')

const braced = '{"a":"他说了}那句"}'
assert.equal(jsonObjectEnd(braced, 0), braced.length - 1, '字符串里的 } 不算')

const escaped = '{"a":"引号 \\" 后面还有一个 }"}'
assert.equal(jsonObjectEnd(escaped, 0), escaped.length - 1, '转义引号后不算')

assert.equal(jsonObjectEnd('{"a":1', 0), -1, '没闭合')
assert.equal(jsonObjectEnd('', 0), -1, '空串')
assert.equal(jsonObjectEnd('{}', -1), -1, '起点不合法')

// ── parseSchedule：尾部说明不影响 ──
const item = (h, m, activity) => ({
  start: `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
  end: `${String(h + 1).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
  activity,
  location: '宿舍',
  detail: '写了一句具体的事',
})
const six = [item(0, 0, '睡觉'), item(7, 0, '起床'), item(8, 0, '上课'), item(12, 0, '吃午饭'), item(19, 0, '自习'), item(23, 0, '洗澡')]
const body = JSON.stringify({ title: '被作业按在桌上的一天', mood: '腿有点酸，想早点躺下', items: six })

const plain = parseSchedule(body, '2026-12-01')
assert.equal(plain.title, '被作业按在桌上的一天')

// 尾部补一句带 } 的说明：这正是以前挂掉的形状
const tailed = `${body}\n以上。格式说明：{"items":[{"start":"08:00"}]} 这种}`
const parsed = parseSchedule(tailed, '2026-12-01')
assert.equal(parsed.title, '被作业按在桌上的一天', '尾部说明里的 } 不该吃掉整份日程')
assert.equal(parsed.items.filter((it) => it.activity).length >= 4, true, '段数应照常够一天')

console.log('smoke-json-object ALL PASSED')

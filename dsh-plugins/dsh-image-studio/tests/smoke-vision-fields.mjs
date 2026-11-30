/**
 * smoke-vision-fields.mjs —— 识图结果按配对括号取 JSON，不被尾部说明里的 } 带偏。
 * 正例：干净 JSON；JSON 后跟说明文字（含 }）；字符串里带 { } 的外貌描述。
 * 反例：没有 JSON / JSON 截断没有收尾 —— 照旧抛错。
 */
import assert from 'node:assert/strict'
import { parseFields } from '../lib/vision.js'

const obj = { name: '林梦瑶', aliases: ['梦瑶', '#瑶'], tags: '学生, 长发', description: '刘海有点碎，笑起来会露出虎牙' }

const clean = parseFields(JSON.stringify(obj))
assert.equal(clean.name, '林梦瑶')
assert.deepEqual(clean.aliases, ['梦瑶', '瑶'])
assert.deepEqual(clean.tags, ['学生', '长发'])

const withTail = parseFields(JSON.stringify(obj) + '\n说明：以上是识图结果}')
assert.equal(withTail.name, '林梦瑶', '尾部说明里的 } 不能被当成收尾')

const braces = parseFields(JSON.stringify({ ...obj, description: '她说“{括号}” 其实是口头禅' }))
assert.match(braces.description, /\{括号\}/, '字符串里的括号不能影响配对')

assert.throws(() => parseFields('模型只回了一句解释'), /不是 JSON/)
assert.throws(() => parseFields('{"name":"林梦瑶","tags":['), /不是 JSON/)

console.log('ALL VISION-FIELDS TESTS PASSED')

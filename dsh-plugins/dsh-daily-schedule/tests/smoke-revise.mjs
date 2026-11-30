/**
 * smoke-revise.mjs —— reviseDay 只把修订写回「本轮真正发给模型的那几段」。
 * 正例：模型把 "09:00" 写成 "9:00"（少前导零），归一化后仍要落到那段。
 * 反例 1：模型顺手编一段「将来」的 start，不能改未来段。
 * 反例 2：模型回一段本没发给它的陌生 start，不能改无关段。
 * 反例 3：facts 为空 / 没有可改的段，返回 null。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = mkdtempSync(path.join(os.tmpdir(), 'dsh-revise-'))
process.env.DSH_HOME = home

const { reviseDay } = await import('../lib/revise.js')
const { writeDay } = await import('../lib/store.js')
const { zonedNow, clock } = await import('../lib/time.js')

const now = zonedNow('Asia/Shanghai')
const past = clock(Math.max(0, now.minute - 120))     // 已过去、跟他有关
const future = clock(Math.min(1440, now.minute + 120)) // 将来、跟他有关
assert.notEqual(past, future, '测试时段要一前一后')

const item = (start, activity, detail) => ({ start, end: start, activity, location: '宿舍', detail })
const baseDay = {
  date: now.date,
  title: '测试的一天',
  mood: '还行',
  items: [
    item(past, '等他回消息', '原来猜的A'),
    item(future, '等他回消息', '原来猜的B'),
  ],
}
writeDay(baseDay)

// 正例 + 两个反例混在同一次模型返回里
const ask = async () => ({
  text: JSON.stringify({
    items: [
      { start: past.replace(/^0/, ''), detail: '真的回了：下午有实验' }, // 少前导零
      { start: future, detail: '不该改的将来段' },                       // 编了将来段
      { start: '12:34', detail: '不该改的陌生段' },                     // 陌生 start
    ],
  }),
})
const next = await reviseDay({ date: now.date, facts: '他真说了下午有实验', ask })
assert.ok(Array.isArray(next), '应返回改过的 items')
const byStart = (s) => next.find((it) => it.start === s)
assert.equal(byStart(past).detail, '真的回了：下午有实验', '正例：格式差前导零也要改到过去段')
assert.equal(byStart(future).detail, '原来猜的B', '反例：未来段不能被改')
assert.equal(next.some((it) => it.detail === '不该改的陌生段'), false, '反例：陌生 start 不生效')

// 反例 3：facts 空应返回 null，且不能调用模型
let called = false
const askSpy = async () => { called = true; return { text: '{}' } }
assert.equal(await reviseDay({ date: now.date, facts: '   ', ask: askSpy }), null, 'facts 空应返回 null')
assert.equal(called, false, 'facts 空不应调用模型')

// 反例 4：没有任何「已过去且跟他有关」的段时，返回 null，不调用模型
writeDay({ ...baseDay, items: [item(future, '等他回消息', '将来才发生')] })
called = false
assert.equal(await reviseDay({ date: now.date, facts: '他真说了话', ask: askSpy }), null, '无相关已过段应返回 null')
assert.equal(called, false, '无相关已过段不应调用模型')

console.log('ALL REVISE TESTS PASSED')

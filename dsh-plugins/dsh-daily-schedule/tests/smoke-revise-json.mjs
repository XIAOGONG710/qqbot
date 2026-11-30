/**
 * smoke-revise-json.mjs —— reviseDay 面对模型返回的烂 JSON 的边界。
 * 正例 1：JSON 截在半截（没有收尾 ] }），捞回已写完整的 item。
 * 正例 2：完整 JSON 后面跟一段说明文字（含 }），仍取到正确对象。
 * 反例 1：截得太早、一个完整 item 都没有 —— 照旧抛错。
 * 反例 2：根本没有 JSON —— 照旧抛错。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.DSH_HOME = mkdtempSync(path.join(os.tmpdir(), 'dsh-revise-json-'))
const { reviseDay } = await import('../lib/revise.js')
const { writeDay } = await import('../lib/store.js')
const { zonedNow, clock } = await import('../lib/time.js')

const now = zonedNow('Asia/Shanghai')
const past = clock(Math.max(0, now.minute - 120))
const item = (start, detail) => ({ start, end: start, activity: '等他回消息', location: '宿舍', detail })
writeDay({ date: now.date, title: '测试', mood: '还行', items: [item(past, '原来猜的')] })

const run = async (text) => reviseDay({ date: now.date, facts: '他说了话', ask: async () => ({ text }) })

// 正例 1：第一段写完整、第二段截在半截（用拼接避开模板字面量嵌套）
const truncated = '{"items":[' + JSON.stringify({ start: past, detail: '真的回了：下午有实验' })
  + ',' + '{"start":"10:00","detail":"还没写完"'
const got = await run(truncated)
assert.ok(got, '截断 JSON 应捞回完整段继续修订')
assert.equal(got[0].detail, '真的回了：下午有实验')

// 正例 2：完整 JSON + 尾部说明文字（里面带 }），不能抓错收尾
const withTail = '{"items":[' + JSON.stringify({ start: past, detail: '真的回了：他到了' }) + ']}\n说明：就这些}'
const got2 = await run(withTail)
assert.equal(got2[0].detail, '真的回了：他到了')

// 反例 1：截在第一个 item 写完之前
await assert.rejects(run('{"items":[{"start":"09:00","detail":'), /修订没有返回 JSON/)

// 反例 2：根本没有 JSON
await assert.rejects(run('模型只回了一句解释'), /修订没有返回 JSON/)

console.log('ALL REVISE-JSON TESTS PASSED')

/**
 * smoke-http-day.mjs —— 设置页保存日程时空数据不能抹掉已有的一天。
 * 正例：带 items 的正常保存照旧成功、内容更新。
 * 反例：items 缺失 / 空数组 / 非数组 → 400，且磁盘上那天一字未改。
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-http-day-'))
process.env.DSH_HOME = tmp
const store = await import('../lib/store.js')
const { createHandler } = await import('../lib/http.js')
const { normalizeItems } = await import('../lib/schedule.js')
const { zonedNow } = await import('../lib/time.js')
store.loadConfig()
const date = zonedNow('Asia/Shanghai').date
const original = { date, title: '原来的一天', mood: '还行', items: normalizeItems([
  { start: '00:00', end: '08:00', activity: '睡觉', location: '宿舍' },
  { start: '08:00', end: '24:00', activity: '上课', location: '教室' },
]) }
store.writeDay(original)

const srv = http.createServer(createHandler({}))
await new Promise((r) => srv.listen(0, '127.0.0.1', r))
const B = `http://127.0.0.1:${srv.address().port}/api/daily-schedule`
const post = async (body) => {
  const r = await fetch(`${B}/day`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: r.status, json: await r.json() }
}
const disk = () => JSON.parse(readFileSync(path.join(tmp, 'daily-schedule', 'days', `${date}.json`), 'utf8'))

// 反例：三种空数据都必须 400，且文件不变
for (const [label, body] of [
  ['缺 items', { date, title: '被抹掉' }],
  ['空数组', { date, items: [] }],
  ['非数组', { date, items: { start: '00:00', end: '24:00', activity: '睡觉' } }],
]) {
  const r = await post(body)
  assert.equal(r.status, 400, `${label} 应返回 400`)
  assert.equal(disk().title, '原来的一天', `${label} 不能改磁盘上的日程`)
}

// 正例：正常提交照旧成功
const good = { date, title: '改过的一天', items: [
  { start: '00:00', end: '08:00', activity: '睡觉', location: '宿舍' },
  { start: '08:00', end: '24:00', activity: '自习', location: '图书馆' },
] }
const ok = await post(good)
assert.equal(ok.status, 200)
assert.equal(disk().title, '改过的一天')
assert.ok(disk().items.some((it) => it.activity === '自习'))

srv.close()
console.log('ALL HTTP-DAY TESTS PASSED')

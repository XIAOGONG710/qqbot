// 「此刻」不许说谎：账（state.json + 课表）和日程冲突时以账为准，天气未知时不写天气。
// 用法：node tests/smoke-now.mjs
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-ds-now-'))
process.env.DSH_HOME = tmp

const store = await import('../lib/store.js')
const { normalizeItems } = await import('../lib/schedule.js')
const { injectionText } = await import('../lib/inject.js')
const { repoRoot, worldState } = await import('../lib/herfacts.js')

const root = repoRoot()
const w = worldState(root)
assert.ok(root && w, '要能读到仓库里的 state.json（本冒烟只读它）')
assert.equal(w.weatherUnknown, true, '当前账里天气未知')

const date = w.day
store.updateConfig({ timeZone: 'Asia/Shanghai', useHerWorld: true, imageStudio: false })
// 日程故意和账打架：午饭点写成「在公司写代码」，还带了天气描写。
store.writeDay({
  date,
  dayType: { id: 'schoolday', name: '上课日' },
  title: '', mood: '', source: 'test',
  items: normalizeItems([
    { start: '00:00', end: '11:45', activity: '睡觉', location: '宿舍' },
    { start: '11:45', end: '12:20', activity: '在公司写代码', location: '公司', detail: '今天有点阴，天气不错，阳光很好' },
    { start: '12:20', end: '24:00', activity: '睡觉', location: '宿舍' },
  ]),
})

const WEATHER = /晴天|阴天|多云|下雨|下雪|刮风|气温|温度|阳光|闷热|凉爽|降温|升温|暴雨|今天有点阴|天气不错/

// 1) 账里的午饭点：以账为准，且注入里没有任何天气描写。
const lunch = new Date(w.routine.meals.find((m) => m.kind === 'lunch').start)
let text = injectionText(store.getConfig(), lunch)
assert.match(text, /她正在：吃午饭（食堂）/, '饭点按账走')
assert.ok(!text.includes('在公司写代码'), '冲突时不能说日程那套')
assert.ok(!WEATHER.test(text), '天气未知时不许出现天气描写')

// 2) 账里的课表：上课点覆盖日程里的「睡觉」。
const cls = new Date(`${date}T02:00:00Z`) // 上海 10:00，落在 09:55–11:15 那节课
text = injectionText(store.getConfig(), cls)
assert.match(text, /她正在：上.+（知行楼.+）/, '课表按账走')
assert.ok(!/她正在：睡觉/.test(text), '上课时间不能说在睡觉')

// 3) 关掉 useHerWorld 就退回原版：日程怎么写就怎么说。
store.updateConfig({ useHerWorld: false })
text = injectionText(store.getConfig(), lunch)
assert.match(text, /她正在：在公司写代码（公司）/), '关掉后退回日程原文'
store.updateConfig({ useHerWorld: true })

console.log('ALL NOW TESTS PASSED')

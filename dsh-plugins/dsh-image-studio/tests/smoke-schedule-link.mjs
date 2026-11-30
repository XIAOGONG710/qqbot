/**
 * smoke-schedule-link.mjs —— 生图读日程时的时区一致性。
 * 正例：config 的 timeZone 留空，按日程插件的默认值 Asia/Shanghai 找到跨零点的那天。
 * 反例：那个时刻没有覆盖段、时区写成无效值、联动关掉 —— 都返回 null / 回退默认值。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 故意让系统时区不是中国时区：老代码用系统时区就会读成另一天的日程文件。
process.env.TZ = 'UTC'

const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-image-sched-'))
mkdirSync(path.join(root, 'days'), { recursive: true })
const cfg = { enabled: true, imageStudio: true, timeZone: '' }
writeFileSync(path.join(root, 'config.json'), JSON.stringify(cfg), 'utf8')
const day = { date: '2026-12-02', items: [{ start: '00:00', end: '01:00', activity: '睡觉', outfit: '厚卫衣' }] }
writeFileSync(path.join(root, 'days', '2026-12-02.json'), JSON.stringify(day), 'utf8')

const { __setScheduleRootForTest, currentScheduleItem, scheduleTimeZone } = await import('../lib/schedule-link.js')
__setScheduleRootForTest(root)

// 正例：16:30Z = 上海 12-02 00:30，UTC 仍是 12-01 —— 必须按上海日期找到 12-02
const at = new Date('2026-12-01T16:30:00Z')
const cur = currentScheduleItem(at)
assert.ok(cur, '跨零点时应找到上海那天的日程')
assert.equal(cur.date, '2026-12-02', '日期按 Asia/Shanghai 算，不是系统时区')
assert.equal(cur.item.outfit, '厚卫衣')

// 反例：上海 01:30 已过这段，没有覆盖 → null
assert.equal(currentScheduleItem(new Date('2026-12-01T17:30:00Z')), null)

// 时区回退：空 / 无效 → Asia/Shanghai；有效值原样保留
assert.equal(scheduleTimeZone({ timeZone: '' }), 'Asia/Shanghai')
assert.equal(scheduleTimeZone({ timeZone: '   ' }), 'Asia/Shanghai')
assert.equal(scheduleTimeZone({ timeZone: 'Not/AZone' }), 'Asia/Shanghai')
assert.equal(scheduleTimeZone({ timeZone: ' America/New_York ' }), 'America/New_York')
assert.equal(scheduleTimeZone({}), 'Asia/Shanghai')

console.log('ALL SCHEDULE-LINK TESTS PASSED')

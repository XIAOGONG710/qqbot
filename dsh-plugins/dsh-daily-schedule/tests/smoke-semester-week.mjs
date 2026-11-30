/**
 * smoke-semester-week.mjs —— 学期周数跨夏令时不能少算一周。
 * 正例：美国东部 2026-03-02 → 03-09 中间跳过一小时，仍应是第 2 周。
 * 反例：开学那周是第 1 周、开学前是第 0 周；秋季回拨那周仍是第 2 周。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 故意用一个有夏令时的时区：本地零点之差跨 3 月那周只有 23 小时。
process.env.TZ = 'America/New_York'

const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-semester-'))
const src = path.join(root, 'characters', 'linmengyao', 'source')
mkdirSync(src, { recursive: true })
writeFileSync(path.join(src, 'schedule.yml'), [
  'semester:',
  '  start: 2026-03-02',
  'periods:',
  '  1-2: 08:00-09:30',
  'courses:',
  '  - name: 第一周课',
  '    day: 1',
  '    slot: 1-2',
  '    room: 教101',
  '    weeks: 1',
  '  - name: 第二周课',
  '    day: 1',
  '    slot: 1-2',
  '    room: 教102',
  '    weeks: 2',
].join('\n') + '\n', 'utf8')

const { timetable } = await import('../lib/herfacts.js')
const names = (d) => timetable(root, d).map((c) => c.name)

assert.deepEqual(names('2026-03-09'), ['第二周课'], '跨夏令时后应是第 2 周（老代码会算成第 1 周）')
assert.deepEqual(names('2026-03-02'), ['第一周课'], '开学当周是第 1 周')
assert.deepEqual(names('2026-03-01'), [], '开学前是第 0 周，两门课都不该出现')

// 秋季回拨那周不能被带偏（11-02 周一开学，11-09 周一第 2 周，中间跨 11-01 回拨）
const fallRoot = path.join(root, 'fall-root')
mkdirSync(path.join(fallRoot, 'characters', 'linmengyao', 'source'), { recursive: true })
writeFileSync(path.join(fallRoot, 'characters', 'linmengyao', 'source', 'schedule.yml'), [
  'semester:', '  start: 2026-11-02', 'periods:', '  1-2: 08:00-09:30', 'courses:',
  '  - name: 回拨后第二周', '    day: 1', '    slot: 1-2', '    room: 教103', '    weeks: 2',
].join('\n') + '\n', 'utf8')
assert.deepEqual(timetable(fallRoot, '2026-11-09').map((c) => c.name), ['回拨后第二周'])

console.log('ALL SEMESTER-WEEK TESTS PASSED')

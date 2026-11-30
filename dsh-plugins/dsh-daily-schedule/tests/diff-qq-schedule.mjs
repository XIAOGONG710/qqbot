// 诊断脚本（不改任何代码 / 数据）：拿真实 state.json + 当天课表算「此刻」，
// 和日程里那一刻的 activity 比对；不一致就把两边原文打出来。
// 用法：node tests/diff-qq-schedule.mjs [ISO 时间，默认用 state.json 的 at]
import { DEFAULT_DAY_TYPES, getConfig, readDay } from '../lib/store.js'
import { repoRoot, timetable, worldState } from '../lib/herfacts.js'
import { alignMeals } from '../lib/generate.js'
import { findItem, pickDayType, templateItems } from '../lib/schedule.js'
import { clock, parseClock, zonedNow } from '../lib/time.js'

const root = repoRoot()
const w = worldState(root)
if (!w) {
  console.log('读不到仓库里的 state.json，没法比。')
  process.exit(0)
}
const tz = getConfig().timeZone || 'Asia/Shanghai'
const now = process.argv[2] ? new Date(process.argv[2]) : new Date(w.at)
const first = zonedNow(tz, now)
const date = first.date
// 机器上可能还没装插件、没有存过日程；那就拿插件自己的兜底模板来比，并标明来源。
const saved = readDay(date)
const daySource = saved ? '已存日程' : '兜底模板 + 账上的饭点（机器上还没有当天的日程文件）'
const day = saved || { items: alignMeals(templateItems(pickDayType(DEFAULT_DAY_TYPES, date)), getConfig(), date) }

const MEAL = { lunch: '午饭', dinner: '晚饭' }
const WHERE = { canteen: '食堂', takeout: '外卖' }
function accountAt(dateKey, minute) {
  if (w.day !== dateKey) return null
  for (const meal of w.routine?.meals ?? []) {
    if (!meal?.start || !meal?.end) continue
    const a = zonedNow(tz, new Date(meal.start))
    const b = zonedNow(tz, new Date(meal.end))
    if (a.date !== dateKey || b.date !== dateKey || minute < a.minute || minute >= b.minute) continue
    const text = `${MEAL[meal.kind] || '吃东西'}（${WHERE[meal.where] || '宿舍'}）${meal.dish ? `，${meal.dish}` : ''}`
    return { text, source: 'state.json 的 routine.meals' }
  }
  for (const c of timetable(root, dateKey)) {
    const a = parseClock(c.from)
    const b = parseClock(c.to)
    if (a === null || b === null || minute < a || minute >= b) continue
    return { text: `上${c.name}${c.room ? `（${c.room}）` : ''}`, source: '当天课表' }
  }
  return null
}

const times = [
  { label: 'state.json 的 at', date: first.date, minute: first.minute },
  ...(w.routine?.meals ?? []).map((m) => {
    const z = zonedNow(tz, new Date(m.start))
    return { label: `饭点 ${MEAL[m.kind] || m.kind}`, date: z.date, minute: z.minute }
  }),
  ...timetable(root, date).map((c) => ({ label: `上课 ${c.from}`, date, minute: parseClock(c.from) })),
]

let checked = 0
let conflicts = 0
for (const t of times) {
  if (t.minute === null) continue
  const acc = accountAt(t.date, t.minute)
  if (!acc) continue
  const idx = findItem(day, t.minute)
  const it = idx >= 0 ? day.items[idx] : null
  const scheduleText = it ? `${it.start}–${it.end} ${it.activity}${it.location ? `（${it.location}）` : ''}` : '（那一刻日程没写）'
  checked++
  // 日程只写了笼统的「上课」、账上写的是具体哪门课，不算打架，只是不够细。
  const genericClass = it && /^上课$/.test(String(it.activity)) && /^上.+/.test(acc.text)
  const core1 = String(it?.activity ?? '').replace(/^[吃上]/, '')
  const core2 = acc.text.replace(/^[吃上]/, '')
  const sameMeal = core1 && core2 && (core2.includes(core1) || core1.includes(core2)) && (!it.location || acc.text.includes(it.location))
  const hit = it && (genericClass || sameMeal || String(it.activity).includes(acc.text) || acc.text.includes(String(it.activity)))
  if (hit) continue
  conflicts++
  console.log(`[冲突] ${t.date} ${clock(t.minute)}（${t.label}）`)
  console.log(`  账：${acc.text}  ← ${acc.source}`)
  console.log(`  日程：${scheduleText}  ← ${daySource}`)
}
console.log(`合计：比了 ${checked} 个账上时刻，冲突 ${conflicts} 个。（时区 ${tz}；账那天 ${w.day}）`)

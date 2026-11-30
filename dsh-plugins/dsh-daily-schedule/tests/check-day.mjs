/**
 * check-day.mjs —— 日程断言脚本（第 0 步写死，写完不再改规则 / 阈值）。
 *
 * 用法：node tests/check-day.mjs <date> <jsonfile>
 *   <date>     2026-12-01 或 12-01（后者补成 2026-）
 *   <jsonfile> 相对当前工作目录的 out-*.json
 *
 * 数据来源只用 lib/herfacts.js 的 timetable(root, date) / worldState(root)。
 * 账读不到、或账那天不是被检查的那天时，所有依赖账的规则（C5/C8/C9）跳过。
 * 逐条打印 PASS/FAIL C1 … C12，有任何 FAIL 退出码 1。
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { repoRoot, timetable, worldState } from '../lib/herfacts.js'
import { parseClock, zonedNow } from '../lib/time.js'

const [, , dateArg = '', fileArg = ''] = process.argv
const date = /^\d{4}-/.test(dateArg) ? dateArg : `2026-${dateArg}`
const file = path.resolve(process.cwd(), fileArg)

const root = repoRoot()
const classes = timetable(root, date)
const world = worldState(root)
let day
try {
  day = JSON.parse(readFileSync(file, 'utf8'))
} catch (e) {
  console.log(`FAIL LOAD ${fileArg}: ${e.message}`)
  process.exit(1)
}
const items = Array.isArray(day?.items) ? day.items : []
const times = (it) => [parseClock(it?.start), parseClock(it?.end)]
const val = (v) => String(v ?? '')
const has = (it, re) => re.test(`${val(it.activity)} ${val(it.location)} ${val(it.detail)}`)

// 账上 UTC 时刻换算到她所在时区（Asia/Shanghai），和 generate.js / alignMeals 一致。
const local = (iso) => zonedNow('Asia/Shanghai', new Date(iso)).minute

const results = []
const check = (id, ok, why) => {
  results.push({ id, ok: !!ok })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id}${ok ? '' : ` ${why}`}`)
}

// C1 24 小时连续：00:00 起、24:00 止，相邻段 end === 下一段 start，无重叠无空洞。
// 依据：buildPrompt 的【要求】第一条与 normalizeItems 的契约——items 覆盖整日且互不重叠。
{
  const bad = []
  if (!items.length) bad.push('没有任何段')
  else {
    if (val(items[0].start) !== '00:00') bad.push(`首段 start=${val(items[0].start)}`)
    if (val(items[items.length - 1].end) !== '24:00') bad.push(`末段 end=${val(items[items.length - 1].end)}`)
    for (let i = 0; i < items.length; i++) {
      const [s, e] = times(items[i])
      if (s === null || e === null || e <= s) bad.push(`第 ${i + 1} 段时间非法 ${val(items[i].start)}-${val(items[i].end)}`)
      if (i > 0 && val(items[i].start) !== val(items[i - 1].end)) bad.push(`第 ${i}→${i + 1} 段断口/重叠：${val(items[i - 1].end)} vs ${val(items[i].start)}`)
    }
  }
  check('C1', bad.length === 0, bad.join('；'))
}

// C2 段数 12–20。依据：buildPrompt「一般 12–20 段」，太少不像一整天、太多像流水线。
check('C2', items.length >= 12 && items.length <= 20, `段数 ${items.length}，要求 12–20`)

// C3 时间格式 HH:MM（24 进制）；最后一段 end 必须 24:00，其它段不许出现 24:00 作为 start。
// 依据：buildPrompt「时间连续、不重叠，24 小时制 HH:MM，最后一段 end 写 24:00」。
{
  const fmt = /^([01]\d|2[0-4]):[0-5]\d$/
  const bad = []
  for (let i = 0; i < items.length; i++) {
    if (!fmt.test(val(items[i].start)) || !fmt.test(val(items[i].end))) bad.push(`第 ${i + 1} 段格式 ${val(items[i].start)}-${val(items[i].end)}`)
    if (val(items[i].start) === '24:00') bad.push(`第 ${i + 1} 段 start=24:00`)
    if (i < items.length - 1 && val(items[i].end) === '24:00') bad.push(`第 ${i + 1} 段提前结束于 24:00`)
  }
  if (items.length && val(items[items.length - 1].end) !== '24:00') bad.push('最后一段 end 不是 24:00')
  check('C3', bad.length === 0, bad.join('；'))
}

// C4 课表对齐：timetable() 的每节课，from–to 必须被同一段完整覆盖；location 含教室（楼名），
// activity 不许写成别的事（在图书馆自习 / 睡觉 / 吃饭 之类都不算上课）。
// 依据：dayFacts 把课当硬事实照账写，model 常把上课时间写成「在图书馆自习」。
{
  const bad = []
  const other = /自习|图书馆|睡觉|吃饭|喂猫|刷手机|逛街|打游戏|回宿舍/
  for (const c of classes) {
    const cs = parseClock(c.from)
    const ce = parseClock(c.to)
    const building = val(c.room).replace(/\d.*$/, '').trim()
    const hit = items.some((it) => {
      const [s, e] = times(it)
      const act = val(it.activity)
      return s !== null && e !== null && s <= cs && e >= ce
        && (!building || val(it.location).includes(building))
        && /上课|课/.test(act) && !other.test(act)
    })
    if (!hit) bad.push(`${c.from}-${c.to} ${c.name}（${c.room || '教室'}）没有完整覆盖的上课段`)
  }
  check('C4', bad.length === 0, `账上 ${classes.length} 节课未对齐：${bad.join('；')}`)
}

// C5 账上饭点：仅当 worldState().day === date 且 routine.meals 非空时检查。
// 每顿饭区间必须被一段覆盖，activity 含「吃」，location 与 where 对应。
// 依据：alignMeals / dayFacts 的「账上饭点优先于日程」；账不是那天就没法断言。
{
  const meals = world?.routine?.meals ?? []
  if (world?.day !== date || !meals.length) {
    check('C5', true, '跳过（账非当天或无饭点）')
  } else {
    const place = { canteen: '食堂', takeout: '外卖', home: '宿舍' }
    const bad = []
    for (const m of meals) {
      if (!m?.start || !m?.end) continue
      const a = local(m.start)
      const b = local(m.end)
      const where = place[m.where] || '食堂'
      const hit = items.some((it) => {
        const [s, e] = times(it)
        return s !== null && e !== null && s <= a && e >= b && /吃/.test(val(it.activity)) && val(it.location).includes(where)
      })
      if (!hit) bad.push(`${val(m.kind)} ${val(m.start)}–${val(m.end)} 需 ${where} 吃`)
    }
    check('C5', bad.length === 0, bad.join('；'))
  }
}

// C6 天气未知不许编：仅当 worldState().weatherUnknown === true 时检查——
// 全天 activity/detail/location 不许出现 晴、阴、雨、雪、风、降温、升温、气温、度。
// 依据：dayFacts 明说「天气没取到，别自己编」，inject.js 的 stripWeather 也是这条。
{
  if (world?.weatherUnknown === true) {
    const re = /晴|阴|雨|雪|风|降温|升温|气温|度/
    const bad = []
    items.forEach((it, i) => {
      for (const k of ['activity', 'detail', 'location']) if (re.test(val(it[k]))) bad.push(`第 ${i + 1} 段 ${k}="${val(it[k])}"`)
    })
    check('C6', bad.length === 0, bad.join('；'))
  } else {
    check('C6', true, '跳过（账未标天气未知）')
  }
}

// C7 禁用词：全文（title / mood / items 所有字段）不许出现「按照日程」「计划表」「根据安排」「时间表」「schedule」。
// 依据：inject.js / voice.js 的说话方式——她按自己的生活说，不说「按照日程…」。
{
  const bad = JSON.stringify(day).match(/按照日程|计划表|根据安排|时间表|schedule/ig) || []
  check('C7', bad.length === 0, `出现禁用词：${[...new Set(bad)].join('、')}`)
}

// C8 作业：仅当账那天是当天（worldState().day === date），homework[] 里 due 落在该日的，
// 必须有一段 activity 含「作业」且该段 start 早于 due 时刻。
// 依据：dayFacts 把没做的作业当硬事实写进【她这天的事实】。
{
  if (world?.day !== date) {
    check('C8', true, '跳过（账非当天）')
  } else {
    const bad = []
    for (const hw of world.homework ?? []) {
      if (hw.done) continue
      if (local(hw.due) === undefined || zonedNow('Asia/Shanghai', new Date(hw.due)).date !== date) continue
      const due = local(hw.due)
      const hit = items.some((it) => /作业/.test(val(it.activity)) && parseClock(it.start) !== null && parseClock(it.start) < due)
      if (!hit) bad.push(`${val(hw.course)} ${val(hw.due)} 之前没有作业段`)
    }
    check('C8', bad.length === 0, bad.join('；'))
  }
}

// C9 喂猫：仅当账那天当天且 cat.today 存在（{later} 或 {fed}）时，
// 当天必须有含「喂」+「猫」或「土豆」的段。依据：dayFacts 的「楼下的猫」硬事实。
{
  if (world?.day !== date || !world?.cat?.today) {
    check('C9', true, '跳过（账非当天或猫无当日安排）')
  } else {
    const hit = items.some((it) => /喂/.test(val(it.activity)) && /猫|土豆/.test(val(it.activity)))
    check('C9', hit, '当天没有喂猫段')
  }
}

// C10 睡觉：00:00–07:00 内至少累计 5 小时（300 分钟）含「睡觉」的段。
// 依据：buildPrompt「睡觉时间合理」与 schedule.yml 的作息；只看早上这一段窗口。
{
  let mins = 0
  for (const it of items) {
    if (!/睡觉/.test(val(it.activity))) continue
    const [s, e] = times(it)
    if (s === null || e === null) continue
    mins += Math.max(0, Math.min(e, 420) - Math.max(s, 0))
  }
  check('C10', mins >= 300, `00:00–07:00 睡觉累计 ${mins} 分钟，要求 ≥300`)
}

// C11 合季节：11/12/1/2/3 月不许出现 短袖、短裤、凉鞋、T恤单穿；
// 6/7/8/9 月不许出现 羽绒服、棉袄、毛衣。依据：12 月写短袖是真实模型常犯的毛病。
{
  const month = Number(date.slice(5, 7))
  const text = JSON.stringify(day)
  let bad = []
  if ([11, 12, 1, 2, 3].includes(month)) {
    bad = text.match(/短袖|短裤|凉鞋|T恤单穿/g) || []
  } else if ([6, 7, 8, 9].includes(month)) {
    bad = text.match(/羽绒服|棉袄|毛衣/g) || []
  }
  check('C11', bad.length === 0, `${month} 月出现反季衣物：${[...new Set(bad)].join('、')}`)
}

// C12 质量：detail 非空率 ≥80%，每条 activity 长度 ≤14 字。
// 依据：buildPrompt 要求 detail 写状态/小插曲让一天有活人感，activity 写在做什么（10 字以内）。
{
  const filled = items.filter((it) => val(it.detail).trim()).length
  const rate = items.length ? filled / items.length : 0
  const tooLong = items.map((it) => [...val(it.activity)].length).filter((n) => n > 14).length
  check('C12', rate >= 0.8 && tooLong === 0, `detail 非空率 ${(rate * 100).toFixed(0)}%（${filled}/${items.length}），超长 activity ${tooLong} 条`)
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${date}：${results.length - failed.length}/${results.length} PASS${failed.length ? `，失败：${failed.map((r) => r.id).join(' ')}` : '，全绿'}`)
process.exit(failed.length ? 1 : 0)

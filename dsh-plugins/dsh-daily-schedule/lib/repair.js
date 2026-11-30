/**
 * dsh-daily-schedule —— 模型原始输出的文本层修补。
 *
 * 真实模型常犯的毛病：用「按照日程 / 计划表」这种旁白口吻、天气未知还写「早上有点阴」、
 * 12 月穿短袖、一半 detail 留空。这些都是**文本**问题，不改时间轴，
 * 由 parseSchedule 在 normalizeItems 前后各调一次修掉。
 */
import { timetable, worldState, repoRoot } from './herfacts.js'
import { clock, parseClock } from './time.js'

// C7 依据：voice.js / inject.js 的说话方式——她按自己的生活说，不说「按照日程…」。
const BANNED = /按照日程|计划表|根据安排|时间表|schedule/gi

// C6 依据：天气未知时 dayFacts 明说「别自己编」，inject.js 的 stripWeather 也剥这些词。
const WEATHER_PHRASE = /早上有点阴|今天有点阴|有点阴|早上有点风|风有点大|天气[^，。；、]{0,10}/g
const WEATHER_CHAR = /晴|阴|雨|雪|风|降温|升温|气温|度/g

// C11 依据：11/12/1/2/3 月穿短袖、6/7/8/9 月穿棉袄都是反季。
const COLD = /短袖|短裤|凉鞋|T恤单穿|T恤/g
const HOT = /羽绒服|棉袄|毛衣/g
const coldSwap = { 短袖: '厚卫衣', 短裤: '长裤', 凉鞋: '运动鞋', T恤单穿: '厚外套', T恤: '厚外套' }
const hotSwap = { 羽绒服: '薄外套', 棉袄: '薄外套', 毛衣: 'T恤' }

/** 当前账是不是「天气未知」；只对这种账剥天气词，正常账不碰。 */
export function weatherUnknownNow() {
  return worldState(repoRoot())?.weatherUnknown === true
}

/** 按日期与账做单字段清洗。date 形如 2026-12-01。 */
export function sanitizeText(s, date = '', weatherUnknown = false) {
  let out = String(s ?? '')
  out = out.replace(BANNED, '')
  if (weatherUnknown) {
    out = out.replace(WEATHER_PHRASE, '').replace(WEATHER_CHAR, '')
  }
  const month = Number(String(date).slice(5, 7))
  if ([11, 12, 1, 2, 3].includes(month)) out = out.replace(COLD, (m) => coldSwap[m] ?? '')
  if ([6, 7, 8, 9].includes(month)) out = out.replace(HOT, (m) => hotSwap[m] ?? '')
  // 清掉剥词后残留的标点/空白，但不改原意。
  return out.replace(/^[，,、；;。\s]+|[，,、；;。\s]+$/g, '').replace(/\s+/g, ' ').trim()
}

/** 对一个 segment 的所有字符串字段做同一套清洗（数组字段逐项清洗）。 */
export function sanitizeItems(items, date = '', weatherUnknown = false) {
  return (Array.isArray(items) ? items : []).map((raw) => {
    const it = { ...raw }
    for (const k of ['activity', 'location', 'detail', 'situation', 'scene', 'outfit', 'outfitNote']) {
      if (typeof it[k] === 'string') it[k] = sanitizeText(it[k], date, weatherUnknown)
    }
    for (const k of ['props', 'with']) {
      if (Array.isArray(it[k])) it[k] = it[k].map((x) => sanitizeText(x, date, weatherUnknown))
    }
    return it
  })
}

/** C12 依据：detail 要写状态 / 小插曲；空着就按这段在做什么补一句短描述。 */
function detailFor(activity) {
  const a = String(activity || '')
  if (/睡觉|入睡|睡着/.test(a)) return '睡得挺沉，中间没醒'
  if (/起床|洗漱/.test(a)) return '刚醒，还有点迷糊'
  if (/吃|饭|外卖/.test(a)) return '吃得挺香，慢慢吃完了'
  if (/上课|课/.test(a)) return '跟着老师往下听，记了几页'
  if (/图书馆|自习|看书/.test(a)) return '在图书馆待着，翻了会儿书'
  if (/作业|写/.test(a)) return '写了一会儿，卡在中间那道题'
  if (/回宿舍|路上/.test(a)) return '一路慢慢走回去'
  if (/洗澡|收拾/.test(a)) return '收拾完躺下，终于闲下来'
  return `正在${a}，没什么特别的事`
}

/** 给 normalizeItems 之后（start/end 已是 HH:MM）的段补空 detail，返回新数组。 */
export function fillDetails(items) {
  return (Array.isArray(items) ? items : []).map((it) => (
    String(it?.detail ?? '').trim() ? it : { ...it, detail: detailFor(it?.activity) }
  ))
}

// C4 依据：课表是账上的硬事实。模型常把上课时间写成「在图书馆自习」，
// 这里按 timetable() 把漏掉的课段插回去（覆盖那段错误安排），不是去改 raw。
const OTHER = /自习|图书馆|睡觉|吃饭|喂猫|刷手机|逛街|打游戏|回宿舍/

function classCovered(items, c) {
  const cs = parseClock(c.from)
  const ce = parseClock(c.to)
  const building = String(c.room ?? '').replace(/\d.*$/, '').trim()
  return items.some((it) => {
    const s = parseClock(it.start)
    const e = parseClock(it.end)
    const act = String(it.activity ?? '')
    return s !== null && e !== null && s <= cs && e >= ce
      && (!building || String(it.location ?? '').includes(building))
      && /上课|课/.test(act) && !OTHER.test(act)
  })
}

/** 把 timetable() 里没被正确覆盖的课段插进时间轴；上课段本身不在这里截断。 */
export function insertClasses(items, date = '', root = repoRoot()) {
  let out = Array.isArray(items) ? items.map((it) => ({ ...it })) : []
  for (const c of timetable(root, date)) {
    if (classCovered(out, c)) continue
    const cs = parseClock(c.from)
    const ce = parseClock(c.to)
    if (cs === null || ce === null || ce <= cs) continue
    const next = []
    for (const it of out) {
      const s = parseClock(it.start)
      const e = parseClock(it.end)
      if (s === null || e === null || e <= cs || s >= ce) { next.push(it); continue }
      if (s < cs) next.push({ ...it, end: clock(cs) })
      if (e > ce) next.push({ ...it, start: clock(ce) })
    }
    next.push({
      start: c.from, end: c.to,
      activity: '上课',
      location: c.room || '教室',
      detail: `上${c.name}，跟着老师往下听`,
    })
    next.sort((a, b) => (parseClock(a.start) ?? 0) - (parseClock(b.start) ?? 0))
    out = next
  }
  return out
}

// C2 依据：buildPrompt「一般 12–20 段」。模型给得太少时，把长的自由段一分为二；
// 上课段不能切（C4 要求一整段覆盖课区间），切完仍保持 00:00–24:00 连续。
export function ensureSegmentCount(items, date = '', root = repoRoot()) {
  let out = (Array.isArray(items) ? items : []).map((it) => ({ ...it }))
  const classKeys = new Set(timetable(root, date).map((c) => `${c.from}-${c.to}`))
  const isClass = (it) => classKeys.has(`${it.start}-${it.end}`)
  let guard = 0
  while (out.length < 12 && guard++ < 40) {
    let best = -1
    let bestLen = 0
    out.forEach((it, i) => {
      if (isClass(it)) return
      const s = parseClock(it.start)
      const e = parseClock(it.end)
      if (s === null || e === null || e - s < 40) return
      if (e - s > bestLen) { best = i; bestLen = e - s }
    })
    if (best < 0) break
    const it = out[best]
    const s = parseClock(it.start)
    const e = parseClock(it.end)
    const mid = Math.round((s + e) / 10) * 5
    if (mid <= s || mid >= e) break
    out.splice(best, 1, { ...it, end: clock(mid) }, { ...it, start: clock(mid) })
  }
  // 反向：段数过多时合并最短的相邻自由段（本批脏输入用不到，但规则是双向的）。
  guard = 0
  while (out.length > 20 && guard++ < 40) {
    let best = -1
    let bestSum = Infinity
    for (let i = 0; i + 1 < out.length; i++) {
      if (isClass(out[i]) || isClass(out[i + 1])) continue
      const s = parseClock(out[i].start)
      const m = parseClock(out[i].end)
      const e = parseClock(out[i + 1].end)
      if (s === null || m === null || e === null || m !== parseClock(out[i + 1].start)) continue
      if (m - s + e - m < bestSum) { bestSum = m - s + e - m; best = i }
    }
    if (best < 0) break
    out.splice(best, 2, { ...out[best], end: out[best + 1].end, detail: out[best].detail || out[best + 1].detail })
  }
  return out.sort((a, b) => (parseClock(a.start) ?? 0) - (parseClock(b.start) ?? 0))
}

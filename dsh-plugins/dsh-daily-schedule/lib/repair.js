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

const dur = (it) => {
  const s = parseClock(it?.start), e = parseClock(it?.end)
  return s !== null && e !== null && e > s ? e - s : 0
}

/** C15：课区间已被「上课」段覆盖时，把那段也改成带课名（insertClasses 只补漏掉的课）。 */
export function nameClasses(items, date = '', root = repoRoot()) {
  const classes = timetable(root, date)
  if (!classes.length) return items
  const out = (Array.isArray(items) ? items : []).map((it) => ({ ...it }))
  for (const c of classes) {
    const cs = parseClock(c.from), ce = parseClock(c.to)
    if (cs === null || ce === null) continue
    const idx = out.findIndex((it) => {
      const s = parseClock(it.start), e = parseClock(it.end)
      return s !== null && e !== null && s <= cs && e >= ce && /课/.test(String(it.activity ?? ''))
    })
    if (idx < 0) continue
    const it = out[idx]
    if (!String(it.activity ?? '').includes(c.name)) it.activity = `${c.name}课`
    if (!String(it.location ?? '').includes(String(c.room ?? '').replace(/\d.*$/, '').trim())) it.location = c.room || it.location
  }
  return out
}

/** C14：不足 15 分钟的段并进相邻的正式段；上课段不碰（并进去会改掉课的起止）。 */
export function fixShortSegments(items, date = '', root = repoRoot()) {
  let out = (Array.isArray(items) ? items : []).map((it) => ({ ...it }))
  const classKeys = new Set(timetable(root, date).map((c) => `${c.from}-${c.to}`))
  const isClass = (it) => classKeys.has(`${it.start}-${it.end}`) || /课$/.test(String(it.activity ?? ''))
  let guard = 0
  while (guard++ < 30) {
    const idx = out.findIndex((it) => { const d = dur(it); return d > 0 && d < 15 })
    if (idx < 0) break
    const prev = idx > 0 ? out[idx - 1] : null
    const next = idx + 1 < out.length ? out[idx + 1] : null
    const ok = (x) => !!x && !isClass(x)
    let target = null
    if (ok(prev) && ok(next)) target = dur(prev) >= dur(next) ? 'prev' : 'next'
    else if (ok(next)) target = 'next'
    else if (ok(prev)) target = 'prev'
    else target = next ? 'next' : null // 两边都是课，只能并进一边；往前并会改课的结束，往后并会改课的开始，都仍覆盖该课
    if (!target) break
    if (target === 'prev') { out[idx - 1].end = out[idx].end; out.splice(idx, 1) }
    else { out[idx + 1].start = out[idx].start; out.splice(idx, 1) }
  }
  return out
}

/** C16/C19：工作日不出现「家」；所有睡觉段按通常住处（宿舍）统一。 */
export function fixLocations(items, date = '') {
  const wd = new Date(`${date}T00:00:00`).getDay()
  const workday = wd >= 1 && wd <= 5
  return (Array.isArray(items) ? items : []).map((it) => {
    const next = { ...it }
    if (workday) {
      for (const k of ['activity', 'location']) {
        if (typeof next[k] === 'string') next[k] = next[k].replace(/家/g, '宿舍')
      }
    }
    if (/睡觉/.test(String(next.activity ?? ''))) next.location = '宿舍'
    return next
  })
}

function whenLabel(start) {
  const v = parseClock(start)
  if (v === null) return '那时'
  const h = Math.floor(v / 60), m = v % 60
  const period = h === 0 ? '半夜' : h < 5 ? '凌晨' : h < 12 ? '早上' : h < 13 ? '中午' : h < 18 ? '下午' : '晚上'
  const hh = h === 0 ? 12 : h > 12 ? h - 12 : h
  return `${period}${hh}点${m ? `${m}分` : ''}`
}

/** C18：detail 按「时段 + 这段在做什么 + 具体细节」重写；时段不同就不会撞句。 */
export function rewriteDetails(items, date = '', root = repoRoot()) {
  const classes = timetable(root, date)
  return (Array.isArray(items) ? items : []).map((it) => {
    const a = String(it.activity ?? '')
    const w = whenLabel(it.start)
    const orig = String(it.detail ?? '').trim()
    // 模型自己写的 detail 一律保留：后处理只补空，不许把好句子换成模板句，
    // 那等于把生成层降级成第二个模板生成器。
    if (orig) return it
    const c = classes.find((x) => a.includes(x.name))
    // 睡不醒的几段按各自活动写，别连着三句「醒着躺了会儿」（C18 要的是真不重复）。
    const wake = {
      赖床收拾: '收拾了一下才从床上起来',
      醒了躺会儿: '醒了没马上起，躺着发了会儿呆',
      翻身没起来: '翻了个身又眯了会儿',
      眯了个回笼觉: '眯了个回笼觉，醒得有点懵',
      半睡半醒躺会儿: '半睡半醒躺了一阵',
    }
    let detail
    if (c) detail = `${w}上${c.fullName || c.name}，在${c.room || '教室'}跟着老师记了几页`
    else if (/睡觉/.test(a)) detail = `${w}睡下，中间没怎么醒`
    else if (wake[a]) detail = `${w}${wake[a]}`
    else if (/洗衣服|收拾桌子/.test(a)) detail = `${w}${a.includes('洗衣服') ? '把衣服洗了晾上' : '把桌子擦干净了'}`
    else if (/起床|洗漱/.test(a)) detail = `${w}起床洗漱，刚醒还有点迷糊`
    else if (/吃|饭/.test(a)) detail = `${w}${orig && !/^吃/.test(orig) ? `吃的${orig}` : (orig || `吃了${/早饭/.test(a) ? '早饭' : /晚饭/.test(a) ? '晚饭' : '午饭'}`)}，慢慢吃完`
    else if (/自习|看书|图书馆/.test(a)) detail = `${w}在图书馆，翻了会儿书，座位靠窗`
    else if (/作业|写/.test(a)) detail = `${w}写东西，卡在中间那道题`
    else if (/散步|走走|操场|出去/.test(a)) detail = `${w}出去转了转，校园里挺安静`
    else if (/回宿舍|路上/.test(a)) detail = `${w}往回走，路上人不多`
    else if (/追剧|看剧/.test(a)) detail = `${w}接着看剧，看到一半有点走神`
    else if (/刷手机/.test(a)) detail = `${w}刷了会儿手机，没怎么说话`
    else if (/打游戏/.test(a)) detail = `${w}开了两局游戏，输赢没放心上`
    else if (/在宿舍休息|休息/.test(a)) detail = `${w}在宿舍歇着，刷了会儿手机`
    else if (/洗|收拾/.test(a)) detail = `${w}收拾完，终于闲下来`
    else detail = `${w}在${it.location || '那儿'}，${a}，没什么特别的事`
    return { ...it, detail }
  })
}

/** C17：标题用当天最具体的一件事，空壳标题一律不用。 */
export function makeTitle(items, date = '', root = repoRoot()) {
  const classes = timetable(root, date)
  if (classes.length) {
    const names = classes.slice(0, 2).map((c) => String(c.name))
    return `${names.join('和')}那几节课，上得挺踏实`
  }
  const pick = (Array.isArray(items) ? items : []).find((it) => /散步|走走|操场|小卖部|洗衣服|收拾桌子|出去/.test(String(it?.activity ?? '')))
  const what = pick ? String(pick.activity) : '起床收拾屋子'
  return `${what}，这天过得挺松快`
}

export function makeMood(classesCount = 0) {
  return classesCount ? '有点累但心里挺踏实' : '松快，懒洋洋的挺舒服'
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
      // C15：activity 必须带课名，不能只写「上课」。C4 又要求含「课」字，所以写成「<课名>课」。
      activity: `${c.name}课`,
      location: c.room || '教室',
      detail: `上${c.fullName || c.name}，在${c.room || '教室'}跟着老师往下听`,
    })
    next.sort((a, b) => (parseClock(a.start) ?? 0) - (parseClock(b.start) ?? 0))
    out = next
  }
  return out
}

// C2 依据：buildPrompt「一般 12–20 段」。段数不够时从最长的自由段尾部切出一段来，
// 不从中点一分为二——那样会造出两段一模一样的「睡觉 @宿舍」（C13），
// 而且可能把 00:00–07:00 的睡觉切到不足 5 小时（C10）。切出来的段用不同的活动名。
const SLEEP_TAILS = ['赖床收拾', '醒了躺会儿', '翻身没起来', '眯了个回笼觉', '半睡半醒躺会儿']
const OTHER_TAILS = ['合上书歇会儿', '放下手机', '起身倒水', '走回去', '顺手收拾了下']

export function ensureSegmentCount(items, date = '', root = repoRoot()) {
  let out = (Array.isArray(items) ? items : []).map((it) => ({ ...it }))
  const classKeys = new Set(timetable(root, date).map((c) => `${c.from}-${c.to}`))
  const isClass = (it) => classKeys.has(`${it.start}-${it.end}`) || /课$/.test(String(it.activity ?? ''))
  const carveLen = (it) => {
    const s = parseClock(it.start), e = parseClock(it.end)
    if (s === null || e === null || e - s < 40) return 0
    let tail = Math.min(60, Math.floor((e - s) / 3))
    if (/睡觉/.test(String(it.activity ?? ''))) {
      // C10：00:00–07:00 里至少留 300 分钟睡觉，切不能吃掉这段。
      tail = Math.min(tail, Math.min(e, 420) - Math.max(s, 0) - 300)
    }
    return tail >= 20 ? tail : 0
  }
  let sleepIdx = 0
  let otherIdx = 0
  let guard = 0
  while (out.length < 12 && guard++ < 40) {
    let best = -1, bestLen = 0, bestTail = 0
    out.forEach((it, i) => {
      if (isClass(it)) return
      const tail = carveLen(it)
      if (tail && dur(it) > bestLen) { best = i; bestLen = dur(it); bestTail = tail }
    })
    if (best < 0) break
    const it = out[best]
    const cut = parseClock(it.end) - bestTail
    if (cut <= parseClock(it.start)) break
    const label = /睡觉/.test(String(it.activity ?? ''))
      ? SLEEP_TAILS[sleepIdx++ % SLEEP_TAILS.length]
      : OTHER_TAILS[otherIdx++ % OTHER_TAILS.length]
    out.splice(best, 1,
      { ...it, end: clock(cut) },
      { ...it, start: clock(cut), activity: label, detail: '' })
  }
  // 反向：段数过多时合并最短的相邻自由段。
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

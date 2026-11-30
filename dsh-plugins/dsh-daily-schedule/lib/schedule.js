/**
 * dsh-daily-schedule —— 日程的形状、校验、挑选日程类型、兜底模板与临时调整。
 *
 * 一天的日程：
 *   { date, dayType: { id, name }, title, mood,
 *     items: [{ start, end, activity, location, detail, situation?, scene?, outfit?, outfitNote?, props?, with? }],
 *     source: 'llm'|'template'|'manual', model, hint, generatedAt, changes: [{ at, by, note }] }
 * items 从 00:00 连续排到 24:00，不重叠、没有空档（normalizeItems 负责修补）。
 */
import { clock, parseClock, weekdayOf } from './time.js'

const text = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

function cleanItem(raw) {
  if (!raw || typeof raw !== 'object') return null
  const start = parseClock(raw.start)
  const end = parseClock(raw.end)
  if (start === null || end === null) return null
  const activity = text(raw.activity, 40)
  if (!activity) return null
  const item = { s: start, e: end === 0 && start > 0 ? 1440 : end, activity, location: text(raw.location, 30), detail: text(raw.detail, 240) }
  const sit = text(raw.situation, 20)
  if (sit) item.situation = sit
  // 和生图库联动的字段（是否真在库里由 dress.js 校验）
  const scene = text(raw.scene, 40)
  if (scene) item.scene = scene
  const outfit = text(raw.outfit, 40)
  if (outfit) item.outfit = outfit
  const note = text(raw.outfitNote ?? raw.outfit_note, 60)
  if (note) item.outfitNote = note
  const list = (v) => (Array.isArray(v) ? v : typeof v === 'string' && v.trim() ? [v] : []).map((x) => text(x, 40)).filter(Boolean).slice(0, 4)
  const props = list(raw.props)
  if (props.length) item.props = props
  const withs = list(raw.with)
  if (withs.length) item.with = withs
  return item
}

const SLEEP = { activity: '睡觉', location: '宿舍', detail: '' }

/**
 * 相邻两段 activity 与 location 完全相同的并成一段（C13）。
 * 同一件事连着切两段不是「细分」，是同一段被挤出来两次；合并后时长、覆盖不变。
 * 操作范围是内部分钟数组，issues 用来记录被合并的段。
 */
function mergeMinuteItems(arr, issues = []) {
  const merged = []
  for (const it of arr) {
    const prev = merged[merged.length - 1]
    if (prev && prev.activity === it.activity && prev.location === it.location) {
      prev.e = it.e
      if (!prev.detail && it.detail) prev.detail = it.detail
      issues.push(`合并相邻重复段：${clock(it.s)}–${clock(it.e)} ${it.activity} @${it.location}`)
    } else {
      merged.push({ ...it })
    }
  }
  return merged
}

/** 对已转成 'HH:MM' 的 items 再做一次相邻去重，供处理链末段调用。 */
export function mergeAdjacent(items) {
  const arr = (Array.isArray(items) ? items : []).map((it) => {
    const { start, end, ...rest } = it ?? {}
    return { s: parseClock(start), e: parseClock(end), ...rest }
  }).filter((x) => x.s !== null && x.e !== null && x.e > x.s)
  arr.sort((a, b) => a.s - b.s || a.e - b.e)
  return mergeMinuteItems(arr).map(({ s, e, ...rest }) => ({ start: clock(s), end: clock(e), ...rest }))
}

/**
 * 排序、去重叠、补空档，保证覆盖 00:00–24:00。返回 'HH:MM' 形式的数组。
 * 校验不过（重叠 / 断口 / 非法段）时不静默吞掉：原因写在返回数组的 `issues` 和 `reason` 上
 * （挂在数组上的额外属性，不进 JSON，调用方照旧当数组用）。
 */
export function normalizeItems(list) {
  const issues = []
  const raw = Array.isArray(list) ? list : []
  const items = raw.map(cleanItem).filter(Boolean).filter((x) => x.e > x.s)
  if (items.length !== raw.length) issues.push(`有 ${raw.length - items.length} 段时间或活动不合法，已丢掉`)
  items.sort((a, b) => a.s - b.s || a.e - b.e)
  const out = []
  for (const it of items) {
    const prev = out[out.length - 1]
    if (prev) {
      if (it.e <= prev.e) {
        issues.push(`重叠：${clock(it.s)}–${clock(it.e)} 整段落在 ${clock(prev.s)}–${clock(prev.e)} 里，已丢掉后一段`)
        continue
      }
      if (it.s < prev.e) {
        issues.push(`重叠：${clock(it.s)} 早于前一段结束 ${clock(prev.e)}，后一段从 ${clock(prev.e)} 开始`)
        it.s = prev.e
      } else if (it.s > prev.e) {
        issues.push(`断口：${clock(prev.e)}–${clock(it.s)} 空着，前一段已延长到 ${clock(it.s)}`)
        prev.e = it.s
      }
    }
    if (it.e > it.s) out.push(it)
  }
  const finish = (arr) => {
    if (arr.length > 40) {
      // 直接 arr.length = 40 会把当天最后几小时（通常正是睡觉）整段扔掉，
      // 破坏「00:00–24:00 连续覆盖」这条最硬的契约。改成合并最短的相邻段压到 40，
      // 细节折进 detail，覆盖不变。
      issues.push(`段数 ${arr.length} 超过 40，合并相邻段压到 40，覆盖不变`)
      let guard = 0
      while (arr.length > 40 && guard++ < 200) {
        let best = -1
        let bestLen = Infinity
        for (let i = 0; i + 1 < arr.length; i++) {
          const len = arr[i].e - arr[i].s + arr[i + 1].e - arr[i + 1].s
          if (len < bestLen) { bestLen = len; best = i }
        }
        if (best < 0) break
        const a = arr[best], b = arr[best + 1]
        const detail = [a.detail, b.detail && b.detail !== a.detail ? b.detail : ''].filter(Boolean).join('；').slice(0, 240)
        arr.splice(best, 2, { ...a, e: b.e, detail })
      }
    }
    const result = arr.map(({ s, e, ...rest }) => ({ start: clock(s), end: clock(e), ...rest }))
    if (issues.length) {
      result.issues = issues
      result.reason = issues.join('；')
    }
    return result
  }
  if (out.length === 0) {
    issues.push('没有有效时间段，整天补成「在宿舍」')
    return finish([{ s: 0, e: 1440, ...SLEEP, activity: '在宿舍' }])
  }
  if (out[0].s > 0) {
    issues.push(`断口：00:00–${clock(out[0].s)} 空着，补了睡觉`)
    out.unshift({ s: 0, e: out[0].s, ...SLEEP })
  }
  const last = out[out.length - 1]
  if (last.e < 1380) {
    issues.push(`断口：${clock(last.e)}–23:00 空着，补了「在宿舍休息」`)
    out.push({ s: last.e, e: 1380, activity: '在宿舍休息', location: '宿舍', detail: '' })
  }
  if (out[out.length - 1].e < 1440) {
    issues.push(`断口：${clock(out[out.length - 1].e)}–24:00 空着，补了睡觉`)
    out.push({ s: out[out.length - 1].e, e: 1440, ...SLEEP })
  }
  return finish(mergeMinuteItems(out, issues))
}

export function findItem(day, minute) {
  if (!day || !Array.isArray(day.items)) return -1
  return day.items.findIndex((it) => parseClock(it.start) <= minute && minute < parseClock(it.end))
}

/** 按星期挑一个日程类型（加权随机）。forcedId 指定时直接用它。 */
export function pickDayType(types, date, forcedId, rand = Math.random) {
  if (forcedId) {
    const t = types.find((x) => x.id === forcedId)
    if (t) return t
  }
  const wd = weekdayOf(date)
  const scope = wd === 0 || wd === 6 ? 'weekend' : 'weekday'
  const enabled = types.filter((t) => t.enabled && t.weight > 0)
  let pool = enabled.filter((t) => t.days === scope || t.days === 'any')
  if (!pool.length) pool = enabled
  if (!pool.length) return { id: 'restday', name: '休息日', enabled: true, weight: 1, days: 'any', guide: '不上班，在家待着，出去散散步，去餐馆吃饭。' }
  const total = pool.reduce((n, t) => n + t.weight, 0)
  let r = rand() * total
  for (const t of pool) {
    r -= t.weight
    if (r < 0) return t
  }
  return pool[pool.length - 1]
}

/** 模型生成失败时的兜底：按 store.js 的六种类型给一份朴素但完整的一天（学生版）。 */
export function templateItems(type) {
  const it = (start, end, activity, location, detail = '') => ({ start, end, activity, location, detail })
  const id = type?.id
  if (id === 'schoolday') {
    return normalizeItems([
      it('00:00', '07:00', '睡觉', '宿舍'),
      it('07:00', '07:40', '起床洗漱、吃早饭', '宿舍'),
      it('07:40', '08:20', '去教室', '路上'),
      it('08:20', '12:00', '上课', '教室'),
      it('12:00', '13:00', '吃午饭', '食堂'),
      it('13:00', '16:30', '上课', '教室'),
      it('16:30', '17:30', '自习、写作业', '图书馆'),
      it('17:30', '18:20', '回宿舍', '路上'),
      it('18:20', '19:10', '吃晚饭', '食堂'),
      it('19:10', '22:00', '写作业、刷手机', '宿舍'),
      it('22:00', '23:30', '洗澡、收拾', '宿舍'),
      it('23:30', '24:00', '睡觉', '宿舍'),
    ])
  }
  if (id === 'examweek') {
    return normalizeItems([
      it('00:00', '08:00', '睡觉', '宿舍'),
      it('08:00', '08:40', '起床洗漱、吃早饭', '宿舍'),
      it('08:40', '12:00', '自习', '图书馆'),
      it('12:00', '13:00', '吃午饭', '食堂'),
      it('13:00', '17:30', '自习', '图书馆'),
      it('17:30', '18:20', '买杯咖啡、回宿舍', '路上'),
      it('18:20', '19:10', '吃晚饭', '食堂'),
      it('19:10', '22:30', '继续看书', '宿舍'),
      it('22:30', '23:30', '洗澡、收拾', '宿舍'),
      it('23:30', '24:00', '睡觉', '宿舍'),
    ])
  }
  if (id === 'outing') {
    return normalizeItems([
      it('00:00', '08:30', '睡觉', '宿舍'),
      it('08:30', '10:00', '起床收拾、出门', '宿舍'),
      it('10:00', '12:30', '逛街', '城里'),
      it('12:30', '14:00', '吃午饭', '餐馆'),
      it('14:00', '17:30', '到处逛逛', '公园'),
      it('17:30', '19:00', '吃晚饭', '餐馆'),
      it('19:00', '20:00', '回学校', '路上'),
      it('20:00', '23:30', '在宿舍休息', '宿舍'),
      it('23:30', '24:00', '睡觉', '宿舍'),
    ])
  }
  if (id === 'campusweekend') {
    return normalizeItems([
      it('00:00', '10:30', '睡觉', '宿舍'),
      it('10:30', '11:30', '起床、洗衣服、收拾桌子', '宿舍'),
      it('11:30', '12:30', '吃午饭', '食堂'),
      it('12:30', '15:00', '在宿舍追剧、刷手机', '宿舍'),
      it('15:00', '16:30', '去操场走两圈', '操场'),
      it('16:30', '17:30', '去小卖部买点东西', '小卖部'),
      it('17:30', '18:30', '吃晚饭', '食堂'),
      it('18:30', '23:30', '打游戏、和室友有一搭没一搭地说话', '宿舍'),
      it('23:30', '24:00', '睡觉', '宿舍'),
    ])
  }
  if (id === 'lazy') {
    return normalizeItems([
      it('00:00', '11:00', '睡觉', '宿舍'),
      it('11:00', '12:00', '赖在床上刷手机', '宿舍'),
      it('12:00', '13:00', '点外卖、吃午饭', '宿舍'),
      it('13:00', '17:00', '躺着刷手机', '宿舍'),
      it('17:00', '18:30', '起来找点吃的', '宿舍'),
      it('18:30', '19:30', '吃晚饭', '宿舍'),
      it('19:30', '24:00', '晚上反而精神，刷手机、看剧', '宿舍'),
    ])
  }
  // freeday（没课日）和任何自定义 / 旧类型都按学生版兜底
  return normalizeItems([
    it('00:00', '09:30', '睡觉', '宿舍'),
    it('09:30', '10:30', '起床、吃早饭', '宿舍'),
    it('10:30', '12:00', '在床上刷手机', '宿舍'),
    it('12:00', '13:00', '吃午饭', '食堂'),
    it('13:00', '15:00', '午睡', '宿舍'),
    it('15:00', '17:00', '去图书馆占座、写作业', '图书馆'),
    it('17:00', '18:00', '出门走一圈、买点吃的', '附近'),
    it('18:00', '19:00', '吃晚饭', '食堂'),
    it('19:00', '23:30', '自己的时间', '宿舍'),
    it('23:30', '24:00', '睡觉', '宿舍'),
  ])
}

/**
 * 临时调整：用新的一段覆盖 [start, end)，原来压在这段时间里的安排被截断或拆开。
 * @returns 新的 items
 */
export function applyChange(items, change) {
  const s = parseClock(change.start)
  const e = parseClock(change.end)
  if (s === null || e === null || e <= s) throw Object.assign(new Error('时间不对：start 和 end 用 HH:MM，end 要晚于 start'), { status: 400 })
  const add = cleanItem({ ...change })
  if (!add) throw Object.assign(new Error('要写清楚做什么（activity）'), { status: 400 })
  const out = []
  for (const it of items) {
    const a = parseClock(it.start)
    const b = parseClock(it.end)
    if (b <= s || a >= e) { out.push(it); continue }
    if (a < s) out.push({ ...it, end: clock(s) })
    if (b > e) out.push({ ...it, start: clock(e) })
  }
  const { s: _s, e: _e, ...rest } = add
  out.push({ start: clock(s), end: clock(e), ...rest })
  return normalizeItems(out)
}

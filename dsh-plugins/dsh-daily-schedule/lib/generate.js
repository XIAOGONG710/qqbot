/**
 * dsh-daily-schedule —— 用 DSH 自己的模型生成一天的日程。
 *
 * 喂给模型：人设（默认读 <DSH_HOME>/AGENT.md）、这一天的日程类型与框架、最近几天的日程摘要、
 * 用户的固定设定和这一天的要求；可选附上生图插件的情境关键词与场景名，让每段带上 situation。
 * 模型只输出 JSON；解析失败或调用失败时用类型模板兜底，保证这一天总有日程。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { linkItems, linkOn, wardrobePrompt } from './dress.js'
import { dayFacts, personaText as cardPersona, repoRoot, timetable, worldState } from './herfacts.js'
import { ensureSegmentCount, fixLocations, fixShortSegments, insertClasses, makeMood, makeTitle, moodIssue, nameClasses, rewriteDetails, sanitizeItems, sanitizeText, titleIssue, weatherUnknownNow } from './repair.js'
import { mergeAdjacent, normalizeItems, pickDayType, templateItems } from './schedule.js'
import { dshHome, getConfig, readDay, timeZoneOf, writeDay } from './store.js'
import { addDays, clock, dateLabel, parseClock, zonedNow } from './time.js'
import { jsonObjectEnd } from './json-object.js'
import { loadWardrobe } from './wardrobe.js'

export { jsonObjectEnd }

function service(ctx, name) {
  try {
    const v = typeof ctx.get === 'function' ? ctx.get(name) : undefined
    return v ?? ctx[name]
  } catch {
    return undefined
  }
}

/** 人设文本：custom 用设置里填的；否则读 AGENT.md（截断）。 */
export function personaText(cfg = getConfig()) {
  if (cfg.personaFrom === 'custom') return cfg.personaText.trim()
  // 我们的卡（characters/linmengyao/st/*.json）；找不到再退回 AGENT.md，最后才用设置里填的
  const fromCard = cfg.useHerCards === false ? '' : cardPersona(repoRoot())
  if (fromCard) return fromCard
  try {
    const raw = readFileSync(path.join(dshHome(), 'AGENT.md'), 'utf8')
    return raw.replace(/\r/g, '').slice(0, 3500).trim()
  } catch {
    return cfg.personaText.trim()
  }
}

/** 可用的模型路由：[{ route: 'provider/model', name }]，默认选择排在第一。 */
export async function listModels(ctx) {
  const llm = service(ctx, 'llm')
  const out = []
  if (!llm || typeof llm.listProviders !== 'function') return { models: out, current: '' }
  for (const p of llm.listProviders() || []) {
    const pid = p && (p.id || p.provider)
    if (!pid) continue
    let models = []
    try { models = await llm.listModels(pid) } catch { continue }
    for (const m of models || []) if (m && m.id) out.push({ route: `${pid}/${m.id}`, name: m.name || m.id })
  }
  return { models: out, current: defaultRoute(ctx) }
}

export function defaultRoute(ctx) {
  try {
    const dm = service(ctx, 'agentDefaultModel')
    const sel = dm && typeof dm.currentSelection === 'function' ? dm.currentSelection() : null
    if (sel && sel.provider && sel.model) return `${sel.provider}/${sel.model}`
  } catch {}
  return ''
}

async function resolveRoute(ctx, cfg) {
  let route = cfg.model || defaultRoute(ctx)
  if (!route) {
    const { models } = await listModels(ctx)
    route = (models.find((m) => /flash/i.test(m.route)) || models[0] || {}).route || ''
  }
  const i = route.indexOf('/')
  if (i <= 0) throw new Error('没有可用的模型：到设置里选一个生成日程用的模型')
  return { provider: route.slice(0, i), model: route.slice(i + 1), route }
}

function recentSummary(date, n = 3) {
  const lines = []
  for (let i = n; i >= 1; i--) {
    const d = readDay(addDays(date, -i))
    if (!d) continue
    const main = d.items.filter((it) => it.activity !== '睡觉').slice(0, 8).map((it) => it.activity).join('、')
    const worn = [...new Set(d.items.map((it) => it.outfit).filter(Boolean))].join('、')
    const places = [...new Set(d.items.map((it) => it.scene).filter(Boolean))].join('、')
    lines.push(`- ${dateLabel(d.date)}（${d.dayType?.name || ''}）：${d.title || ''}${main ? `。做了：${main}` : ''}${worn ? `。穿过：${worn}` : ''}${places ? `。去过：${places}` : ''}`)
  }
  return lines.join('\n')
}

export function buildPrompt({ cfg, date, type, hint }) {
  const name = cfg.characterName
  const facts = cfg.useHerWorld === false ? '' : dayFacts(repoRoot(), date)
  const persona = personaText(cfg)
  const recent = recentSummary(date)
  const w = cfg.imageStudio ? loadWardrobe() : { available: false, situations: [] }
  const situations = w.available ? w.situations.map((s) => s.name) : []
  const wp = wardrobePrompt(cfg, w)
  const example = { start: '00:00', end: '07:30', activity: '睡觉', location: '家', ...wp.fields, detail: '', ...(situations.length ? { situation: '睡前' } : {}) }
  const lines = [
    `你在为角色「${name}」安排 ${dateLabel(date)} 这一整天的日程。这份日程会作为 ${name} 当天的生活背景，聊天时 ${name} 会按它知道自己此刻在做什么。`,
    persona ? `【人设】\n${persona}` : '',
    cfg.partnerName ? `【用户】她称呼用户为「${cfg.partnerName}」。` : '',
    `【这一天的类型】${type.name}：${type.guide || '按这个类型合理安排。'}`,
    recent ? `【最近几天】\n${recent}\n这一天的安排、小插曲和穿搭不要和最近几天重复。` : '',
    wp.sections,
    facts ? `【她这天的事实】（从她自己的账里取的，照它排；账里没写的时段才自由安排，不许编跟它冲突的）\n${facts}` : '',
    cfg.extraRules.trim() ? `【固定设定】${cfg.extraRules.trim()}` : '',
    hint ? `【这一天的特别要求（优先满足）】${hint}` : '',
    '【要求】',
    '- 从 00:00 排到 24:00，时间连续、不重叠，24 小时制 HH:MM，最后一段的 end 写 24:00；一般 12–20 段。',
    '- 每段：activity 写在做什么（具体，10 字以内，例如「赶去知行楼上早八」「在宿舍楼下喂猫」）；location 写在哪；detail 写一两句当时的状态或小插曲（心情、吃了什么、碰到什么事、和谁在一起），让这一天有活人感。',
    `- 符合人设的性格和习惯，但别夸张成闹剧；睡觉时间合理。`,
    '- 这一天只写她自己的那半。跟他有关的事，只写她这一边的动作：给他发了什么、拍了张照片想给他看、想问又没问、等了多久没等到。不写他会怎么回、不写他说了什么、不写两个人约好的结果——他那边是真的，提前编出来一定对不上。',
    facts ? '- 上面【她这天的事实】里的课、约好的事、已经发生过的、饭点和作业，时间地点一律照写，不改、不漏、不提前也不推后；那几段之外才是你安排的。' : '',
    '- location 只写一个地点（如「东体育馆」「食堂」「宿舍」「路上」），不要写「从A到B」「A、B」「A和B」「A路上」这种把两个地方连在一起的写法；赶路的过程写进 detail。',
    '- title 像她自己给这天起的名，6–24 字，带一个具体画面或一句自嘲（如「高数把我按在桌上的一天」「为了两个包子起了个大早」）；不要写「平平」「普通」「又是新的一天」「过完的一天」，不要写「A、B、C，周二的X」这种罗列句式，也不要写「周X：…」这种周报式开头。',
    '- mood 是她自己的一句口气，6–30 字，短，带点情绪或小念头；不要写「松散又有点赶，下午犯困，晚上拖着不睡」这种四项并列的总结。',
    '- 同一件事（刷手机、自习、躺着发呆这类）一天里出现两次以上时，detail 写不同的具体情形，别每次都用同一类动作凑数。',
    situations.length ? `- situation：从这些情境里挑最贴近的一个（${situations.join('、')}），都不贴近就留空。` : '',
    ...wp.rules,
    '只输出一个 JSON 对象，不要任何其他文字或代码块标记：',
    JSON.stringify({ title: '为了两个包子起了个大早', mood: '腿有点酸，想早点躺下', items: [example] }),
  ]
  return lines.filter(Boolean).join('\n')
}

/**
 * 模型偶尔把 JSON 截在半截（没有收尾的 }）或留个尾逗号，整日就退回模板。
 * 捞回已经写完整的 items 段和 title/mood；不足 4 段就不算可用的日程。
 */
export function salvageTruncated(text) {
  const s = String(text ?? '')
  const a = s.indexOf('{')
  const itemsAt = /"items"\s*:\s*\[/.exec(s.slice(a < 0 ? 0 : a))
  if (a < 0 || !itemsAt) return null
  const head = s.slice(a)
  let i = itemsAt.index + itemsAt[0].length
  let depth = 0
  let start = -1
  let inStr = false
  let esc = false
  const items = []
  for (; i < head.length; i++) {
    const ch = head[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{') {
      if (depth === 0) start = i
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0 && start >= 0) {
        try {
          const o = JSON.parse(head.slice(start, i + 1))
          if (o && typeof o === 'object' && o.start && o.end && o.activity) items.push(o)
        } catch { /* 半截对象丢掉 */ }
        start = -1
      }
      if (depth < 0) break
    } else if (ch === ']' && depth === 0) break
  }
  if (items.length < 4) return null
  const grab = (key) => {
    const m = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(head)
    if (!m) return ''
    try { return JSON.parse(m[1]) } catch { return '' }
  }
  return { title: grab('title'), mood: grab('mood'), items }
}

export function parseSchedule(textOut, date = '') {
  let s = String(textOut ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  const a = s.indexOf('{')
  if (a < 0) throw new Error(`模型没有返回 JSON：${s.slice(0, 120)}`)
  const b = jsonObjectEnd(s, a)
  let j
  try {
    if (b < 0) throw new Error('没有配对的花括号')
    j = JSON.parse(s.slice(a, b + 1))
  } catch {
    j = salvageTruncated(s)
    if (!j) throw new Error(`日程 JSON 解析失败：${s.slice(a, a + 120)}`)
  }
  if (!j || !Array.isArray(j.items)) throw new Error(`模型没有返回可用的 items：${s.slice(a, a + 120)}`)
  // 文本层的毛病（禁用词 / 瞎写天气 / 反季穿搭）在 normalizeItems 之前剥干净。
  const wx = weatherUnknownNow()
  const cleaned = sanitizeItems(j.items, date, wx)
  // 必须先查模型自己写出了几段：normalizeItems 会把空数据补成整日「在宿舍」，
  // 放在它之后再查 <4 段永远是 12/20 段，形同虚设——模型吐 {"items":[{}]} 也会被当成
  // 一次成功的 LLM 生成存下来，不再走类型模板兜底。
  const usable = cleaned.filter((it) => {
    if (!it || typeof it !== 'object') return false
    const s = parseClock(it.start), e = parseClock(it.end)
    return s !== null && e !== null && e > s && String(it.activity ?? '').trim() !== ''
  }).length
  if (usable < 4) throw new Error(`模型给的日程只有 ${usable} 段能用（要至少 4 段）`)
  // normalizeItems 顺手合并相邻重复段（C13）；它也可能自己补出「睡觉 / 在宿舍休息」段。
  const normalized = normalizeItems(cleaned)
  // 漏掉的课按账上的课表插回去（覆盖模型写成「在图书馆自习」的那段），已覆盖的课补上课名。
  const named = nameClasses(insertClasses(normalized, date), date)
  const deduped = mergeAdjacent(named)
  const shortFixed = fixShortSegments(deduped, date)
  const counted = ensureSegmentCount(shortFixed, date)
  const items = rewriteDetails(fixLocations(counted, date), date)
  if (items.length < 4) throw new Error('模型给的日程太短了')
  // 模型给的 title/mood 只要不是周报味的空壳就照用，否则让修复层兜一句。
  const rawTitle = String(j.title ?? '').trim()
  const rawMood = String(j.mood ?? '').trim()
  // 先剥禁用词再判空壳：否则「按照日程开始新一周」剥完只剩 5 字，会被当成好标题漏过去。
  const cleanedTitle = sanitizeText(rawTitle, date, wx)
  const cleanedMood = sanitizeText(rawMood, date, wx)
  const title = titleIssue(cleanedTitle).length ? makeTitle(items, date) : cleanedTitle
  const mood = moodIssue(cleanedMood).length ? makeMood(items, date) : cleanedMood
  return {
    title: sanitizeText(title, date, wx),
    mood: sanitizeText(mood, date, wx),
    items,
    issues: normalized.issues ?? [],
  }
}

/**
 * 账里的饭点比日程优先：把日程压在饭点上的段切开、插进账上的饭。
 * 账读不到 / 是另一天的 / 关了 useHerWorld 就原样返回（ADR 0347：日程只补账没写的时段）。
 */
export function alignMeals(items, cfg, date) {
  if (cfg.useHerWorld === false || !Array.isArray(items)) return items
  const w = worldState(repoRoot())
  if (!w || w.day !== date) return items
  const tz = timeZoneOf(cfg)
  const meals = []
  for (const m of w.routine?.meals ?? []) {
    if (!m?.start || !m?.end) continue
    const a = zonedNow(tz, new Date(m.start))
    const b = zonedNow(tz, new Date(m.end))
    if (a.date !== date || b.date !== date || b.minute <= a.minute) continue
    meals.push({
      s: a.minute, e: b.minute,
      item: {
        start: clock(a.minute), end: clock(b.minute),
        activity: m.kind === 'lunch' ? '吃午饭' : m.kind === 'dinner' ? '吃晚饭' : '吃东西',
        location: m.where === 'canteen' ? '食堂' : m.where === 'takeout' ? '外卖' : '宿舍',
        detail: String(m.dish || ''),
      },
    })
  }
  if (!meals.length) return items
  const out = []
  for (const raw of items) {
    const s = parseClock(raw.start)
    const e = parseClock(raw.end)
    if (s === null || e === null || e <= s) { out.push(raw); continue }
    let pieces = [{ s, e }]
    for (const meal of meals) {
      const next = []
      for (const p of pieces) {
        if (meal.e <= p.s || meal.s >= p.e) { next.push(p); continue }
        if (p.s < meal.s) next.push({ s: p.s, e: meal.s })
        if (p.e > meal.e) next.push({ s: meal.e, e: p.e })
      }
      pieces = next
    }
    for (const p of pieces) {
      if (p.e <= p.s) continue
      out.push(p.s === s && p.e === e ? raw : { ...raw, start: clock(p.s), end: clock(p.e) })
    }
  }
  for (const meal of meals) {
    const already = out.some((x) => parseClock(x.start) <= meal.s && parseClock(x.end) >= meal.e && /吃|饭/.test(String(x.activity)))
    if (!already) out.push(meal.item)
  }
  out.sort((a, b) => parseClock(a.start) - parseClock(b.start))
  return normalizeItems(out)
}

export async function askModel(ctx, cfg, prompt, signal) {
  const llm = service(ctx, 'llm')
  if (!llm || typeof llm.stream !== 'function') throw new Error('DSH 的模型服务不可用')
  const { provider, model, route } = await resolveRoute(ctx, cfg)
  let out = ''
  for await (const chunk of llm.stream({ provider, model, maxTokens: 8000, messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }], ...(signal ? { signal } : {}) })) {
    if (!chunk) continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
    else if (chunk.type === 'block-end' && chunk.block && chunk.block.type === 'text' && out === '' && typeof chunk.block.text === 'string') out = chunk.block.text
    else if (chunk.type === 'finish') {
      const kind = chunk.reason && chunk.reason.kind
      if (kind === 'error' || kind === 'aborted') {
        const f = chunk.reason.failure
        throw new Error(`模型（${route}）出错：${(f && (f.message || f.code)) || kind}`)
      }
    }
  }
  return { text: out, route }
}

/**
 * 生成并保存某一天的日程。
 * @param o { ctx, date, dayTypeId?, hint?, signal?, by: 'timer'|'ui'|'tool' }
 */
export async function generateDay(o) {
  const cfg = getConfig()
  let type = pickDayType(cfg.dayTypes, o.date, o.dayTypeId)
  // 有课的那天不能标成「没课日 / 赖床日」：课表是硬事实，类型只是给这一天定个口气。
  if (!o.dayTypeId && cfg.useHerWorld !== false && ['freeday', 'lazy', 'restday'].includes(type.id)) {
    if (timetable(repoRoot(), o.date).length) {
      const school = cfg.dayTypes.find((t) => t.id === 'schoolday')
      if (school) type = school
    }
  }
  const hint = String(o.hint || '').trim().slice(0, 500)
  const base = { date: o.date, dayType: { id: type.id, name: type.name }, hint, generatedAt: new Date().toISOString(), changes: [] }
  let day
  try {
    const { text, route } = await askModel(o.ctx, cfg, buildPrompt({ cfg, date: o.date, type, hint }), o.signal)
    const parsed = parseSchedule(text, o.date)
    day = { ...base, ...parsed, items: linkItems(alignMeals(parsed.items, cfg, o.date), cfg, { fill: true }), source: 'llm', model: route }
  } catch (e) {
    if (o.signal && o.signal.aborted) throw e
    if (o.fallback === false) throw e
    day = { ...base, title: `${type.name}`, mood: '', items: linkItems(alignMeals(templateItems(type), cfg, o.date), cfg, { fill: true }), source: 'template', model: '', error: String(e?.message || e) }
  }
  if (linkOn(cfg).outfits) day.dressedAt = new Date().toISOString()
  writeDay(day)
  return day
}

// ---- 给已有的日程补穿搭 / 场景 -------------------------------------------------

export function dressPrompt(cfg, day) {
  const w = loadWardrobe()
  const wp = wardrobePrompt(cfg, w)
  const items = day.items.map((it, i) => ({ i, time: `${it.start}-${it.end}`, activity: it.activity, location: it.location || '', detail: it.detail || '' }))
  return [
    `下面是角色「${cfg.characterName}」${dateLabel(day.date)} 已经定好的日程。活动不要改，只给每一段配上穿着${linkOn(cfg).scenes ? '和场景' : ''}。detail 里已经写了穿着的（比如「换了件卫衣」），按它来挑最接近的那套或写进 outfit_note。`,
    wp.sections,
    '【要求】',
    ...wp.rules,
    `【日程】\n${JSON.stringify(items)}`,
    '只输出一个 JSON 对象，不要任何其他文字或代码块标记：',
    JSON.stringify({ items: [{ i: 0, ...wp.fields }] }),
  ].filter(Boolean).join('\n')
}

/**
 * 给已有的一天补穿搭（不改活动）：先问模型，失败就按情境 / 场景规则补。
 * @param o { ctx, date, signal, llm: false = 只用规则 }
 */
export async function dressDay(o) {
  const cfg = getConfig()
  const day = readDay(o.date)
  if (!day) throw Object.assign(new Error('这一天还没有日程'), { status: 404 })
  let items = day.items.map((it) => ({ ...it }))
  // 重新搭配：先把原来的穿着清掉，整天重配
  if (o.reset) for (const it of items) { delete it.outfit; delete it.outfitNote }
  let via = 'rules'
  let error = ''
  if (o.llm !== false) {
    try {
      const { text, route } = await askModel(o.ctx, cfg, dressPrompt(cfg, { ...day, items }), o.signal)
      const s = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
      const from = s.indexOf('{')
      const to = from < 0 ? -1 : jsonObjectEnd(s, from)
      if (to < 0) throw new Error('穿搭 JSON 没有配对的花括号')
      const j = JSON.parse(s.slice(from, to + 1))
      for (const x of Array.isArray(j.items) ? j.items : []) {
        const i = Number(x && x.i)
        if (!Number.isInteger(i) || !items[i]) continue
        const it = items[i]
        if (x.outfit) it.outfit = String(x.outfit).slice(0, 40)
        const note = x.outfit_note ?? x.outfitNote
        if (note) it.outfitNote = String(note).slice(0, 60)
        if (x.scene) it.scene = String(x.scene).slice(0, 40)
        if (Array.isArray(x.props)) it.props = x.props
        if (Array.isArray(x.with)) it.with = x.with
      }
      via = route
    } catch (e) {
      if (o.signal && o.signal.aborted) throw e
      error = String(e?.message || e)
    }
  }
  items = linkItems(items, cfg, { fill: true })
  const next = {
    ...day,
    items,
    dressedAt: new Date().toISOString(),
    changes: [...(Array.isArray(day.changes) ? day.changes : []), { at: new Date().toISOString(), by: 'dress', note: via === 'rules' ? `按衣柜规则${o.reset ? '重新搭配' : '补上穿搭'}${error ? `（模型没成功：${error.slice(0, 80)}）` : ''}` : `按衣柜${o.reset ? '重新搭配' : '补上穿搭'}（${via}）` }].slice(-30),
  }
  writeDay(next)
  return next
}

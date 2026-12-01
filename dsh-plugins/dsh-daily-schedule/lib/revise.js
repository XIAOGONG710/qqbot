/**
 * revise.js —— 他真回了消息之后，把「已经过去」的、跟他有关的那几段补成真的。
 *
 * 为什么不重生成一整天：
 *   1) 未来的安排不能因为他随口一句「下午有实验」就重排，那是编的第二次；
 *   2) 她自己的课、饭、猫是账上的，本来就不用动。
 *
 * 所以只改同时满足两条的段：已经过去 + 内容涉及他。改的也只是 detail，
 * activity / 时间 / 地点一律不动——那几项是结构，动了就破 C1 / C4。
 *
 * 只 import node: 内置模块与同目录文件。
 */
import { askModel } from './generate.js'
import { getConfig, readDay, timeZoneOf, writeDay } from './store.js'
import { parseClock, zonedNow } from './time.js'
import { jsonObjectEnd } from './json-object.js'

const RELATED = /他|宝宝|发消息|给他|等他|连麦/

function extractJson(text) {
  const s = String(text ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  const a = s.indexOf('{')
  if (a < 0) throw new Error(`修订没有返回 JSON：${s.slice(0, 120)}`)
  const body = s.slice(a)
  // 结尾按配对括号找（见 json-object.js）：模型补在 JSON 后面说明里的 } 不算收尾。
  const end = jsonObjectEnd(s, a)
  if (end >= 0) {
    try { return JSON.parse(s.slice(a, end + 1)) } catch { /* 落下去捞半截 */ }
  }
  // 模型把 JSON 截在半截（没有收尾 ] }）：捞回已经写完整的 item 对象，
  // 跟 generate.js 的 salvageTruncated 一个思路——别因为少个括号丢掉整轮修订。
  const itemsAt = /"items"\s*:\s*\[/.exec(body)
  if (itemsAt) {
    const items = []
    let depth = 0, start = -1, inStr = false, esc = false
    for (let i = itemsAt.index + itemsAt[0].length; i < body.length; i++) {
      const ch = body[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') { inStr = true; continue }
      if (ch === '{') { if (depth === 0) start = i; depth++ }
      else if (ch === '}') {
        depth--
        if (depth === 0 && start >= 0) {
          try {
            const o = JSON.parse(body.slice(start, i + 1))
            if (o && typeof o === 'object' && typeof o.start === 'string' && typeof o.detail === 'string') items.push(o)
          } catch { /* 半截对象丢掉 */ }
          start = -1
        }
        if (depth < 0) break
      } else if (ch === ']' && depth === 0) break
    }
    if (items.length) return { items }
  }
  throw new Error(`修订没有返回 JSON：${s.slice(0, 120)}`)
}

function revisePrompt(day, segs, facts) {
  return [
    '你在补一份已经写好的日程：这份日程是昨晚提前生成的，里面凡是有「他」的地方都是猜的，现在他真回了消息，要把猜的部分改成真的。',
    '',
    `【日期】${day.date}`,
    `【这几段已经过去、且跟他有关】`,
    JSON.stringify(segs.map((it) => ({ start: it.start, end: it.end, activity: it.activity, detail: it.detail })), null, 0),
    '',
    '【他这轮真实说的话 / 真实发生的事】',
    facts,
    '',
    '【要求】',
    '- 只改 detail，让它跟真实发生的对得上；activity、start、end、location 一个字都不许动。',
    '- 真实没发生的事就写成她这边的状态：还没等到、没回、先自己做了别的、想发又没发。',
    '- 不写他的心理活动，只写他实际说过的、做过的；他没说的细节不许补。',
    '- 保持她的口吻：短句，不矫情，不加解释，不用书面语。',
    '- 只输出这个 JSON，不要别的话：{"items":[{"start":"HH:MM","detail":"……"}]}',
  ].join('\n')
}

/**
 * 按真实对话修订当天已经过去、跟他有关的段。
 * @param o { ctx, date, facts, signal }
 * @returns 改过的 items；没什么可改的时候返回 null。
 */
export async function reviseDay(o) {
  const { ctx, date, facts, signal } = o || {}
  if (!facts || !String(facts).trim()) return null
  const cfg = getConfig()
  const day = readDay(date)
  if (!day || !Array.isArray(day.items) || !day.items.length) return null

  const now = zonedNow(timeZoneOf(cfg))
  // 只碰「已经过去」的段：start 早于此刻。将来的安排不因为他一句话就改。
  const segs = day.items.filter((it) => {
    const at = parseClock(it.start)
    return Number.isFinite(at) && at <= now.minute && RELATED.test(`${it.activity} ${it.detail}`)
  })
  if (!segs.length) return null

  const ask = typeof o.ask === 'function' ? o.ask : askModel
  const reply = await ask(ctx, cfg, revisePrompt(day, segs, String(facts).slice(0, 1500)), signal)
  const text = typeof reply === 'string' ? reply : reply?.text
  const parsed = extractJson(text)
  // 模型偶尔把 "09:00" 写成 "9:00"，或顺手回一段本没发给它的将来段。
  // 只认本轮真正发给模型的那几段：按分钟数归一化匹配，并且只改那几段的 detail。
  // 否则格式差一个前导零就静默丢掉整轮修订，编一个将来 start 还会改写未来安排。
  const segByMinute = new Map()
  for (const it of segs) {
    const m = parseClock(it.start)
    if (Number.isFinite(m) && !segByMinute.has(m)) segByMinute.set(m, it)
  }
  const next = new Map() // 段对象 -> 新 detail（用对象身份，绝不误伤没发给模型的段）
  for (const row of Array.isArray(parsed.items) ? parsed.items : []) {
    if (row && typeof row.start === 'string' && typeof row.detail === 'string' && row.detail.trim()) {
      const seg = segByMinute.get(parseClock(row.start))
      if (seg) next.set(seg, row.detail.trim().slice(0, 120))
    }
  }
  if (!next.size) return null

  const items = day.items.map((it) => (next.has(it) ? { ...it, detail: next.get(it) } : it))
  writeDay({ ...day, items, revised: Date.now() })
  return items
}

export { RELATED as RELATED_MARK }

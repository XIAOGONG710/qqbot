/**
 * 生图工作室读「她自己」的事实——QQ 侧那份世界账和角色卡，只读。
 *
 *   characters/linmengyao/st/*.json             角色卡（只取日子相关的段）
 *   runtime/bot-shadow/world/state.json         QQ 侧每轮重写的当日状态
 *
 * 和 dsh-daily-schedule/lib/herfacts.js 同一套来源，不另造一份「她今天在哪」；
 * 路径从 import.meta.url 往上找仓库根，装到别处 / 读不到就返回空串或 null，
 * 绝不抛错——原版生图流程（参考库 + 模型给的描述）必须照常能用。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根：插件在 <repo>/dsh-plugins/<name>/lib/ 下，往上三级。 */
export function repoRoot() {
  try {
    const guess = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
    return existsSync(path.join(guess, 'characters')) ? guess : ''
  } catch {
    return ''
  }
}

/** 角色卡：和日程插件取同一张（男朋友视角），没有再退回任意一张。 */
function cardFile(root) {
  if (!root) return ''
  try {
    const dir = path.join(root, 'characters', 'linmengyao', 'st')
    const cards = readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    const pick = cards.includes('linmengyao-boyfriend.json') ? 'linmengyao-boyfriend.json' : cards[0]
    return pick ? path.join(dir, pick) : ''
  } catch {
    return ''
  }
}

/** 只留事实段，不把「规矩 / 不接的话题」塞进生图提示词。 */
const PERSONA_SECTIONS = ['和他的关系', '家', '宿舍', '专业', '朋友', '钱', '心事', '口癖与称呼', '日常', '重要的日子']

export function personaText(root) {
  const file = cardFile(root)
  if (!file) return ''
  try {
    const card = JSON.parse(readFileSync(file, 'utf8')).data ?? {}
    const desc = String(card.description ?? '')
    return desc.split(/(?=【)/)
      .filter((p) => PERSONA_SECTIONS.some((head) => p.startsWith(`【${head}】`)))
      .join('').slice(0, 1600).trim()
  } catch {
    return ''
  }
}

/** 世界账的当日状态（真实 UTC 时间，显示时按 +8 处理）。 */
export function worldState(root) {
  if (!root) return null
  try {
    return JSON.parse(readFileSync(path.join(root, 'runtime', 'bot-shadow', 'world', 'state.json'), 'utf8'))
  } catch {
    return null
  }
}

const pad = (n) => String(n).padStart(2, '0')
/** state.json 里是 UTC，本地显示 +8；这里只给生图说明用，不参与文件路径。 */
function localClock(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const t = new Date(d.getTime() + 8 * 3600_000)
  return `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`
}

/**
 * 注入给生图的一小段事实：她此刻在哪、在做什么、天气知道不知道。
 * 账里没有的、读不到的，一句都不补；返回空串时调用方就不加这一段。
 */
export function herFactsText(root = repoRoot()) {
  const w = worldState(root)
  if (!w) return ''
  const lines = []
  if (w.day) lines.push(`- 今天是 ${w.day}`)
  if (typeof w.atSchool === 'boolean') lines.push(`- 她${w.atSchool ? '在学校（住宿舍）' : '不在学校'}`)
  if (w.weatherUnknown) lines.push('- 天气：没取到，不知道，画图和描述都别自己编天气')
  if (Array.isArray(w.routine?.meals)) {
    for (const meal of w.routine.meals) {
      const when = `${localClock(meal.start)}–${localClock(meal.end)}`
      const where = meal.where === 'canteen' ? '食堂' : meal.where === 'takeout' ? '外卖' : '家里/宿舍'
      lines.push(`- ${meal.kind === 'lunch' ? '午饭' : meal.kind === 'dinner' ? '晚饭' : '饭'}：${when} ${where}${meal.dish ? `，${meal.dish}` : ''}`)
    }
  }
  for (const d of (w.dates ?? []).slice(0, 3)) {
    const t = localClock(d.actualStart || d.start)
    lines.push(`- ${t || '今天'} ${d.doing ?? ''}${d.person?.name && !String(d.doing ?? '').includes(d.person.name) ? `（${d.person.name}）` : ''}`.trim())
  }
  const persona = personaText(root)
  if (persona) lines.push(`- 她自己：${persona.replace(/\s+/g, ' ').slice(0, 500)}`)
  return lines.join('\n')
}

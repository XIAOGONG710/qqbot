/**
 * 从我们自己的账里取「她今天是谁、在哪、有什么」——
 *
 *   characters/linmengyao/st/linmengyao-boyfriend.json   人设事实段（和 ask-her.mjs 取的是同一份）
 *   characters/linmengyao/source/schedule.yml            作息、课表、每节课的钟点
 *   runtime/bot-shadow/world/state.json                  QQ 侧世界账写下的当日状态
 *
 * 这里只读，不写任何东西，也不解析 YAML 全量（本地没有 yaml 依赖，只按行扫课表那几段）。
 * 任何一处读不到就返回空，让调用方自己兜底——插件不能因为这个装不上。
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根：插件在 <repo>/dsh-plugins/<name>/lib/ 下，往上三级；装到别处就查不到，返回空串。 */
export function repoRoot() {
    try {
        const guess = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
        return existsSync(path.join(guess, 'characters')) ? guess : ''
    } catch {
        return ''
    }
}

/** 人设里要的段：只留事实，不留「会变」「不接的话题」这种规矩（规矩归 DSH 的人设和预设管）。 */
const PERSONA_SECTIONS = ['和他的关系', '家', '宿舍', '专业', '朋友', '钱', '心事', '口癖与称呼', '日常', '重要的日子']

export function personaText(root) {
    if (!root) return ''
    const file = path.join(root, 'characters', 'linmengyao', 'st', 'linmengyao-boyfriend.json')
    try {
        const card = JSON.parse(readFileSync(file, 'utf8')).data ?? {}
        const desc = String(card.description ?? '')
        const parts = desc
            .split(/(?=【)/)
            .filter((p) => PERSONA_SECTIONS.some((head) => p.startsWith(`【${head}】`)))
        return parts.join('').slice(0, 3500).trim()
    } catch {
        return ''
    }
}

export function characterName(root) {
    if (!root) return ''
    try {
        const card = JSON.parse(readFileSync(path.join(root, 'characters', 'linmengyao', 'st', 'linmengyao-boyfriend.json'), 'utf8')).data ?? {}
        return String(card.name ?? '')
    } catch {
        return ''
    }
}

/** 世界账的当日状态；QQ 侧每轮会重写，可能比这里新几秒。 */
export function worldState(root) {
    if (!root) return null
    try {
        return JSON.parse(readFileSync(path.join(root, 'runtime', 'bot-shadow', 'world', 'state.json'), 'utf8'))
    } catch {
        return null
    }
}

/** schedule.yml 里的 periods：{ '1-2': ['08:20', '09:40'], ... } */
function readPeriods(text) {
    const out = {}
    const block = text.match(/^periods:\s*\n((?:[ \t]+.*\n?)*)/m)
    if (!block) return out
    for (const line of block[1].split('\n')) {
        const m = line.match(/^\s+(\d+-\d+):\s*(\d{2}:\d{2})-(\d{2}:\d{2})\s*$/)
        if (m) out[m[1]] = [m[2], m[3]]
    }
    return out
}

/** schedule.yml 里的一门课一行的块，按 day / weeks 过滤到某一天。 */
function readCourses(text) {
    const lines = text.split('\n')
    const start = lines.findIndex((l) => /^courses:\s*$/.test(l))
    if (start < 0) return []
    const out = []
    let cur = null
    for (let i = start + 1; i < lines.length; i++) {
        const line = lines[i]
        if (/^\S/.test(line)) break // 回到顶格的下一段
        const name = line.match(/^\s+-\s+name:\s*(.+?)\s*$/)
        if (name) {
            if (cur) out.push(cur)
            cur = { name: name[1] }
            continue
        }
        if (!cur) continue
        const kv = line.match(/^\s+(day|slot|room|kind|weeks):\s*(.+?)\s*$/)
        if (kv) cur[kv[1]] = kv[2]
    }
    if (cur) out.push(cur)
    return out
}

/** "1-16" / "1-16,18" / "3" 这类周次写法里，第 week 周在不在。 */
function weekHit(spec, week) {
    if (!spec) return true
    for (const part of String(spec).split(',')) {
        const m = part.trim().match(/^(\d+)(?:-(\d+))?$/)
        if (!m) continue
        const a = Number(m[1])
        const b = m[2] ? Number(m[2]) : a
        if (week >= a && week <= b) return true
    }
    return false
}

/** 学期第几周（第 1 周从 semester.start 那天算，7 天一周）。 */
function semesterWeek(startDate, date) {
    // 一律按 UTC 的日历零点算天数：本地零点跨夏令时那周只有 23 小时，
    // 拿本地毫秒差除以 86400000 会少算一天，开学后第一周整周错位。
    const start = new Date(`${startDate}T00:00:00Z`)
    const d = new Date(`${date}T00:00:00Z`)
    const days = Math.round((d.getTime() - start.getTime()) / 86_400_000)
    return days < 0 ? 0 : Math.floor(days / 7) + 1
}

/**
 * 某一天有哪几节课：[{ name, slot, room, from, to }]，按开始时间排。
 * 星期几用 JS 的 getDay()（0 = 周日），schedule.yml 里 day 1 = 周一。
 */
export function timetable(root, date) {
    if (!root) return []
    let text = ''
    try {
        text = readFileSync(path.join(root, 'characters', 'linmengyao', 'source', 'schedule.yml'), 'utf8')
    } catch {
        return []
    }
    const periods = readPeriods(text)
    const start = (text.match(/^semester:\s*\n\s+start:\s*(\d{4}-\d{2}-\d{2})/m) ?? [])[1]
    const week = start ? semesterWeek(start, date) : 0
    const weekday = new Date(`${date}T00:00:00`).getDay()
    const day = weekday === 0 ? 7 : weekday
    return readCourses(text)
        .filter((c) => Number(c.day) === day && (!start || weekHit(c.weeks, week)))
        .map((c) => {
            const [from, to] = periods[c.slot] ?? []
            // 日程 activity 要 ≤14 字（buildPrompt 自己也是这么要求的）。极长的课名放不进
            // activity，这里给一个可用的短名；完整课名留在 fullName，写进 detail 不丢信息。
            const chars = [...String(c.name ?? '')]
            const name = chars.length > 12 ? chars.slice(0, 12).join('') : String(c.name ?? '')
            return { name, fullName: String(c.name ?? ''), slot: c.slot, room: c.room ?? '', from, to }
        })
        .filter((c) => c.from && c.to)
        .sort((a, b) => a.from.localeCompare(b.from))
}

const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const clock = (iso) => {
    const d = new Date(iso)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
/** 这个时间点是不是 date 那天（按本地日历算，不按字符串）。 */
function onDay(iso, date) {
    const d = new Date(iso)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` === date
}
/** 不是那天的就带上日子，「15:15 要交」会被当成今天。 */
function whenLabel(iso, date) {
    if (onDay(iso, date)) return clock(iso)
    const d = new Date(iso)
    return `${d.getMonth() + 1}月${d.getDate()}日 ${clock(iso)}`
}

/** 只要日子（布置作业那天不用写几点）。 */
function dayLabel(iso) {
    const d = new Date(iso)
    return `${d.getMonth() + 1}月${d.getDate()}日`
}

/**
 * 把账拼成给模型看的一段事实。只写事实和约束，不写能照抄的整句（ADR 0027 那条原则）。
 * 天气未知时明说未知——模型最爱在这种地方自己补一句「今天有点阴」。
 */
export function dayFacts(root, date) {
    const lines = []
    const w = worldState(root)
    // 账里存的是「此刻」那一天。生成明天时只能拿跨天的固定项（课表、作业、猫、相机基金），
    // 今天的饭、今天的约、今天已经发生过的事都不算明天的。
    const sameDay = !w?.day || w.day === date
    const weekday = new Date(`${date}T00:00:00`).getDay()
    const school = sameDay && w?.atSchool === true
    lines.push(`- 今天是 ${date}（${WEEKDAY[weekday]}）${school ? '，在学校（济南），住宿舍' : ''}`)

    const classes = timetable(root, date)
    if (classes.length) {
        lines.push(`- 课：${classes.map((c) => `${c.slot} 节 ${c.from}–${c.to} ${c.fullName || c.name}${c.room ? `（${c.room}）` : ''}`).join('；')}`)
    } else {
        lines.push('- 课：这天没课')
    }

    for (const hw of w?.homework ?? []) {
        if (hw.done) continue
        const set = hw.assigned ? `${dayLabel(hw.assigned)} 布置，` : ''
        lines.push(`- 作业：${hw.course}，${whenLabel(hw.due, date)} 要交（${set}还没写）`)
    }

    if (w?.cat) {
        const at = sameDay
            ? w.cat.today?.later ? `今天 ${w.cat.today.later} 该喂了` : w.cat.today?.fed ? '今天已经喂过了' : ''
            : '每天都要喂，一般傍晚'
        if (at) lines.push(`- 楼下的猫「${w.cat.name}」：${at}`)
    }

    if (w?.cameraFund) lines.push(`- 相机基金：攒了 ${w.cameraFund.saved}，目标 ${w.cameraFund.goal}`)

    if (!sameDay) {
        lines.push('- 除了上面这些，这天还没有定下来的事：几点起、饭在哪吃、去哪儿、和谁，按她的习惯自己排。')
        return lines.join('\n')
    }

    for (const meal of w?.routine?.meals ?? []) {
        const where = meal.where === 'canteen' ? '食堂' : meal.where === 'takeout' ? '外卖' : '家里'
        lines.push(`- ${meal.kind === 'lunch' ? '午饭' : meal.kind === 'dinner' ? '晚饭' : '饭'}：${where}${meal.dish ? `，${meal.dish}` : ''}（${clock(meal.start)}–${clock(meal.end)}）`)
    }

    for (const d of w?.dates ?? []) {
        const t = clock(d.actualStart || d.start)
        const changed = d.outcome === 'moved' && d.actualStart ? `（原定 ${clock(d.start)}，改成 ${t}${d.reason ? `，${d.reason}` : ''}）` : ''
        const who = d.person?.name && !String(d.doing ?? '').includes(d.person.name) ? `（${d.person.name}）` : ''
        lines.push(`- ${t} ${d.doing}${who}${changed}`)
    }

    if (w?.weatherUnknown) lines.push('- 天气：没取到，不知道，别自己编（不许说「今天有点阴」这类）')
    const air = w?.airQuality
    if (air?.category) lines.push(`- 空气：${air.category}（AQI ${air.aqi}）${air.aqi >= 151 ? '，出门会有点闷' : ''}`)

    for (const e of w?.events ?? []) lines.push(`- 今天已经发生过：${clock(e.at)} ${e.text}`)

    return lines.join('\n')
}

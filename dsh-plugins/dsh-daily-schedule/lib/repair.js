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

// C20 依据：一个段只能在一个地点。「小卖部到东体育馆」「宿舍、一食堂」这类
// 把两个地方用连接词串起来的 location 不是单一段，取一处、把过渡并进 detail。
const LOC_JOIN = /到|路过|、|，|和|然后|再|接着|转|至/
const LOC_WAY = /^(.+?)(路上|途中)$/

// C23 关键词簇：刷手机/看视频/刷到/翻照片、自习/看书/写作业、发呆/躺着/什么都不想干。
// 同一活动（或同一活动簇）下每个簇一天最多出现一次。
const CLUSTERS = [
  { id: 'phone', re: /刷.{0,4}手机|看视频|刷到|翻.{0,6}照片|看剧|追剧|刷剧|短视频|举着手机/ },
  { id: 'study', re: /自习|看书|写作业|翻.{0,3}书|复习|对着课件/ },
  { id: 'idle', re: /发呆|躺着|什么都不想干|放空|赖着|发愣|盯着天花板/ },
]
export const clusterOf = (s) => CLUSTERS.find((c) => c.re.test(String(s ?? '')))?.id || ''
const activityKey = (a) => clusterOf(a) || String(a ?? '').trim()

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

/** C20：把塞了两个地点的 location 收成单一地点，过渡动作并进本段 detail。
 *  不另切段——切出来容易造出 <15 分钟的碎片（C14），也把已经写好的 detail 拆散。 */
function foldLocation(it) {
  const loc = String(it.location ?? '').trim()
  if (!loc) return it
  let place = loc
  let extra = ''
  if (LOC_JOIN.test(loc)) {
    const parts = loc.split(LOC_JOIN).map((x) => x.trim()).filter(Boolean)
    if (parts.length > 1) { place = parts[0]; extra = parts.slice(1).join('、') }
  }
  if (!extra) {
    const m = loc.match(LOC_WAY) // 「知行楼路上」→ 地点是「路上」，知行楼并进 detail
    if (m && m[1]) { place = m[2]; extra = m[1] }
  }
  if (!extra) return { ...it, location: place }
  const detail = String(it.detail ?? '').trim()
  const note = `顺路去${extra}`
  return { ...it, location: place, detail: detail && !detail.includes(extra) ? `${detail}，${note}` : (detail || note) }
}

/** C16/C19/C20：工作日不出现「家」；睡觉段按通常住处统一；location 只留一个地点。 */
export function fixLocations(items, date = '') {
  const wd = new Date(`${date}T00:00:00`).getDay()
  const workday = wd >= 1 && wd <= 5
  return (Array.isArray(items) ? items : []).map((it) => {
    let next = { ...it }
    if (workday) {
      for (const k of ['activity', 'location']) {
        if (typeof next[k] === 'string') next[k] = next[k].replace(/家/g, '宿舍')
      }
    }
    if (/睡觉/.test(String(next.activity ?? ''))) next.location = '宿舍'
    else next = foldLocation(next)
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

/** C18/C23：detail 按「时段 + 这段在做什么 + 具体细节」重写；时段不同就不会撞句。
 *  C23：同一活动（或同一活动簇）下每个关键词簇一天最多一次，撞的那段单独重写。 */
export function rewriteDetails(items, date = '', root = repoRoot()) {
  const classes = timetable(root, date)
  const seen = new Map() // activityKey -> Set<clusterId>
  // 完全不沾任何关键词簇的备句：撞簇重写时用它，保证重写后不会再撞。
  const NEUTRAL = [
    '换了只手撑着下巴，往窗外看了会儿',
    '把杯里的水喝完，又续了一点',
    '旁边有人说了句什么，她笑了一下没接',
    '低头把袖口卷了卷，没急着起身',
    '戴上一只耳机，没记清听到哪首',
    '把外套拉链拉到下巴，缩了缩脖子',
  ]
  return (Array.isArray(items) ? items : []).map((it, i) => {
    const a = String(it.activity ?? '')
    const key = activityKey(a)
    let used = seen.get(key)
    if (!used) { used = new Set(); seen.set(key, used) }
    const orig = String(it.detail ?? '').trim()
    const origCluster = clusterOf(orig)
    // 模型自己写的 detail 一律保留：后处理只补空，不许把好句子换成模板句。
    // 唯一的例外：和前面同一活动撞了同一关键词簇——只重写超出的那一段。
    if (orig && !(origCluster && used.has(origCluster))) {
      if (origCluster) used.add(origCluster)
      return it
    }
    const c = classes.find((x) => a.includes(x.name))
    // 睡不醒的几段按各自活动写，别连着三句「醒着躺了会儿」（C18 要的是真不重复）。
    const wake = {
      赖床收拾: '收拾了一下才从床上起来',
      醒了躺会儿: '醒了没马上起，躺着发了会儿呆',
      翻身没起来: '翻了个身又眯了会儿',
      眯了个回笼觉: '眯了个回笼觉，醒得有点懵',
      半睡半醒躺会儿: '半睡半醒躺了一阵',
    }
    let pool = []
    if (c) pool = [`上${c.fullName || c.name}，在${c.room || '教室'}跟着老师记了几页`, '听老师讲到这里，顺手在书角画了个记号']
    else if (/睡觉/.test(a)) pool = ['睡下，中间没怎么醒', '被子裹紧了些，一觉到天亮']
    else if (wake[a]) pool = [wake[a], '睁开眼又闭上，赖了会儿才起身']
    else if (/洗衣服|收拾桌子/.test(a)) pool = [a.includes('洗衣服') ? '把衣服洗了晾上' : '把桌子擦干净了', '水凉，搓完手都红了']
    else if (/起床|洗漱/.test(a)) pool = ['起床洗漱，刚醒还有点迷糊', '对着镜子把头发拢了拢']
    else if (/吃|饭/.test(a)) pool = [`吃了${/早饭/.test(a) ? '早饭' : /晚饭/.test(a) ? '晚饭' : '午饭'}，慢慢吃完`, '端到桌上，趁热吃了几口']
    else if (/自习|看书|图书馆/.test(a)) pool = ['在图书馆，翻了会儿书，座位靠窗', '对着讲义划了几处重点']
    else if (/作业|写/.test(a)) pool = ['写东西，卡在中间那道题', '一边写一边咬笔帽，进度不快']
    else if (/散步|走走|操场|出去/.test(a)) pool = ['出去转了转，校园里挺安静', '绕着操场走了一圈，风有点凉']
    else if (/回宿舍|路上/.test(a)) pool = ['往回走，路上人不多', '走得不快，到楼下才停住']
    else if (/追剧|看剧/.test(a)) pool = ['接着看剧，看到一半有点走神', '这一集看完了，没急着点下一集']
    else if (/刷手机/.test(a)) pool = ['刷了会儿手机，没怎么说话', '举着手机翻了翻相册，又放下']
    else if (/打游戏/.test(a)) pool = ['开了两局游戏，输赢没放心上', '打到一半有人喊，先退了出来']
    else if (/在宿舍休息|休息/.test(a)) pool = ['在宿舍歇着，刷了会儿手机', '靠着椅背缓了缓，没急着动']
    else if (/洗|收拾/.test(a)) pool = ['收拾完，终于闲下来', '把东西归置好，手才算空出来']
    else pool = [`在${it.location || '那儿'}，${a}，没什么特别的事`, '待了一会儿，没什么特别的事发生']
    // 只挑第一个不撞已用簇的：宁可写中性句，也不让同簇的 detail 再出现一次。
    const detail = pool.find((d) => { const cl = clusterOf(d); return !cl || !used.has(cl) }) ?? NEUTRAL[i % NEUTRAL.length]
    const cl = clusterOf(detail)
    if (cl) used.add(cl)
    return { ...it, detail }
  })
}

/** 同一类日子按日期轮换，连续几天不撞同一句；入口拿不到 date 时按进程内索引轮。 */
function pickIndex(date, len, key, rot) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(date ?? ''))
  let idx
  if (m) {
    const days = Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000)
    idx = ((days % len) + len) % len
  } else {
    const prev = rot.get(key)
    idx = prev === undefined ? 0 : (prev + 1) % len
  }
  rot.set(key, idx)
  return idx
}

/** C17/C21：标题像她自己给这天起的名——一个具体画面或一句自嘲，不写周报式总结。
 *  每类多备几句、按日期轮换，避免连着几天都是同一个句式。 */
const TITLE_POOLS = {
  homework: [
    '被作业按在桌上写的一天',
    '赶完那份作业，手还在抖',
    '对着文档耗了一晚上',
    '作业凑完，心里还是没底',
    '交完作业那会儿，手心都是汗',
  ],
  sport: [
    '上完体育课，腿都不是自己的',
    '打完羽毛球，胳膊抬不起来',
    '跑完那几圈，回去话都不想说',
    '一身汗回来，衣服都潮了',
    '打完球回宿舍，鞋袜子都湿了',
  ],
  cat: [
    '为了楼下那只土豆，多蹲了十分钟',
    '蹲在台阶上喂猫，手都凉了',
    '土豆今天吃得香，我拍了半天',
    '为了那只猫，绕了点远路',
    '蹲了半天，土豆才肯过来',
  ],
  klass: [
    '被课表牵着走，没敢走神',
    '高数把我按在桌上听了一节',
    '课排得满，脑子有点转不动',
    '坐在阶梯教室，记了几页笔记',
    '一上午的课，听到脑子发木',
  ],
  buy: [
    '为了两个包子起了个大早',
    '早起就为食堂那两个肉包',
    '出门买完东西，回来就懒得动',
    '为了一口热的，爬起来往食堂走',
    '为了那口早饭，闹钟响了三遍',
  ],
  screen: [
    '说好早睡，结果刷手机刷到十二点',
    '躺床上追剧，一集接一集',
    '手机举到半夜，眼睛都酸了',
    '追完那集，天已经黑透了',
    '手机刷到没电，才肯躺下',
  ],
  idle: [
    '今天也没赶上早八，算了',
    '睡到十点，欠着一份没写的作业',
    '就这么躺了一天，也没多糟',
    '什么都没干，倒也清闲',
    '什么也没排，就这么过了一天',
  ],
}
const TITLE_ROT = new Map()
export function makeTitle(items, date = '', root = repoRoot()) {
  const list = Array.isArray(items) ? items : []
  const has = (re) => list.some((it) => re.test(String(it?.activity ?? '')))
  let cat = 'idle'
  if (has(/作业/)) cat = 'homework'
  else if (has(/体育|羽毛球|操场|跑/)) cat = 'sport'
  else if (has(/喂猫|土豆/)) cat = 'cat'
  else if (has(/课/)) cat = 'klass'
  else if (has(/小卖部|买|包子|早饭/)) cat = 'buy'
  else if (has(/刷手机|追剧|看剧/)) cat = 'screen'
  const pool = TITLE_POOLS[cat]
  return pool[pickIndex(date, pool.length, cat, TITLE_ROT)]
}

/** C22 兜底池：短、不解释、不带总结腔。按当天有什么事挑，同类日子按日期轮换。
 *  兼容旧调用 makeMood(classesCount)：只传数字时按「有课 / 什么都没有」两类处理。 */
const MOOD_POOLS = {
  homework: [
    '作业压着，别的什么都没心思',
    '对着文档发了一晚上呆，进度还是那样',
    '写不完，索性合上电脑躺了会儿',
    '心里挂着那道题，饭都吃得不香',
    '写写停停，最后还是硬着头皮交了',
  ],
  sport: [
    '腿有点酸，晚上倒是睡得早',
    '胳膊抬不起来，动一下就疼',
    '出了身汗，整个人反倒松了',
    '跑完那几圈，回来话都不想说',
    '腿软得下楼梯都慢',
  ],
  cat: [
    '蹲楼下喂了会儿猫，手都凉了',
    '土豆今天吃得香，我看着也高兴',
    '拍那几张糊照片，折腾半天',
    '猫蹭了我裤腿，心情好了一点',
    '猫没来，蹲了一会儿就回去了',
  ],
  klass: [
    '困得脑子发木，课上还是硬撑着',
    '腿有点酸，不过心里挺踏实',
    '第一节就走神，后半截全靠撑',
    '课排得满，脑子有点转不动',
    '坐了一天，腰背都僵了',
  ],
  out: [
    '出门了一趟，回来就懒得动了',
    '外面挺冷，缩着脖子走完全程',
    '买完东西往回赶，腿有点沉',
    '就出去转了一圈，也没多兴奋',
    '出去那趟挺累，回来倒头就睡',
  ],
  none: [
    '懒洋洋的，什么都不太想干',
    '就这么过完了，也没多糟',
    '一整天没干嘛，脑子空空的',
    '躺了一天，连手机都懒得举',
    '没什么事发生，就这么过去了',
  ],
}
const MOOD_ROT = new Map()
export function makeMood(arg = 0, date = '') {
  const list = Array.isArray(arg) ? arg : []
  const has = (re) => list.some((it) => re.test(String(it?.activity ?? '')))
  const classesCount = Array.isArray(arg)
    ? list.filter((it) => /课/.test(String(it?.activity ?? ''))).length
    : (Number(arg) || 0)
  let cat = 'none'
  if (has(/作业/)) cat = 'homework'
  else if (has(/体育|羽毛球|操场|跑/)) cat = 'sport'
  else if (has(/喂猫|土豆/)) cat = 'cat'
  else if (classesCount > 0 || has(/课/)) cat = 'klass'
  else if (has(/出门|逛|出去|买/)) cat = 'out'
  const pool = MOOD_POOLS[cat]
  return pool[pickIndex(date, pool.length, cat, MOOD_ROT)]
}

// C21/C22：生成层写出周报味的 title / mood 时不采用，交给上面的兜底。
const TITLE_BANNED = /平平|普通|平凡|又是新的一天|过完的一天|新的一天|开始新一周|新的一周/

// C22：罗列/总结式只认两个特征——时间流水账（≥2 个分句以时间词开头）或四项以上列举。
// 旧规则「两个逗号就毙」会把「腿酸得要死，作业交完人还是虚的，饭也没好好吃」这种好句子误杀。
const MOOD_TIME = /^(早上|上午|中午|下午|傍晚|晚上|夜里|凌晨|半夜|今天|明天)/
const MOOD_SPLIT = /[，,；;、]/
function isMoodSummary(s) {
  const parts = String(s ?? '').split(MOOD_SPLIT).map((x) => x.trim()).filter(Boolean)
  if (parts.length >= 4) return true
  if (parts.length < 2) return false
  return parts.filter((p) => MOOD_TIME.test(p)).length >= 2
}

export function titleIssue(t) {
  const s = String(t ?? '').trim()
  const bad = []
  const n = [...s].length
  if (n < 6 || n > 24) bad.push(`title ${n} 字，要求 6–24`)
  if (TITLE_BANNED.test(s)) bad.push(`title 含空壳词：「${s}」`)
  // 与 C17 的 shell 规则对齐：前缀 ≤4 字的「…的一天」是空壳，不采用；
  // 「被作业按在桌上写的一天」这种具体画面前缀长，不受影响。
  if (/^(.{0,4}的一天)$/.test(s)) bad.push(`title 空壳「…的一天」：「${s}」`)
  if (/^周[一二三四五六日天][：:]/.test(s)) bad.push(`title 周报式开头：「${s}」`)
  if ((s.match(/、/g) || []).length >= 2 || (/、/.test(s) && /周[一二三四五六日天]/.test(s))) bad.push(`title 罗列句式：「${s}」`)
  return bad
}
export function moodIssue(m) {
  const s = String(m ?? '').trim()
  const bad = []
  const n = [...s].length
  if (n < 6 || n > 30) bad.push(`mood ${n} 字，要求 6–30`)
  if (isMoodSummary(s)) bad.push(`mood 并列总结式：「${s}」`)
  return bad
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

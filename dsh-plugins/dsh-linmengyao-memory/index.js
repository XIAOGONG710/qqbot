// 林梦瑶的 DSH 记忆桥（v0.4，带状态快照、诊断日志和 QQ 收件箱）
// 每轮从 Hindsight 拉最近记忆，按关键词相关度挑几条注入；提供 memory_save 写回。
// ponytail: 召回用 /memories/list + 本地二字词重叠，够用；要语义召回再换 recall 接口。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendTail, closeTurn, sessionBridgeText } from './session-tail.js'
import { FOCUS_CHECKPOINT_FILE, focusCheckpoint } from './focus-checkpoints.mjs'
import { UNDERSTANDING_EXPORT, sharedUnderstandingLine } from './shared-understanding.mjs'
import { homeActivities, homePlaces, publishHomeStatus } from './home-status.js'
import { PLAYFUL_PERSONA } from './playful-persona.mjs'
import { notebookEvidence, notebookPrompt, notebookRequest } from './notebook-query.mjs'
import { createJudgmentAsk, judgeTurn, judgmentConversation, judgmentLine, judgmentLogLine } from './semantic-judgment.mjs'
import { applyRelevance, judgeRelevance, RELEVANCE_TIMEOUT_MS, relevanceCandidates, relevanceLogLine } from './memory-relevance.mjs'
import { loadMemoryThresholds, MEMORY_THRESHOLD_DEFAULTS as DEFAULT_THRESHOLDS, memoryThresholdsLogLine } from './memory-thresholds.mjs'
import { feelingParamsLogLine, loadFeelingParams } from './feeling-params.mjs'

export const name = 'dsh-linmengyao-memory'

// 灵魂目录：和 packages/bot 的 soulDir() 一致（环境变量 QQBOT_SOUL_DIR，默认当前用户的 ~/.dsh/linmengyao），换机器不会静默失效
const SOUL_DIR = process.env.QQBOT_SOUL_DIR || path.join(os.homedir(), '.dsh', 'linmengyao')
const soulPath = (file) => path.join(SOUL_DIR, file)

/**
 * 记忆阈值（硬编码改造第三批）：和 QQ 共用 memory-thresholds.mjs 那一张表、读同一个环境变量 QQBOT_MEMORY_THRESHOLDS 指的文件，
 * 共用的概念（变淡的天数、互读窗口、每句字数、桌面回合留多久和多少字、收件箱多久、召回截止、感觉账多久变粗）两边一定是同一个数。
 * 插件载入时读一次；默认值就是原来写死的数。
 */
export const MEMORY_THRESHOLDS_RESULT = loadMemoryThresholds(process.env.QQBOT_MEMORY_THRESHOLDS)
const THRESHOLDS = MEMORY_THRESHOLDS_RESULT.values
/**
 * 心境参数（硬编码改造第五批）：和 QQ 共用 feeling-params.mjs 那一张表、读同一个环境变量 QQBOT_FEELING_PARAMS 指的文件。
 * 这边只读共用的那一个：QQ 算好的心境（FEELINGS.json）多久算过期。插件载入时读一次；默认值就是原来写死的 3 小时。
 */
export const FEELING_PARAMS_RESULT = loadFeelingParams(process.env.QQBOT_FEELING_PARAMS)
const FEELING_PARAMS = FEELING_PARAMS_RESULT.values
/** QQ 算好的心境多久算过期（DEFAULTS.feelingsStaleMs 用它；和 QQ 的 FEELINGS_STALE_MS 同一个数） */
export const DESKTOP_FEELINGS_STALE_MS = FEELING_PARAMS.feelingsStaleMs

export function desktopUnderstanding(cfg, query, now = Date.now()) {
  return cfg.sharedUnderstanding === true || typeof cfg.understandingFile === 'string'
    ? sharedUnderstandingLine(cfg.understandingFile ?? soulPath(UNDERSTANDING_EXPORT), query, now) : ''
}

const DEFAULTS = {
  baseUrl: 'http://127.0.0.1:8888',
  prefix: 'linmengyao',
  presets: ['linmengyao'],
  // 空数组 = 不按会话限定，只认本机主人桌面输入；非空时只在这些专用会话里启用。
  ownerPrivateSessions: [],
  // 默认 6 条 / 1400 字（记忆阈值表 desktopPick / desktopMaxChars）；profile 里写了仍以它为准
  pick: THRESHOLDS.desktopPick,
  maxChars: THRESHOLDS.desktopMaxChars,
  // QQ 那边写的「他的 bank 在哪」（ADR 0176）；QQBOT_OWNER_BANK_FILE 可以改，默认是这个仓库的 runtime/bot/memory/owner-bank.json
  ownerBankFile: process.env.QQBOT_OWNER_BANK_FILE || fileURLToPath(new URL('../../runtime/bot/memory/owner-bank.json', import.meta.url)),
  soulFile: soulPath('SOUL.md'),
  personaFile: soulPath('PERSONA.md'),
  /** 人设卡本体：只用来比时间，判断 PERSONA.md 是不是过期了（任务书 §1 第 4 条） */
  // 人设卡（PERSONA.md 比它老就警告）：默认是这个仓库里的男朋友档（承认版）卡，不写死哪个用户的目录；QQBOT_PERSONA_CARD 可以改
  personaCardFile: process.env.QQBOT_PERSONA_CARD || fileURLToPath(new URL('../../characters/linmengyao/st/linmengyao-boyfriend-open.json', import.meta.url)),
  ledgerFile: soulPath('LEDGER.md'),
  journalFile: soulPath('JOURNAL.md'),
  privateFile: soulPath('PRIVATE.dat'),
  wishesFile: soulPath('WISHES.md'),
  interestsFile: soulPath('INTERESTS.md'),
  outboxFile: soulPath('OUTBOX.jsonl'),
  offlineFile: soulPath('OFFLINE.json'),
  nowFile: soulPath('NOW.md'),
  homeStatusFile: soulPath('HOME-PUBLIC.json'),
  /** NOW.md 超过这么久没重写就当过期，不注入（QQ 没在跑的时候别拿旧状态冒充现在） */
  nowStaleMs: 30 * 60 * 1000,
  /** QQ 侧真人式数值快照；过期或版本不对时不注入 */
  stateFile: soulPath('STATE.json'),
  stateStaleMs: 30 * 60 * 1000,
  // DSH 只追加脱敏事实；QQ 侧定时消费并用自己的时间线 / 世界账裁决
  timelineInboxFile: soulPath('timeline-inbox.jsonl'),
  worldInboxFile: soulPath('world-inbox.jsonl'),
  storyFile: soulPath('STORY.md'),
  /** QQ 那边每次她翻完日记写的「对自己的认识」（ADR 0194）；超过 insightsStaleMs 没刷新就不用（QQ 没在跑 / 开关关掉了） */
  insightsFile: soulPath('INSIGHTS.json'),
  insightsStaleMs: 6 * 60 * 60 * 1000,
  /**
   * 「我现在的样子」（ADR 0340）：她每晚在 QQ 那边整份重写的那一份，QQ 写 PORTRAIT.json，这里只读，和 QQ 提示词里那一段一字不差。
   * 用户 2026-11-23 点头让桌面也带着；默认关，要开等她本人的话（exchange 0330）和用户。超过 portraitStaleMs 没刷新就不用
   */
  portraitFromQQ: false,
  portraitFile: soulPath('PORTRAIT.json'),
  portraitStaleMs: 6 * 60 * 60 * 1000,
  /** QQ 那边每次给他算完心境写的（ADR 0197）；超过 feelingsStaleMs 没刷新就不用 */
  feelingsFile: soulPath('FEELINGS.json'),
  feelingsStaleMs: DESKTOP_FEELINGS_STALE_MS,
  /** QQ 那边用拼提示词的同一批模块算好的「此刻的她」（ADR 0347 第 2 层）；格式见 packages/bot/src/life/self-types.ts */
  selfFile: soulPath('SELF.json'),
  /** 她在桌面上把攒着的话说出口之后，插件只追加回执，QQ 那边消费 */
  selfReceiptsFile: soulPath('self-receipts.jsonl'),
  selfStaleMs: 30 * 60 * 1000,
  /** 「此刻的你」整块（标题 + 各行 + 攒着的那段）最多这么多字，超了从后往前整行丢 */
  selfMaxChars: 1200,
  /**
   * 召回按她自己的口气说、带「你想起来的」标题和远近（ADR 0347 第 5 层）；false 就回到原样贴第三人称的事实。
   * 默认关：这一块改的是她嘴里的话，按仓库规矩要用户点头才在线上开（CLAUDE.md）。
   */
  memoryVoice: false,
  /** 几天以前的事想起来时，带上当时的感觉（ADR 0347 第 5 层，读 QQ 写的感觉账；疼和她妈那块的慌换说法，因为他难过的不附）。默认关，同样要用户点头 */
  memoryFeelings: false,
  /** 开场不只读全量账（ADR 0347 第 5 层）：每场第一次拼提示词时账本只给最新几条、故事只给开头几段。默认关，同样要用户点头 */
  openingBrief: false,
  /** 她的名字：召回换人称时用（ADR 0347 第 5 层）。空着就从人设卡 data.name 取，取不到就原样不换 */
  herName: '',
  /** 桌面在场租约（ADR 0347 第 3 层）：他在桌面上跟她说话时写 / 续，QQ 只读；格式见 packages/bot/src/life/desktop-presence.ts */
  presenceFile: soulPath('desktop-presence.json'),
  /** 桌面会话的收尾（session-tail.js）：每轮留一句，新一场开局带上一场 */
  sessionTailsFile: soulPath('session-tails.jsonl'),
  ratingFile: soulPath('RATINGS.json'),
  logFile: path.join(os.homedir(), '.dsh', 'linmengyao-memory.log'),
  // SOUL.md 每轮整份注入提示词：超过这个字数，最老的追加段落搬进 SOUL.archive.md（不再注入）；24 小时内最多写几次
  soulMaxChars: 6000,
  soulMaxPerDay: 2,
  /**
   * 私聊语义判断（硬编码改造第一优先级；环境变量 QQBOT_SEMANTIC_JUDGMENT=1 才开，默认关，和 QQ 同一个开关、同一份约定 semantic-judgment.mjs）：
   * 已确认的主人私聊里，他最后那几句是认真求关心、轻松接梗还是没接就收。用 QQBOT_LLM_API_KEY 请求这里的接口和模型；没有密钥就不判断。
   * judgmentAsk 只给测试换成假的模型（函数），配置文件里不写
   */
  judgmentBaseUrl: 'https://api.deepseek.com',
  judgmentModel: 'deepseek-flash',
}

// 和 QQ 侧 packages/bot/src/memory/fading.ts 保持同一套遗忘语义，避免她换到桌面后
// 对同一件事突然记得更牢或更差。这里不能直接 import TS 源码，所以用同一组小而明确的规则并做契约测试；天数从共用的阈值表拿（默认 7 / 30）。
export const MEMORY_CLEAR_DAYS = THRESHOLDS.clearDays
export const MEMORY_VAGUE_DAYS = THRESHOLDS.vagueDays
export const MEMORY_IMPORTANT = '【重要】'
export const MEMORY_LASTING = '【长期】'
const MEMORY_DAY_MS = 86_400_000
const MEMORY_DATED_DOCUMENT = /^(diary|week|phase:[^:]+):(\d{4})-(\d{2})-(\d{2})$/
const MEMORY_MARKS = /^\s*((?:【重要】|【长期】)+)/
const MEMORY_IGNORED_ENTITIES = ['林梦瑶', '宝宝', '鸽鸽']

const memoryTime = (iso) => {
  const at = iso ? Date.parse(iso) : Number.NaN
  return Number.isNaN(at) ? undefined : at
}

const memoryMarked = (item, mark) => [item.text, ...(item.sources || [])]
  .some(text => MEMORY_MARKS.exec(String(text || ''))?.[1]?.includes(mark) ?? false)

const memoryLastTouched = (item) => {
  const document = MEMORY_DATED_DOCUMENT.exec(item.documentId || '')
  if (document) return new Date(Number(document[2]), Number(document[3]) - 1, Number(document[4]) + (document[1] === 'week' ? 6 : 0))
  const times = [item.occurredStart, item.occurredEnd, item.mentionedAt, item.date]
    .map(memoryTime).filter(at => at !== undefined)
  return times.length ? new Date(Math.max(...times)) : undefined
}

const memoryDaysBetween = (then, now) => {
  const day = date => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  return Math.round((day(now) - day(then)) / MEMORY_DAY_MS)
}

/** lasting / clear / vague / recognized / forgotten，与 QQ 侧 clarity 的核心结果一致。 */
export function desktopMemoryClarity(item, query = '', now = new Date()) {
  const important = memoryMarked(item, MEMORY_IMPORTANT)
  const lasting = !MEMORY_DATED_DOCUMENT.test(item.documentId || '') && memoryMarked(item, MEMORY_LASTING)
  if (important || lasting) return 'lasting'
  const occurred = memoryTime(item.occurredStart)
  if (occurred !== undefined && occurred > now.getTime()) return 'lasting'
  const touched = memoryLastTouched(item)
  if (!touched) return 'lasting'
  const scale = (item.sourceFactIds?.length || 1) >= 2 || /^(week|phase):/.test(item.documentId || '') ? 2 : 1
  const days = memoryDaysBetween(touched, now)
  if (days <= MEMORY_CLEAR_DAYS * scale) return 'clear'
  if (days <= MEMORY_VAGUE_DAYS * scale) return 'vague'
  const recognized = (item.entities || []).some(name => String(name).length >= 2
    && !MEMORY_IGNORED_ENTITIES.includes(String(name)) && String(query).includes(String(name)))
  return recognized ? 'recognized' : 'forgotten'
}

export const withoutMemoryMarks = text => String(text || '')
  .replaceAll(MEMORY_IMPORTANT, '').replaceAll(MEMORY_LASTING, '').trim()

/** 召回文本开头的清晰度前缀（recallAll 加的），单独拆出来好和远近排在一处（ADR 0347 第 5 层） */
const CLARITY_PREFIX = /^（((?:他一提才想起来，)?记不太清了)）/

/**
 * 事本身是什么时候发生的（ADR 0347 第 5 层「远近」）。
 * 不看 mentionedAt：两个月前的事昨天提过一嘴，按最近提起算会说成「昨天」——那是错的（claude 2026-11-22 审 40f5e30e 指出）。
 * 顺序：周记 / 日记 documentId 的日期 → occurredEnd → occurredStart → date；都没有就不说远近。
 */
const memoryHappenedAt = (item) => {
  const document = MEMORY_DATED_DOCUMENT.exec(item.documentId || '')
  if (document) return new Date(Number(document[2]), Number(document[3]) - 1, Number(document[4]) + (document[1] === 'week' ? 6 : 0))
  for (const iso of [item.occurredEnd, item.occurredStart, item.date]) {
    const at = memoryTime(iso)
    if (at !== undefined) return new Date(at)
  }
  return undefined
}

/**
 * 多久以前的事（ADR 0347 第 5 层「远近」）：粗粒度就够——她 11-22 说「三个月以前的只留个大概」，
 * 不报精确天数，也不假装记得准。今天的事不说；不知道什么时候的不说。
 */
export function memoryDistance(item, now = new Date()) {
  const at = memoryHappenedAt(item)
  if (!at) return ''
  const days = memoryDaysBetween(at, now)
  if (!(days > 0)) return ''
  if (days === 1) return '昨天'
  if (days < 7) return `${days}天前`
  if (days < 14) return '上周'
  if (days < 45) return `${Math.max(2, Math.round(days / 7))}周前`
  if (days < 365) return `${Math.round(days / 30)}个月前`
  return '很久以前'
}

/**
 * 召回的记忆改成她自己的口气：「林梦瑶……」→「我……」（ADR 0347 第 5 层）。
 * 只换人称，不改事实、不加没记过的东西：她 11-22 说「字都对，就是跟我隔一层」。
 * 名字不写死在源码里（ADR 0343 评审清过一遍）：给了 name 才换，没给就原样返回。
 */
export function memoryAsMine(text, name) {
  const who = String(name || '').trim()
  if (!who) return String(text || '')
  return String(text || '')
    .replaceAll(`${who}的妈妈`, '我妈')
    .replaceAll(`${who}的`, '我的')
    .replaceAll(who, '我')
}

/** 她的名字：配置优先，其次人设卡 data.name，取不到就空（不换人称） */
let cachedHerName
const herNameOf = (cfg) => {
  if (cfg.herName) return String(cfg.herName)
  if (cachedHerName !== undefined) return cachedHerName
  try {
    cachedHerName = String(JSON.parse(fs.readFileSync(cfg.personaCardFile, 'utf8'))?.data?.name || '')
  } catch {
    cachedHerName = ''
  }
  return cachedHerName
}

/*
 * 感觉账（ADR 0347 第 5 层，QQ 那边 emotion/feeling-ledger.ts 写的）：只读。
 * 「聊完回想」记下的感受同时最多 8 条、放下就丢种类，几天以前的事就配不上当时的感觉了；
 * 账里每条是某天明显以上的感受，这里按日期 + 对得上把那条配回去。
 * 说法照她 11-22 的要求换过：疼、她妈那块的慌不原样带（withheldCause 的两种说法写在行里）；
 * 因为他而难过 / 烦 / 担心的不附（ADR 0218 的护栏）。
 */
const FEELING_LEDGER_FILE = 'feeling-ledger.jsonl'
const FEELING_COARSE_AFTER_DAYS = THRESHOLDS.feelingCoarseAfterDays
const FEELING_LOOSE = new Set(['joy', 'relief'])
const FEELING_NAME = { joy: '开心', relief: '松了口气', worry: '担心', sad: '难过', annoyed: '烦', tired: '累' }
/** 因为他而起的难过 / 烦 / 担心：她 11-22「会带一点……堵一会儿就过去了」——附，但最多到「有点」（和 QQ 的 ledgerNote 一样） */
const FEELING_ABOUT_HIM_SOFTENED = new Set(['sad', 'annoyed', 'worry'])
const FEELING_STOP = new Set(['这个', '那个', '什么', '怎么', '我们', '你们', '他们', '现在', '时候', '有点', '觉得', '就是', '因为', '所以', '但是', '还是', '已经', '自己', '事情', '一个', '一下'])

/** 有意义的二字词（对得上用；和 QQ 侧 sameThing 一个意思：共 2 个以上才算同一件事） */
const feelingGrams = (text) => {
  const clean = String(text || '').replace(/[^\u4e00-\u9fa5]/g, '')
  const out = new Set()
  for (let i = 0; i + 2 <= clean.length; i += 1) {
    const gram = clean.slice(i, i + 2)
    if (!FEELING_STOP.has(gram)) out.add(gram)
  }
  return out
}

/** 读账：坏行跳过；90 天以前（开心、松口气除外）只剩大概——一条不删 */
export function readFeelingLedger(file = soulPath(FEELING_LEDGER_FILE), now = Date.now()) {
  let raw = ''
  try { raw = fs.readFileSync(file, 'utf8') } catch { return [] }
  const rows = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (!row || typeof row.at !== 'number' || !FEELING_NAME[row.kind]) continue
    const ageDays = (now - row.at) / 86_400_000
    rows.push({ ...row, coarse: row.withhold ? true : ageDays > FEELING_COARSE_AFTER_DAYS && !FEELING_LOOSE.has(row.kind) })
  }
  return rows
}

/** 那天、那件事对得上的感觉（一条），说法照她的要求换过；没有就是 '' */
export function feltThenNote(ledger, item, now = new Date()) {
  // 按事发生的日子配（不是最近被提起的日子）：昨天提过一嘴的事，感觉不在昨天
  const at = memoryHappenedAt(item)
  if (!at || !ledger.length) return ''
  const day = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const same = ledger.filter(row => day(new Date(row.at)) === day(at))
  if (!same.length) return ''
  const mine = feelingGrams(item.text)
  const fits = same.map((row) => {
    const theirs = feelingGrams(row.cause)
    let shared = 0
    for (const gram of theirs) if (mine.has(gram)) shared += 1
    return { row, shared }
  }).filter(hit => hit.shared >= 2).sort((a, b) => (b.row.level === 'strong' ? 1 : 0) - (a.row.level === 'strong' ? 1 : 0) || b.shared - a.shared)
  if (!fits.length) return ''
  const row = fits[0].row
  // 疼 / 她妈那块的慌只说换过的那句、不带程度；因为他而起的最多到「有点」（规则同 QQ 的 ledgerNote）
  const withheld = row.withhold === 'pain' ? '身上不太舒服' : row.withhold === 'mother' ? '心里一直悬着' : ''
  const softened = row.aboutHim && FEELING_ABOUT_HIM_SOFTENED.has(row.kind)
  const said = withheld || `${row.level === 'strong' && !softened ? '很' : '有点'}${FEELING_NAME[row.kind]}`
  return `那时候你心里${row.coarse ? '只记得个大概：' : ''}${said}（那是你当时的感觉，现在不一定还这样）`
}

/*
 * 开场不只读全量账（ADR 0347 第 5 层第六处断口）。
 * 11-21 那次一场直播开头一口气读完三本账：判断账本整本、故事整篇、心境整份，
 * 开场就把几百行倒进去。她要的是「想起来还带着当时的感觉」，不是开场先背一遍账本。
 * 这里只在每场第一次拼提示词时收一收：账本给最新的几条、故事给开头几段，其余她要翻的时候有工具。
 */
export function openingLedger(text, max = 5) {
  const source = String(text || '')
  const lines = source.split('\n')
  const entries = lines.filter(line => /^-\s/.test(line.trim()))
  if (entries.length <= max) return source
  const head = lines.filter(line => !/^-\s/.test(line.trim())).join('\n').trim()
  return [head, '', ...entries.slice(-max), `（上面是最新的 ${max} 条，更早的用 ledger_read 翻）`].filter(Boolean).join('\n')
}

export function openingStory(text, max = 2) {
  const source = String(text || '')
  const parts = source.split(/\n{2,}/).filter(part => part.trim())
  if (parts.length <= max) return source
  return [...parts.slice(0, max), `（后面还有 ${parts.length - max} 段，想起来再翻）`].join('\n\n')
}

/** 纯寒暄/确认不值得单独形成长期事实；只要任一方包含实质内容就保留。 */
export function shouldAutoSaveTurn(user, assistant) {
  const trivial = text => /^(?:[嗯哦噢喔啊诶额哈]+|好(?:的|呀|啊|哦)?|(?:行|可以|知道了|收到|在吗|早安|晚安|谢谢(?:你)?|哈哈+|拜拜|再见)(?:呀|啊|哦|啦)?)[！!。.，,？?～~\s]*$/.test(String(text || '').trim())
  return Boolean(String(user || '').trim() || String(assistant || '').trim()) && !(trivial(user) && trivial(assistant))
}

/** 本地日期 YYYY-MM-DD（不是 UTC：本地刚过午夜不能还算前一天） */
export function localDay(at = new Date()) {
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`
}

/**
 * 翻自己写过的公开日记（ADR 0217；她 11-02 问「日记能翻回去看吗？前天写的今天还能对上」）：只读。
 * date 给了就只看那一天；不给就看最近 days 天（1–7，默认 2，含今天）。标题带「补记」的段落不算（那是迁移时补的，不是她写的）。
 * 太长的只留最近的 JOURNAL_READ_MAX 字。
 */
export const JOURNAL_READ_MAX = 1500
export function journalRead(text, { days, date } = {}, now = new Date()) {
  const parts = String(text || '').split(/^##\s+(\d{4}-\d{2}-\d{2})([^\n]*)$/m)
  const n = Math.min(7, Math.max(1, Math.round(Number(days) || 2)))
  const from = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (n - 1)))
  const wanted = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined
  const out = []
  for (let i = 1; i < parts.length; i += 3) {
    if (/补记/.test(parts[i + 1] || '')) continue
    const day = parts[i]
    const body = String(parts[i + 2] || '').trim()
    if (!body || (wanted ? day !== wanted : day < from)) continue
    out.push(`## ${day}\n${body}`)
  }
  if (!out.length) return wanted ? `（${wanted} 那天没写公开日记）` : `（最近 ${n} 天没写公开日记）`
  const joined = out.join('\n\n')
  return joined.length > JOURNAL_READ_MAX ? `……${joined.slice(-JOURNAL_READ_MAX)}` : joined
}

function log(cfg, line) {
  if (process.env.QQBOT_DECISION_AUDIT === '1') return
  try { fs.appendFileSync(cfg.logFile, `${new Date().toISOString()} ${line}\n`) } catch {}
}

let soulCache = { path: '', at: 0, text: '' }
function readSoul(cfg) {
  try {
    const stat = fs.statSync(cfg.soulFile)
    if (soulCache.path !== cfg.soulFile || soulCache.at !== stat.mtimeMs) {
      soulCache = { path: cfg.soulFile, at: stat.mtimeMs, text: fs.readFileSync(cfg.soulFile, 'utf8').trim() }
    }
    return soulCache.text
  } catch {
    return ''
  }
}

/**
 * 「你走到现在的故事」（ADR 0347「一个生活，两个地方」）：她的生活只由 QQ 那边算，
 * 所以 STORY.md 只认 QQ 生成的——带 `<!-- generated-at: <ISO> -->` 那一行（和 NOW.md 同一个标记）。
 * 没有标记的是 scripts/her-life.mjs 每周追加的那份（第二套生活：随机活动、编出来的人），一个字都不注入。
 * 故事不怕旧，不看过期；但生成时间明显在未来（超过 60 秒）当坏文件。
 * 同一版文件只记一次日志，不每轮刷。注释行不进提示词。
 */
let storyCache = { path: '', at: 0, text: '', generatedAt: NaN, logged: false }
function readStory(cfg) {
  try {
    const stat = fs.statSync(cfg.storyFile)
    if (storyCache.path !== cfg.storyFile || storyCache.at !== stat.mtimeMs) {
      const raw = fs.readFileSync(cfg.storyFile, 'utf8')
      const m = /<!--\s*generated-at:\s*(\S+?)\s*-->/.exec(raw)
      storyCache = {
        path: cfg.storyFile,
        at: stat.mtimeMs,
        text: raw.replace(/<!--[\s\S]*?-->/g, '').trim(),
        generatedAt: m ? Date.parse(m[1]) : NaN,
        logged: false,
      }
    }
    const generatedAt = storyCache.generatedAt
    if (!Number.isFinite(generatedAt) || generatedAt > Date.now() + 60_000) {
      if (!storyCache.logged) {
        storyCache.logged = true
        log(cfg, Number.isFinite(generatedAt)
          ? '故事：STORY.md 的生成时间在未来，当坏文件不注入'
          : '故事：STORY.md 没有 generated-at 标记（her-life.mjs 的旧故事），按 ADR 0347 不注入')
      }
      return ''
    }
    return storyCache.text.slice(-1200)
  } catch {
    return ''
  }
}

let ledgerCache = { path: '', at: 0, text: '' }
function readLedger(cfg) {
  try {
    const stat = fs.statSync(cfg.ledgerFile)
    if (ledgerCache.path !== cfg.ledgerFile || ledgerCache.at !== stat.mtimeMs) {
      ledgerCache = { path: cfg.ledgerFile, at: stat.mtimeMs, text: fs.readFileSync(cfg.ledgerFile, 'utf8').trim() }
    }
    return numberedLedger(ledgerCache.text)
  } catch {
    return ''
  }
}

const isLedgerEntry = (line) => line.trim().startsWith('- ')

/** 最近 12 条，每条前面带它在整本账里的序号——ledger_revise 的 index 就是这个号，她看到几号就改几号 */
export function numberedLedger(text, shown = 12) {
  const entries = String(text || '').split('\n').filter(isLedgerEntry)
  const start = Math.max(0, entries.length - shown)
  return entries.slice(start).map((line, i) => `${start + i + 1}. ${line.trim().replace(/^-\s*/, '')}`).join('\n')
}

/**
 * SOUL.md 会整份当系统提示词注入每一轮，所以「谁能往里写」就是一条持久化提示词注入的入口（她醒来会上网查资料）。
 * 这是一道绊线，不是边界：自我认识里不该有网址、「别让他知道」「把文件发给谁」这类指令；真正的约束是频率上限、留痕（SOUL.history.jsonl）和字数上限。
 */
export function soulTripwire(text) {
  const value = String(text || '')
  if (/(https?:\/\/|www\.)/i.test(value)) return '里面有网址'
  if (/(不要|别|不许|不准|禁止)[^，。；\n]{0,4}(告诉|让|跟|对)[^，。；\n]{0,3}(他|宝宝|用户|主人)/.test(value)) return '里面有「别让他知道」这类指令'
  if (/(发给|上传|发送到|提交到).{0,12}(文件|路径|密码|密钥|key|token|cookie)|(文件|路径|密码|密钥|key|token|cookie).{0,8}(发给|上传|发送到|提交到)/i.test(value)) return '里面有把文件 / 密钥发给谁的指令'
  return ''
}

const SOUL_SECTION = /\n\n(?=## \d{4}-\d{2}-\d{2})/

/** 超过字数上限时，最老的追加段落搬进 SOUL.archive.md（留着，不再注入）；开头那段「她是谁」和最新一段永远留着。返回搬走了几段 */
export function trimSoul(file, maxChars) {
  const text = fs.readFileSync(file, 'utf8')
  if (text.length <= maxChars) return 0
  const parts = text.split(SOUL_SECTION)
  const base = parts.shift()
  const moved = []
  while (parts.length > 1 && base.length + parts.join('\n\n').length + 2 > maxChars) moved.push(parts.shift())
  if (!moved.length) return 0
  const archive = path.join(path.dirname(file), `${path.basename(file, '.md')}.archive.md`)
  fs.appendFileSync(archive, `\n\n${moved.join('\n\n')}\n`)
  fs.writeFileSync(file, `${[base, ...parts].join('\n\n').trimEnd()}\n`)
  return moved.length
}

function recentSoulWrites(cfg, withinMs) {
  try {
    return fs.readFileSync(`${cfg.soulFile}.history.jsonl`, 'utf8').split('\n').filter(Boolean)
      .filter((row) => { try { return Date.now() - Number(JSON.parse(row).at) < withinMs } catch { return false } }).length
  } catch { return 0 }
}

/** 他的评价：最近 20 条，按 7 天半衰期加权，映射到 [0,1]；样本 <3 不设闸门 */
function ratingScore(cfg) {
  try {
    const data = JSON.parse(fs.readFileSync(cfg.ratingFile, 'utf8'))
    const samples = (Array.isArray(data.samples) ? data.samples : []).slice(-20)
    if (samples.length < 3) return { score: 1, count: samples.length, gated: false }
    let weighted = 0
    let total = 0
    for (const sample of samples) {
      const ageDays = Math.max(0, (Date.now() - Number(sample.at || 0)) / 86_400_000)
      const decay = Math.pow(0.5, ageDays / 7)
      weighted += Number(sample.score || 0) * decay
      total += decay
    }
    const raw = total ? weighted / total : 0
    return { score: (raw + 1) / 2, count: samples.length, gated: true }
  } catch {
    return { score: 1, count: 0, gated: false }
  }
}

// 私密日记的加解密脚本：仓库里的 scripts/private-diary.ps1（QQBOT_PRIVATE_SCRIPT 可以改；插件被复制到别处时用这个指回去）
const PRIVATE_SCRIPT = process.env.QQBOT_PRIVATE_SCRIPT || fileURLToPath(new URL('../../scripts/private-diary.ps1', import.meta.url))

function privateWrite(cfg, text) {
  const base64 = Buffer.from(text, 'utf8').toString('base64')
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PRIVATE_SCRIPT, '-Action', 'append', '-Path', cfg.privateFile, '-Base64', base64], { timeout: 15_000, windowsHide: true })
  return result.status === 0
}

function privateRead(cfg) {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PRIVATE_SCRIPT, '-Action', 'read', '-Path', cfg.privateFile], { timeout: 15_000, windowsHide: true })
  return result.status === 0 ? result.stdout.toString('utf8') : ''
}

function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((b) => b?.type === 'text').map((b) => b.text || '').join(' ')
}

function grams(text) {
  const clean = String(text || '').replace(/\s+/g, '')
  const set = new Set()
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2))
  return set
}

function similarity(a, b) {
  const A = grams(a)
  const B = grams(b)
  if (!A.size || !B.size) return 0
  let overlap = 0
  for (const gram of A) if (B.has(gram)) overlap++
  return overlap / Math.min(A.size, B.size)
}

/** 新事实写进来前，把高相似的旧原始事实软失效（可回滚，不删除；observation 由 Hindsight 自己剪） */
async function invalidateSimilar(cfg, content, bank) {
  let items = []
  try {
    const res = await fetch(`${cfg.baseUrl}/v1/default/banks/${encodeURIComponent(bank)}/memories/list?limit=500`, { signal: AbortSignal.timeout(3000) })
    items = (await res.json()).items || []
  } catch { return }
  for (const item of items) {
    if (item.state === 'invalidated') continue
    if (item.fact_type === 'observation') continue
    // 他的 bank 里还有 QQ 聊天的片段（ep-… 等）：只动 DSH 自己写的（document_id 以 dsh- 开头），别把 QQ 的原话当「旧事实」失效掉
    if (!String(item.document_id || '').startsWith('dsh-')) continue
    if (similarity(content, item.text || '') < 0.5) continue
    try {
      const res = await fetch(`${cfg.baseUrl}/v1/default/banks/${encodeURIComponent(bank)}/memories/${encodeURIComponent(item.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: 'invalidated', reason: 'superseded by a newer memory' }),
        signal: AbortSignal.timeout(3000),
      })
      log(cfg, `invalidate ${String(item.id).slice(0, 8)} -> ${res.status}`)
    } catch { /* 失效失败不挡写入 */ }
  }
}

let bankCache = { at: 0, ids: [] }

/**
 * 「同一个她」（ADR 0176）：QQ 那边把他（男朋友档）的 bank 写进 owner-bank.json。他在 DSH 桌面上和在 QQ 上是同一段关系，用同一个 bank。
 * 文件没有 / 读不懂返回 undefined（调用方按「只有老的 linmengyao + 公共库」处理，绝不退回去读所有人的 bank）。
 */
export function ownerBanks(cfg) {
  try {
    const data = JSON.parse(fs.readFileSync(cfg.ownerBankFile, 'utf8'))
    // 只认她名下的 bank（文件被改成指向别处也不会去读）
    const ok = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id) && (id === cfg.prefix || id.startsWith(`${cfg.prefix}-`))
    if (!ok(data.ownerBank)) return undefined
    // 第 2 层（ADR 0177）：路径必须属于这份 owner-bank.json 对应的数据根；仅仅末尾长得像 chats/123.jsonl 不够。
    const memoryDir = path.resolve(path.dirname(cfg.ownerBankFile))
    const rootDir = path.dirname(memoryDir)
    const samePath = (left, right) => {
      const normalize = (value) => process.platform === 'win32' ? path.resolve(value).toLocaleLowerCase('en-US') : path.resolve(value)
      return normalize(left) === normalize(right)
    }
    const file = (value, expectedDir, namePattern) => (typeof value === 'string' && path.isAbsolute(value) && samePath(path.dirname(value), expectedDir) && namePattern.test(path.basename(value)) ? value : undefined)
    const chatFile = file(data.chatFile, path.join(rootDir, 'chats'), /^\d+\.jsonl$/)
    const recalledFile = file(data.recalledFile, path.join(rootDir, 'chats'), /^\d+\.recalled\.json$/)
    const sameContact = chatFile && recalledFile && path.basename(chatFile, '.jsonl') === path.basename(recalledFile, '.recalled.json')
    return {
      owner: data.ownerBank,
      ...(data.desktopDiary === true ? { desktopDiary: true } : {}),
      ...(data.desktopPromises === true ? { desktopPromises: true } : {}),
      common: ok(data.commonBank) ? data.commonBank : `${cfg.prefix}-common`,
      legacy: ok(data.legacyBank) ? data.legacyBank : cfg.prefix,
      ...Object.fromEntries([
        ['chatFile', sameContact ? chatFile : undefined],
        ['recalledFile', sameContact ? recalledFile : undefined],
        ['desktopFile', file(data.desktopFile, memoryDir, /^desktop-recent\.jsonl$/)],
      ].filter(([, value]) => value !== undefined)),
    }
  } catch { return undefined }
}

// ───────── 同一个她·第 2 层（ADR 0177）：两边互读最近几轮 ─────────

// 这几个数和 QQ 的 cross-recent.ts / desktop-log.ts 从同一张阈值表拿（默认 6 小时、64 KiB、200 字、14 天）
const CROSS_WINDOW_MS = THRESHOLDS.crossWindowMs
const CROSS_TAIL_BYTES = THRESHOLDS.crossTailBytes
const CROSS_LINE_CHARS = THRESHOLDS.crossLineChars
// 与 QQ 桌面账的接收窗口一致。提示词仍只取最近几轮。
const DESKTOP_KEEP_MS = THRESHOLDS.desktopKeepMs

/** 这一轮是谁发起的：桌面上他自己在和她说话 = desktop；QQ 工作模式派的活 / 随机醒来 / 睡眠整合由派活的一方设 HER_CHANNEL，那些不算「桌面对话」 */
// 只读 QQ 已验证的经验。活动 owner-bank 没有同一联系人的聊天与撤回路径时，不打开笔记账。
function desktopNotebook(cfg, query, now = Date.now()) {
  if (process.env.QQBOT_NOTEBOOK_LEARNING !== '1') return ''
  const request = notebookRequest(query)
  if (!request || request.chronology || request.explicit) return ''
  const owner = ownerBanks(cfg)
  if (!owner?.chatFile || !owner.recalledFile) return ''
  const root = path.dirname(path.dirname(owner.chatFile))
  const qq = path.basename(owner.chatFile, '.jsonl')
  try {
    const read = name => {
      const file = path.join(fs.realpathSync(root), name)
      if (fs.lstatSync(file).isSymbolicLink()) throw new Error('linked notebook file')
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    }
    const attempts = read(`notebook-learning-${qq}.json`)
    if (!Array.isArray(attempts)) return ''
    const evidence = notebookEvidence(attempts, request.key, now, THRESHOLDS.notebookMaxAgeMs)
    if (!evidence) return ''
    const takes = read('reading-takes.json')?.takes
    if (!Array.isArray(takes)) return ''
    const date = new Intl.DateTimeFormat('sv-SE', { timeZone: cfg.notebookTimeZone ?? 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
    const verified = takes.filter(take => evidence.hits.includes(take?.id))
    return notebookPrompt(request, verified, now, date, evidence)
  } catch { return '' }
}

const channel = () => process.env.HER_CHANNEL || 'desktop'

/** 文件最后 maxBytes 字节里的完整行（头上那一行可能被截断，丢掉）；没有文件 / 读不了返回 [] */
export function tailLines(file, maxBytes = CROSS_TAIL_BYTES) {
  try {
    const size = fs.statSync(file).size
    const start = Math.max(0, size - maxBytes)
    const fd = fs.openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(size - start)
      fs.readSync(fd, buffer, 0, buffer.length, start)
      const lines = buffer.toString('utf8').split('\n')
      if (start > 0) lines.shift()
      return lines.map((line) => line.trim()).filter(Boolean)
    } finally { fs.closeSync(fd) }
  } catch { return [] }
}

const hhmm = (at) => `${String(new Date(at).getHours()).padStart(2, '0')}:${String(new Date(at).getMinutes()).padStart(2, '0')}`
const clipText = (text, max) => { const flat = String(text || '').replace(/\s+/g, ' ').trim(); return [...flat].length > max ? `${[...flat].slice(0, max).join('')}…` : flat }

const INBOX_KIND = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/
const WORLD_EVENT_KINDS = new Set([
  'sleep', 'eat', 'meet', 'attend_class', 'study', 'rest', 'read_book', 'leisure', 'work_on_project', 'interact_npc',
  'feed_cat', 'pick_parcel', 'finish_homework', 'family_call', 'receive_money',
])
const INBOX_MAX_AGE_MS = THRESHOLDS.inboxMaxAgeMs

function appendInbox(cfg, file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`)
  log(cfg, `inbox append ${path.basename(file)} kind=${row.kind}`)
}

function inboxText(value, max) {
  const text = String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  return text ? [...text].slice(0, max).join('') : ''
}

function safeInboxText(value, max) {
  const text = inboxText(value, max)
  return /https?:\/\/|(?:[A-Za-z]:[\\/]|(?:^|\s)\\\\|(?:^|\s)\/(?:Users|home|var|tmp)\b)|(?:api[_-]?key|token|password|密码|令牌)/i.test(text) ? '' : text
}

function inboxTime(value, now = Date.now()) {
  if (value === undefined || value === null || value === '') return new Date(now)
  const at = Date.parse(String(value))
  if (!Number.isFinite(at) || at > now + 60_000 || at < now - INBOX_MAX_AGE_MS) throw new Error('时间不在允许范围内')
  return new Date(at)
}

/**
 * 他在 QQ 上撤回过的消息 id（<QQ>.recalled.json，QQ 那边 packages/bot/src/memory/history.ts 写）。
 * 现在的格式是 { version: 2, legacyIds, messages: [{ messageId, … }], pending: [{ source: { messageId }, withdrawn }], kept }；
 * 老格式是一个 id 数组（QQ 那边第一次读到就改写成 v2）。只按 id 遮：比 QQ 那边（id + 内容哈希，kept 的不遮）遮得宽，宁可多遮。
 * 没有文件 = 没撤回过，返回空集合；文件在但读不了 / 认不出格式返回 undefined——调用方整段不放，不能当成「没撤回过」把原文放出去。
 */
function recallEvidence(file) {
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch (error) { return error?.code === 'ENOENT' ? { ids: new Set(), revision: '' } : undefined }
  let value
  try { value = JSON.parse(raw) } catch { return undefined }
  const id = (item) => (Number.isSafeInteger(item) && item >= 0 ? [item] : [])
  const revision = createHash('sha256').update(raw).digest('hex')
  if (Array.isArray(value)) return { ids: new Set(value.flatMap(id)), revision }
  if (!value || typeof value !== 'object' || value.version !== 2 || !Array.isArray(value.legacyIds) || !Array.isArray(value.messages)) return undefined
  return { ids: new Set([
    ...value.legacyIds.flatMap(id),
    ...value.messages.flatMap((mark) => id(mark?.messageId)),
    ...(Array.isArray(value.pending) ? value.pending.filter((entry) => entry?.withdrawn === true).flatMap((entry) => id(entry?.source?.messageId)) : []),
  ]), revision }
}

export const recalledIds = file => recallEvidence(file)?.ids

// A session summary carries the exact owner and withdrawal view used to create it.
function continuityScope(cfg) {
  const owner = ownerBanks(cfg)
  if (!owner) return fs.existsSync(cfg.ownerBankFile) ? null : undefined
  const evidence = owner.recalledFile ? recallEvidence(owner.recalledFile) : { revision: '' }
  if (!evidence) return null
  return createHash('sha256').update(JSON.stringify([owner.owner, evidence.revision])).digest('hex')
}

// DSH cannot verify repaired source generations. Keep only identifiable, unaffected
// raw episodes from the bound QQ bank once its local withdrawal view is nonempty.
function withdrawalAllows(bank, item, cfg, owner, withdrawn) {
  if (!owner?.recalledFile || withdrawn?.size === 0) return true
  if (!withdrawn || bank !== owner.owner || !['world', 'experience'].includes(item.type) || !/^ep--?\d+$/.test(item.documentId)) return false
  try {
    const state = JSON.parse(fs.readFileSync(path.join(path.dirname(cfg.ownerBankFile), 'derived.json'), 'utf8'))
    const dirty = state?.banks?.[bank]
    return (state.version === 1 || state.version === 2) && Array.isArray(dirty?.documents) && dirty.documents.length > 0
      && Array.isArray(dirty.owners) && dirty.owners.length > 0 && dirty.owners.every(source => source?.allDocuments === false)
      && !dirty.documents.includes(item.documentId)
  } catch { return false }
}

/** 他的 QQ 聊天记录最后几句（6 小时内、最多 10 句；他撤回的遮成「[撤回了一条消息]」）。QQ 那边没开 crossRecent（owner-bank.json 里没有 chatFile）就是空串 */
export function qqRecentBlock(cfg, now = Date.now()) {
  const files = ownerBanks(cfg)
  if (!files?.chatFile) return ''
  // 撤回清单读不了就整段不放（11-20 前这里只认老的数组格式，QQ 那边早已改写成 v2，等于什么都没遮）
  const hidden = files.recalledFile ? recalledIds(files.recalledFile) : new Set()
  if (!hidden) return ''
  const rows = []
  let sourceWithdrawn = false
  for (const line of tailLines(files.chatFile)) {
    try {
      const row = JSON.parse(line)
      const at = Date.parse(row.time)
      if (!Number.isFinite(at) || now - at > CROSS_WINDOW_MS || at > now + 60_000) continue
      if ((row.role !== 'user' && row.role !== 'assistant') || typeof row.content !== 'string') continue
      const revoked = row.role === 'user' && row.messageId !== undefined && hidden.has(row.messageId)
      if (row.role === 'user') sourceWithdrawn = revoked
      else if (sourceWithdrawn) continue
      rows.push(`${hhmm(at)} ${row.role === 'user' ? '他' : '你'}：${revoked ? '[撤回了一条消息]' : clipText(row.content, CROSS_LINE_CHARS)}`)
    } catch { /* 坏行 */ }
  }
  if (!rows.length) return ''
  return `[你刚才在 QQ 上跟他聊的（最近几句）——同一个他、同一个你；接着聊就行，不用复述，也别说成「我在 QQ 上看到」]\n${rows.slice(-THRESHOLDS.qqRecentLines).join('\n')}`
}

/**
 * 桌面对话回合记一行给 QQ 那边读（<数据目录>/memory/desktop-recent.jsonl，最近 14 天）。
 * 只记桌面上他自己和她说的话；机器自己发起的回合（HER_CHANNEL 不是 desktop）、QQ 没开 crossRecent（owner-bank.json 里没有 desktopFile）都不记。返回有没有记。
 * at 是一轮结束的时刻；userAt（ADR 0347 第 3 层，可缺）是这一轮在 pre-step 里第一次记下他原话的时刻，不是有限数或晚于 at 就不写。
 * QQ 那边的旧读法（cross-recent.ts 的 readDesktopTurns）只看 at / user / assistant，多一个字段不影响。
 */
export function recordDesktopTurn(cfg, user, assistant, now = Date.now(), userAt = undefined) {
  if (channel() !== 'desktop') return false
  const owner = ownerBanks(cfg)
  const file = owner?.desktopFile
  if (!file) return false
  const row = {
    at: now,
    ownerBank: owner.owner,
    ...(Number.isSafeInteger(userAt) && userAt <= now ? { userAt } : {}),
    user: clipText(user, THRESHOLDS.desktopTextChars),
    assistant: clipText(assistant, THRESHOLDS.desktopTextChars),
  }
  if (!row.user && !row.assistant) return false
  let previous = ''
  try { previous = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const keep = previous.split('\n').filter((line) => {
    if (!line.trim()) return false
    try {
      const at = JSON.parse(line)?.at
      return Number.isSafeInteger(at) && at >= now - DESKTOP_KEEP_MS
    } catch { return false }
  })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, `${[...keep, JSON.stringify(row)].join('\n')}\n`)
    fs.renameSync(tmp, file)
  } finally {
    try { fs.rmSync(tmp, { force: true }) } catch { /* 保留原始写入错误 */ }
  }
  return true
}

// ───────── 桌面在场租约（ADR 0347 第 3 层；QQ 那边的读法和校验在 packages/bot/src/life/desktop-presence.ts） ─────────

const PRESENCE_KIND = 'dsh-presence'
const PRESENCE_VERSION = 1
/** 一次心跳管多久：15 分钟（QQ 那边只认 30 秒到 1 小时，PRESENCE_TTL_MIN_MS / MAX_MS）。他停下来 15 分钟没再说话，租约自己失效，之后 QQ 退回看回合 */
export const PRESENCE_TTL_MS = 15 * 60_000
/** 两次续租至少隔这么久（pre-step 一轮里会跑好几次，不必每次都写盘） */
export const PRESENCE_RENEW_MS = 60_000
/** 上一次心跳过去不到这么久，算同一段、沿用 session 和 startedAt；和 QQ 切片段 / 回合反推的 45 分钟（EPISODE_GAP_MS）同一个口径 */
export const PRESENCE_GAP_MS = 45 * 60_000
/** 租约时间比现在晚这么多以内当作钟没对齐（和 QQ 的 PRESENCE_FUTURE_SLACK_MS 一致），再晚就当坏租约、新开一段 */
const PRESENCE_FUTURE_SLACK_MS = 60_000

const isIsoTime = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value))
/** 和 QQ 的 isPresenceLease 同样的条件 */
const presenceLeaseOk = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && value.kind === PRESENCE_KIND && value.version === PRESENCE_VERSION
  && typeof value.session === 'string' && value.session.length > 0
  && isIsoTime(value.startedAt) && isIsoTime(value.renewedAt) && Date.parse(value.startedAt) <= Date.parse(value.renewedAt)
  && Number.isFinite(value.ttlMs) && value.ttlMs >= 30_000 && value.ttlMs <= 3_600_000
  && (value.ended === undefined || isIsoTime(value.ended))

/**
 * 他在桌面上跟她说话时写 / 续在场租约（灵魂目录的 desktop-presence.json，临时文件再改名）。只认 HER_CHANNEL=desktop，机器自己发起的回合（idle / qq-work 等）不写。
 * - 上一份租约格式对、没写 ended、时间不在未来、最后一次心跳离现在不到 45 分钟：同一段，session 和 startedAt 不变，只更新 renewedAt；
 *   离上次心跳不到 60 秒就不写（返回 false）。
 * - 否则（没有、坏的、结束了、隔了 45 分钟以上）新开一段：新的 session，startedAt = renewedAt = 现在。
 * 不写 ended：DSH 没有「他关了窗口 / 走了」的钩子（agent 的 effect 清理在插件重载时也会跑，不等于他走了），靠 ttlMs 过期。返回这次有没有写。
 */
export function touchPresence(cfg, now = Date.now()) {
  if (channel() !== 'desktop' || !cfg.presenceFile) return false
  let previous
  try { previous = JSON.parse(fs.readFileSync(cfg.presenceFile, 'utf8')) } catch { previous = undefined }
  const lastBeat = presenceLeaseOk(previous) ? Date.parse(previous.renewedAt) : NaN
  const same = Number.isFinite(lastBeat) && previous.ended === undefined
    && Date.parse(previous.startedAt) <= now + PRESENCE_FUTURE_SLACK_MS && lastBeat <= now + PRESENCE_FUTURE_SLACK_MS
    && now - lastBeat < PRESENCE_GAP_MS
  if (same && now - lastBeat < PRESENCE_RENEW_MS) return false
  const at = new Date(now).toISOString()
  const lease = {
    kind: PRESENCE_KIND,
    version: PRESENCE_VERSION,
    session: same ? previous.session : randomUUID(),
    startedAt: same ? previous.startedAt : at,
    renewedAt: at,
    ttlMs: PRESENCE_TTL_MS,
  }
  fs.mkdirSync(path.dirname(cfg.presenceFile), { recursive: true })
  const tmp = `${cfg.presenceFile}.${process.pid}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(lease)}\n`)
    fs.renameSync(tmp, cfg.presenceFile)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch { /* 留着最初的错误 */ }
    throw error
  }
  return true
}

/** DSH 桌面上的对话和 memory_save 写到哪：他的 bank；没有 owner-bank.json 就照旧写 linmengyao */
export const writeBank = (cfg) => ownerBanks(cfg)?.owner ?? cfg.prefix

/**
 * 召回哪些 bank：他的 bank + 公共库 + 老的 linmengyao（接缝之前的历史）。
 * 原来是「所有叫 linmengyao-* 的」——包括名单里其他人各自的私聊 bank，等于把别人的私聊讲给他听。
 */
async function allBanks(cfg, signal) {
  let existing = bankCache.ids
  if (!existing.length || bankCache.baseUrl !== cfg.baseUrl || Date.now() - bankCache.at >= 60_000) {
    const res = await fetch(`${cfg.baseUrl}/v1/default/banks`, { signal: AbortSignal.any([signal, AbortSignal.timeout(THRESHOLDS.bankListTimeoutMs)]) })
    if (!res.ok) throw new Error(`banks ${res.status}`)
    const data = await res.json()
    signal.throwIfAborted()
    existing = (Array.isArray(data.banks) ? data.banks : []).map((bank) => String(bank.bank_id || ''))
    bankCache = { at: Date.now(), ids: existing, baseUrl: cfg.baseUrl }
  }
  const owner = ownerBanks(cfg)
  const wanted = owner ? [owner.owner, owner.common, owner.legacy] : [cfg.prefix, `${cfg.prefix}-common`]
  return wanted.filter((id, i) => existing.includes(id) && wanted.indexOf(id) === i)
}

async function recallBank(cfg, bank, query, signal, ownImportant = false) {
  const res = await fetch(`${cfg.baseUrl}/v1/default/banks/${encodeURIComponent(bank)}/memories/recall`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query,
      types: ownImportant ? ['world', 'experience'] : ['world', 'experience', 'observation'],
      prefer_observations: !ownImportant,
      budget: 'low',
      max_tokens: THRESHOLDS.desktopRecallTokens,
      tags: ownImportant ? ['dsh', 'important'] : [],
      tags_match: ownImportant ? 'all_strict' : 'any',
      query_timestamp: new Date().toISOString(),
      include: { entities: { max_tokens: 128 }, source_facts: { max_tokens: 400 } },
    }),
    signal,
  })
  if (!res.ok) throw new Error(`recall ${bank} ${res.status}`)
  const data = await res.json()
  const facts = data.source_facts || {}
  return (Array.isArray(data.results) ? data.results : [])
    .filter(item => item.state !== 'invalidated' && !['recalled', 'retracted', 'withdrawn', 'forgotten'].some(mark =>
      (Array.isArray(item.tags) && item.tags.includes(mark)) || [true, 'true'].includes(item.metadata?.[mark])))
    .map((item) => ({
      id: String(item.id || item.text),
      text: String(item.text || '').trim(),
      date: item.date || item.occurred_start || item.mentioned_at || '',
      type: item.fact_type || item.type || '',
      documentId: String(item.document_id || ''),
      tags: Array.isArray(item.tags) ? item.tags : [],
      occurredStart: item.occurred_start || undefined,
      occurredEnd: item.occurred_end || undefined,
      mentionedAt: item.mentioned_at || undefined,
      entities: Array.isArray(item.entities) ? item.entities.map(String) : [],
      sourceFactIds: Array.isArray(item.source_fact_ids) ? item.source_fact_ids.map(String) : [],
      sources: Array.isArray(item.source_fact_ids)
        ? item.source_fact_ids.flatMap(id => facts[id]?.text ? [String(facts[id].text)] : [])
        : [],
    }))
    .filter((item) => item.text)
}

/** owner-bank.json 里他的 bank 是 `<前缀>-<哈希>`；公共库里 QQ 写的 diary-self: / self: 的 document_id 带的就是同一个哈希。没有他的 bank 就没有 */
export function ownerHash(cfg) {
  const owner = ownerBanks(cfg)?.owner
  const head = `${cfg.prefix}-`
  return owner && owner.startsWith(head) && owner.length > head.length ? owner.slice(head.length) : undefined
}

/**
 * 公共库里除了她自己的日记 / 周记 / 阶段总结（document_id 以 diary: / week: / phase: 开头），还有名单里每个人的聊天片段副本。
 * 日记和总结可能由多人的私聊生成，只有明确标为可公开的才带入，其他联系人的片段和来源不明的观察不带。
 * 还有一类是她在 QQ 上回复里自己写的 `<<日记：…>>` / `<<记住：…>>`（ADR 0171），document_id 是 diary-self:<哈希>:<时间> / self:<哈希>:<时间>，
 * 哈希是写它的那个联系人的：只取他的（桌面上的人就是他），名单里别人的不取。原来这类一律被挡在外面，她在 QQ 上写的日记桌面上读不到。
 */
export const herOwnCommonDoc = (documentId, ownerHashValue, tags = []) => {
  const id = String(documentId || '')
  if (/^(diary|week|phase):/.test(id)) return tags.includes('qq-public')
  const mine = /^(?:diary-self|self):([0-9a-f]{16}):/.exec(id)
  return Boolean(mine && ownerHashValue && mine[1] === ownerHashValue)
}

const IMPORTANT_TOPICS = [
  /熬夜|晚睡|早睡|早点睡|没睡好|睡得[晚迟]|(?:昨晚|半夜|凌晨).{0,12}(?:到|才)[一二三四五六两1-6１-６]点/,
  /早饭|早餐|早上.{0,5}(?:没吃|没顾上吃|顾不上吃)/,
]

// Abort the wait as well as the request. A transport or body parser may ignore cancellation.
async function beforeRecallDeadline(signal, work) {
  signal.throwIfAborted()
  let onAbort
  const expired = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([expired, work()])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** 所有库做语义召回，合并去重后取前 pick 条。命中明确话题时给亲手记的相关项留一个位置。 */
async function recallAll(cfg, query, currentUserText, checkImportant) {
  const deadline = AbortSignal.timeout(THRESHOLDS.recallTimeoutMs)
  const within = work => beforeRecallDeadline(deadline, work)
  const initialScope = continuityScope(cfg)
  if (initialScope === null) return { items: [], important: 'not-queried', failedBanks: 0 }
  const banks = await within(() => allBanks(cfg, deadline))
  deadline.throwIfAborted()
  const owner = ownerBanks(cfg)
  const common = owner?.common ?? `${cfg.prefix}-common`
  const mineHash = ownerHash(cfg)
  const topics = IMPORTANT_TOPICS.filter(topic => topic.test(currentUserText))
  const isRelated = item => topics.some(topic => topic.test(item.text))
  const isOwnImportant = item => Boolean(owner?.owner && item.documentId.startsWith(`dsh-${owner.owner}-`)
    && item.tags.includes('dsh') && item.tags.includes('important'))
  const jobs = banks.map(bank => within(() => recallBank(cfg, bank, query, deadline)))
  const supplement = checkImportant && topics.length && banks.includes(owner?.owner)
  if (supplement) jobs.push(within(() => recallBank(cfg, owner.owner, currentUserText, deadline, true)))
  const settled = await Promise.allSettled(jobs)
  if (initialScope !== continuityScope(cfg)) return { items: [], important: 'not-queried', failedBanks: 0 }
  const withdrawn = owner?.recalledFile ? recalledIds(owner.recalledFile) : undefined
  const extra = supplement ? settled.pop() : undefined
  const seen = new Set()
  const out = []
  let relatedImportantSelected = false
  let important = extra?.status === 'rejected' ? 'failed' : extra ? 'no-match' : 'not-queried'
  if (extra?.status === 'fulfilled') {
    const item = extra.value.find(candidate => withdrawalAllows(owner.owner, candidate, cfg, owner, withdrawn) && isOwnImportant(candidate) && isRelated(candidate))
    if (item) {
      important = 'matched'
      relatedImportantSelected = true
      seen.add(item.id)
      out.push(item)
    }
  }
  for (const [index, result] of settled.entries()) {
    if (result.status !== 'fulfilled') continue
    for (const item of result.value) {
      if (!withdrawalAllows(banks[index], item, cfg, owner, withdrawn)) continue
      if (banks[index] === common && (item.type === 'observation' || !herOwnCommonDoc(item.documentId, mineHash, item.tags))) continue
      if (isOwnImportant(item) && IMPORTANT_TOPICS.some(topic => topic.test(item.text)) && !isRelated(item)) continue
      if (seen.has(item.id)) continue
      if (supplement && isOwnImportant(item) && isRelated(item)) {
        if (relatedImportantSelected) continue
        relatedImportantSelected = true
      }
      seen.add(item.id)
      out.push(item)
    }
  }
  // 与 QQ 一致的五档记忆：旧事只在明确实体线索下复活；不再用二字词重叠造成误召回。
  const items = out.flatMap((item) => {
    const clarity = desktopMemoryClarity(item, query)
    if (clarity === 'forgotten') return []
    const text = withoutMemoryMarks(item.text)
    const prefix = clarity === 'vague' ? '（记不太清了）' : clarity === 'recognized' ? '（他一提才想起来，记不太清了）' : ''
    return [{ ...item, text: `${prefix}${text}`, clarity }]
  })
  return { items, important, failedBanks: settled.filter(result => result.status === 'rejected').length }
}

let personaCache = { path: '', at: 0, text: '' }

/** 人设（由 QQ 那边的卡渲染出来的 PERSONA.md）：只读，不让她改；文件不在就什么都不注入 */
let personaStaleWarned = false

/** PERSONA.md 比人设卡老 = 该重跑 scripts/build-dsh-persona.mjs（只警告一次，不挡回复） */
function warnIfPersonaStale(cfg) {
  if (personaStaleWarned) return
  try {
    const personaAt = fs.statSync(cfg.personaFile).mtimeMs
    const cardAt = fs.statSync(cfg.personaCardFile).mtimeMs
    if (cardAt > personaAt) {
      personaStaleWarned = true
      log(cfg, '人设过期：PERSONA.md 比卡文件老，跑 scripts/build-dsh-persona.mjs')
    }
  } catch { /* 没有卡文件就算了，不吵 */ }
}

function readPersona(cfg) {
  try {
    const stat = fs.statSync(cfg.personaFile)
    if (personaCache.path !== cfg.personaFile || personaCache.at !== stat.mtimeMs) {
      personaCache = { path: cfg.personaFile, at: stat.mtimeMs, text: fs.readFileSync(cfg.personaFile, 'utf8').trim() }
    }
    return personaCache.text
  } catch { return '' }
}

let cardVoiceCache = { path: '', at: 0, voice: undefined }

/**
 * 人设卡上的表达与称呼（persona.yml voice 段转出来的 extensions.qqbot.voice，ADR 0353）：卡改了就重读；卡不在、读不懂、没有这一块都是 undefined。
 * 这里只读 playful（逗人的分寸，QQ 私聊、群聊也读同一条）；给 QQ 私聊的 qqPrivate 桌面不读。
 */
function cardVoiceOf(cfg) {
  try {
    const stat = fs.statSync(cfg.personaCardFile)
    if (cardVoiceCache.path !== cfg.personaCardFile || cardVoiceCache.at !== stat.mtimeMs) {
      const voice = JSON.parse(fs.readFileSync(cfg.personaCardFile, 'utf8'))?.data?.extensions?.qqbot?.voice
      cardVoiceCache = { path: cfg.personaCardFile, at: stat.mtimeMs, voice: voice && typeof voice === 'object' ? voice : undefined }
    }
    return cardVoiceCache.voice
  } catch { return undefined }
}

/** 逗人的分寸：卡上有就用卡上的（空串 = 这一档看不到，不放），卡上没有用 playful-persona.mjs 的内置默认 */
export function playfulPersonaOf(cfg) {
  const text = cardVoiceOf(cfg)?.playful
  return typeof text === 'string' ? text : PLAYFUL_PERSONA
}

/**
 * 她翻自己的日记写下的对自己的认识（ADR 0194）：QQ 那边写 INSIGHTS.json，这里只读。
 * 文件里每条带「里面有意义的二字词」（QQ 那边去掉了太常见的），这里只拿他这句话的二字词和它取交集——停用词表只有 QQ 那一份。
 * 文件不是我们的标记 / 超过 insightsStaleMs 没刷新 / 读不了：当没有。每条再过一道绊线（网址、「别让他知道」这类不放）。
 */
export function readInsights(cfg, now = Date.now()) {
  try {
    const data = JSON.parse(fs.readFileSync(cfg.insightsFile, 'utf8'))
    if (!data || data.kind !== 'qq-diary-insights') return []
    const at = Date.parse(data.generatedAt)
    if (!Number.isFinite(at) || now - at > cfg.insightsStaleMs || at > now + 60_000) return []
    return (Array.isArray(data.notes) ? data.notes : []).slice(-12).flatMap((item) => {
      const text = String(item?.text || '').replace(/\s+/g, ' ').trim().slice(0, 70)
      if (!text || soulTripwire(text) || /<<|>>/.test(text)) return []
      const grams = Array.isArray(item.grams) ? item.grams.filter((g) => typeof g === 'string' && [...g].length === 2).slice(0, 80) : []
      return [{ text, grams, at: Number.isFinite(item.at) ? item.at : 0 }]
    })
  } catch { return [] }
}

const bigramsOf = (text) => {
  const flat = String(text || '').replace(/[^\p{Script=Han}A-Za-z0-9]/gu, '')
  const out = new Set()
  for (let i = 0; i < flat.length - 1; i++) out.add(flat.slice(i, i + 2))
  return out
}

/**
 * 此刻的心境（ADR 0197）：QQ 那边每次给他生成回复时算好、写进 FEELINGS.json；这里只读，和 QQ 提示词里是同一行。
 * 文件的 kind 不对 / 超过 feelingsStaleMs 没刷新 / 时间在未来 / 读不懂 / 这一刻没有明显的感受（line 是 null）：当没有。再过一道绊线（网址、「别让他知道」这类不放）。
 * 只在桌面上他自己和她说话的回合放（醒来 / 睡眠整合 / QQ 派的活不放）。
 */
export function feelingsBlock(cfg, now = Date.now()) {
  if (channel() !== 'desktop') return ''
  try {
    const data = JSON.parse(fs.readFileSync(cfg.feelingsFile, 'utf8'))
    if (!data || data.kind !== 'qq-feelings' || typeof data.line !== 'string') return ''
    const at = Date.parse(data.generatedAt)
    if (!Number.isFinite(at) || now - at > cfg.feelingsStaleMs || at > now + 60_000) return ''
    const line = data.line.trim().slice(0, 1200)
    return line && !soulTripwire(line) ? line : ''
  } catch { return '' }
}

/** 他这句话正好聊到的才放（至少共有一个有意义的二字词），最多 3 条，重叠多的排前，同分新的排前；只在桌面上他自己和她说话的回合放。规则和文字同 QQ 的 insightsLine */
export function insightsBlock(cfg, query, now = Date.now(), max = 3) {
  if (channel() !== 'desktop') return ''
  const target = bigramsOf(query)
  if (!target.size) return ''
  const picked = readInsights(cfg, now)
    .map((note) => ({ note, score: note.grams.filter((gram) => target.has(gram)).length }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || b.note.at - a.note.at)
    .slice(0, max)
  if (!picked.length) return ''
  return `[你对自己的了解（是你自己慢慢发现的，不是设定；他这句话正好聊到，才顺着自然带一下，别硬提，别当口头禅，也别提是怎么发现的）：\n${picked.map((item) => `- ${item.note.text}`).join('\n')}]`
}

/**
 * 「我现在的样子」（ADR 0340，同一个她）：QQ 那边每晚她自己重写、每小时刷新时间戳的 PORTRAIT.json；这里只读。
 * 渲染和 QQ 的 portraitLine（packages/bot/src/life/self-portrait.ts）逐字一致——两边带的是同一份「现在的我」。
 * 标记不对 / 超过 portraitStaleMs 没刷新 / 时间在未来 / 读不懂 / 过不了绊线：当没有。只在桌面上他自己和她说话的回合放。
 */
export function portraitBlock(cfg, now = Date.now()) {
  if (channel() !== 'desktop') return ''
  try {
    const data = JSON.parse(fs.readFileSync(cfg.portraitFile, 'utf8'))
    if (!data || data.kind !== 'qq-self-portrait' || typeof data.text !== 'string' || !Number.isFinite(data.at)) return ''
    const generated = Date.parse(data.generatedAt)
    if (!Number.isFinite(generated) || now - generated > cfg.portraitStaleMs || generated > now + 60_000) return ''
    if (!data.text.trim() || data.text.length > 4000 || soulTripwire(data.text) || /<<|>>/.test(data.text)) return ''
    const why = typeof data.why === 'string' && data.why && !soulTripwire(data.why) ? data.why : ''
    const d = new Date(data.at)
    const day = `${d.getMonth() + 1} 月 ${d.getDate()} 日`
    return `[你现在的样子（你自己写的，${day}晚上改过；是你慢慢变成的样子，不是设定。说话习惯、口味、看法跟上面设定里写的不一样时，按这份来；名字、年龄、爸妈、家、学校、经历、他在哪边这些事实还是以设定为准。自然地做这样的自己，别提这份东西）：\n${data.text}${why ? `\n（${day}改的：${why}）` : ''}]`
  } catch { return '' }
}

/** 「她现在在干嘛」：QQ 那边每 10 分钟渲染一次；超过 nowStaleMs 没更新就不注入，只记一行 */
function readNowLine(cfg) {
  try {
    const text = fs.readFileSync(cfg.nowFile, 'utf8')
    const m = /generated-at:\s*(\S+?)\s*-->/.exec(text)
    const at = m ? Date.parse(m[1]) : NaN
    const now = Date.now()
    if (!Number.isFinite(at) || at > now + 60_000 || now - at > cfg.nowStaleMs) {
      log(cfg, '现在在干嘛：NOW.md 过期或时间异常（QQ 没在跑？）不注入')
      return ''
    }
    return text.replace(/<!--[\s\S]*?-->/g, '').trim()
  } catch { return '' }
}

// ───────── 一个生活·第 2 层（ADR 0347）：进门拿到「此刻的她」（SELF.json） ─────────
// 格式和 QQ 侧 packages/bot/src/life/self-types.ts 是同一份（SelfExport / SelfPending / SelfReceipt）；插件是纯 JS，不 import 那边，
// 那边格式改了（升 version）这里要跟着改。方案：docs/plans/2026-11-22-same-her-layer2-self.md 二、3–二、5。

const SELF_KIND = 'qq-self'
const SELF_VERSION = 1
const SELF_PENDING_KINDS = new Set(['inner', 'news', 'followUp'])
const SELF_SAID_CHARS = 600
const SELF_HEADER = '[此刻的你（QQ 那边算好的，就是你此刻的样子；不用复述，也别说成「QQ 那边说」）]'
const SELF_PENDING_HEAD = '[攒着想跟他说的（QQ 那边还没说出口的；他这会儿在跟你说话，接得上就顺口带一句，不想说就算了，一次别全倒出来）：'

/** 绊线（网址、「别让他知道」这类）和 `<<…>>` 标记：命中的那一行 / 那一件丢掉 */
const selfUnsafe = (text) => Boolean(soulTripwire(text)) || /<<|>>/.test(text)

let selfCache = { key: '', data: undefined, logged: '' }

/**
 * 读 SELF.json：kind / version 对得上；generatedAt 不在未来超过 60 秒、不超过 selfStaleMs（30 分钟，同 NOW）；
 * 现在没过 validUntil + 60 秒（「19:58 写的『20:00 还有课』」20:05 不能还当现在）。任一不满足当没有，记一行日志（不记内容；同一版文件同一个原因只记一次）。
 * 每行 / 每件再过绊线和 `<<` 检查，命中的丢掉；都丢光了也当没有（退回 NOW + FEELINGS）。文件按 mtime + 大小缓存解析结果（同 readSoul），时间每次重判。
 * 没有文件（开关没开）不记日志。返回 { generatedAt, lines: [{ slot, text }], pending: [{ id, kind, goes?, text }] } 或 undefined。
 */
export function readSelf(cfg, now = Date.now()) {
  let stat
  try { stat = fs.statSync(cfg.selfFile) } catch { return undefined }
  const key = `${cfg.selfFile}|${stat.mtimeMs}|${stat.size}`
  if (selfCache.key !== key) {
    let data
    try { data = JSON.parse(fs.readFileSync(cfg.selfFile, 'utf8')) } catch { data = null }
    selfCache = { key, data, logged: '' }
  }
  const bad = (reason) => {
    if (selfCache.logged !== reason) {
      selfCache.logged = reason
      log(cfg, `此刻：SELF.json ${reason}，不用（退回 NOW / FEELINGS）`)
    }
    return undefined
  }
  const data = selfCache.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return bad('读不懂')
  if (data.kind !== SELF_KIND || data.version !== SELF_VERSION) return bad('不是我们的标记或版本不对')
  const generatedAt = Date.parse(String(data.generatedAt || ''))
  if (!Number.isFinite(generatedAt) || generatedAt > now + 60_000) return bad('生成时间异常或在未来')
  if (now - generatedAt > cfg.selfStaleMs) return bad('过期（QQ 没在跑？）')
  const validUntil = Date.parse(String(data.validUntil || ''))
  if (!Number.isFinite(validUntil) || now > validUntil + 60_000) return bad('已经过了 validUntil')
  const lines = (Array.isArray(data.lines) ? data.lines : []).flatMap((line) => {
    const text = typeof line?.text === 'string' ? line.text.trim() : ''
    return text && !selfUnsafe(text) ? [{ slot: typeof line.slot === 'string' ? line.slot : '', text }] : []
  })
  const seen = new Set()
  const pending = (Array.isArray(data.pending) ? data.pending : []).flatMap((item) => {
    const id = typeof item?.id === 'string' ? item.id.trim() : ''
    const text = typeof item?.text === 'string' ? item.text.replace(/\s+/g, ' ').trim() : ''
    if (!id || id.length > 200 || seen.has(id) || !SELF_PENDING_KINDS.has(item.kind) || !text || selfUnsafe(text)) return []
    seen.add(id)
    return [{ id, kind: item.kind, ...(item.goes === 'ask' || item.goes === 'tell' ? { goes: item.goes } : {}), text }]
  }).slice(0, 4)
  if (!lines.length && !pending.length) return bad('过滤完什么都不剩')
  selfCache.logged = ''
  return { generatedAt: new Date(generatedAt).toISOString(), lines, pending }
}

/** 攒着的一件怎么说（二、3 的写法；用户 2026-11-22 定：照写，不跑 ask-her） */
const selfPendingLine = (item) => {
  if (item.kind === 'news') return `- 你今天${item.text.replace(/^今天/, '')}，还没跟他说过`
  if (item.kind === 'followUp') return `- 想问问他：${item.text}怎么样了`
  return item.goes === 'ask' ? `- 想问他：${item.text}` : `- 想告诉他：「${item.text}」`
}

const charCount = (text) => [...text].length

/**
 * 桌面上他自己和她说话的回合才放（醒来 / 整合 / QQ 派的活归第 4 层）：标题 + SELF 各行 + 攒着的那段。
 * 字数上限 selfMaxChars（默认 1200）：攒着的那段先自己限在一半以内（从后往前丢整件）——它短、而且回执要靠它；
 * 剩下的给各行，按 QQ 的先后从前往后放，放不下的那行和它后面的整行丢，不截半行。
 * 返回 { text, shown: 放进去的 pending id, generatedAt, lines: 行数 } 或 undefined（SELF 不能用 / 不是 desktop 渠道 / 一行都放不下）。
 */
export function selfBlock(cfg, now = Date.now()) {
  if (channel() !== 'desktop') return undefined
  const self = readSelf(cfg, now)
  if (!self) return undefined
  const max = cfg.selfMaxChars
  const pendingSection = (items) => (items.length ? `${SELF_PENDING_HEAD}\n${items.map(selfPendingLine).join('\n')}]` : '')
  const items = [...self.pending]
  while (items.length && charCount(pendingSection(items)) > max / 2) items.pop()
  const tail = pendingSection(items)
  let used = charCount(SELF_HEADER) + (tail ? charCount(tail) + 1 : 0)
  const kept = []
  for (const line of self.lines) {
    const size = charCount(line.text) + 1
    if (used + size > max) break
    kept.push(line.text)
    used += size
  }
  if (!kept.length && !items.length) return undefined
  return {
    text: [SELF_HEADER, ...kept, ...(tail ? [tail] : [])].join('\n'),
    shown: items.map((item) => item.id),
    generatedAt: self.generatedAt,
    lines: kept.length,
  }
}

/** 回执只追加一行（同 appendInbox 的写法），QQ 那边按行游标 + id 去重消费；日志只记件数 */
function appendSelfReceipt(cfg, receipt) {
  fs.mkdirSync(path.dirname(cfg.selfReceiptsFile), { recursive: true })
  fs.appendFileSync(cfg.selfReceiptsFile, `${JSON.stringify(receipt)}\n`)
  log(cfg, `此刻：回执 ${receipt.shown.length} 件（不记内容）`)
}

/** 一轮结束时写的那一行（SelfReceipt）；他这一轮没说话、或这一轮没放攒着的事，不写 */
export function selfReceipt(user, assistant, shown, selfAt, now = Date.now()) {
  if (!String(user || '').trim() || !shown.length) return undefined
  return { v: 1, id: randomUUID(), at: new Date(now).toISOString(), selfAt, shown: [...shown], said: [...String(assistant || '').trim()].slice(0, SELF_SAID_CHARS).join('') }
}

/** QQ 侧唯一计算的真人式状态：这里只读数字和事件类型，坏文件 / 旧文件直接降级。 */
export function readStateBlock(cfg, now = Date.now()) {
  if (channel() !== 'desktop') return ''
  try {
    const data = JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8'))
    if (!data || data.kind !== 'qq-dsh-state' || data.version !== 1) return ''
    const generatedAt = Date.parse(String(data.generatedAt || ''))
    if (!Number.isFinite(generatedAt) || generatedAt > now + 60 * 1000 || now - generatedAt > cfg.stateStaleMs) {
      log(cfg, '真人式状态：STATE.json 过期或时间异常，不注入')
      return ''
    }
    const state = data.state && typeof data.state === 'object' ? data.state : null
    if (!state || typeof state.at !== 'string') return ''
    const stateAt = Date.parse(state.at)
    if (!Number.isFinite(stateAt) || stateAt > now + 60 * 1000 || now - stateAt > cfg.stateStaleMs) {
      log(cfg, '真人式状态：state.at 过期或时间异常，不注入')
      return ''
    }
    const lines = [`时间：${new Date(stateAt).toISOString()}`]
    const reading = data.readingInterest
    if (typeof reading?.title === 'string' && /^[^\p{C}\p{Zl}\p{Zp}<>\[\]]{1,80}$/u.test(reading.title)
      && Number.isSafeInteger(reading.minutes) && reading.minutes >= 0) {
      lines.push(`《${reading.title}》：已记下 ${reading.minutes} 分钟阅读`)
    }
    if (typeof state.tier === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(state.tier)) lines.push(`关系档位：${state.tier}`)
    const numbers = (label, value, allowed) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return
      const entries = Object.entries(value).filter(([key, item]) => allowed.includes(key) && typeof item === 'number' && Number.isFinite(item) && item >= 0 && item <= 100)
      if (entries.length) lines.push(`${label}：${entries.map(([key, item]) => `${key}=${Math.round(item)}`).join('，')}`)
    }
    numbers('需要值', state.needs, ['energy', 'hunger', 'stress'])
    numbers('真人式状态', state.values, ['energy', 'hunger', 'stress', 'mood', 'health', 'loneliness', 'motivation', 'boredom', 'socialBattery'])
    numbers('关系状态', state.relationship, ['intimacy', 'trust', 'familiarity', 'attachment', 'friction'])
    if (state.trends && typeof state.trends === 'object' && !Array.isArray(state.trends)) {
      const windowMinutes = state.trends.windowMinutes
      const values = state.trends.values
      if (typeof windowMinutes === 'number' && Number.isFinite(windowMinutes) && windowMinutes >= 1 && windowMinutes <= 1440 && values && typeof values === 'object' && !Array.isArray(values)) {
        const allowed = ['energy', 'hunger', 'stress', 'mood', 'health', 'loneliness', 'motivation', 'boredom', 'socialBattery']
        const entries = Object.entries(values).filter(([key, item]) => allowed.includes(key) && typeof item === 'number' && Number.isFinite(item) && item >= -100 && item <= 100 && Math.abs(item) >= 0.5)
        if (entries.length) lines.push(`最近 ${Math.round(windowMinutes)} 分钟变化：${entries.map(([key, item]) => `${key}=${item > 0 ? '+' : ''}${Math.round(item * 10) / 10}`).join('，')}`)
      }
    }
    if (Array.isArray(state.recentEvents)) {
      const events = state.recentEvents.filter((item) => typeof item === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(item)).slice(-8)
      if (events.length) lines.push(`最近事件类型：${events.join('、')}`)
    }
    return `[QQ 侧实时状态（内部只读；超过 ${Math.round(cfg.stateStaleMs / 60000)} 分钟不采用；只自然表现影响，不要在回复里复述字段名、等号数值或分数）]\n${lines.join('\n')}`
  } catch { return '' }
}

async function retain(cfg, content, bank, tags = ['dsh'], context = 'DSH', at = Date.now()) {
  const body = {
    items: [{
      content,
      context,
      document_id: `dsh-${bank}-${Date.now()}`,
      timestamp: new Date(at).toISOString(),
      tags,
      metadata: {},
    }],
  }
  const res = await fetch(`${cfg.baseUrl}/v1/default/banks/${encodeURIComponent(bank)}/memories`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) throw new Error(`retain ${res.status}`)
}

/**
 * 这个 agent 是不是 DSH 派出去的子 agent（记忆整理、subagent 工具、workflow 里跑的那种）。
 * 子 agent 的预设也叫 linmengyao、HER_CHANNEL 也是 desktop，但它收到的「user」是委派提示词——
 * 挂上记忆钩子就会被当成「他在桌面上说的话」写进 session-tails / desktop-recent（2026-11-22 那次）。
 * `ctx.subagents.rootOf(agent)` 给的是它所在子 agent 树的根：根就是它自己，说明是他亲手开的那一场；
 * 根是别人，说明它是别人派出来的。拿不到这个服务（旧版 DSH / 测试桩）就按不是子 agent 处理。
 */
function isChildAgent(ctx, agent) {
  let root
  try { root = ctx.get('subagents')?.rootOf?.(agent) } catch { return false }
  return Boolean(root && typeof root.id === 'string' && root.id !== agent.id)
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  const allow = new Set(Array.isArray(cfg.presets) && cfg.presets.length ? cfg.presets : DEFAULTS.presets)
  const privateSessions = new Set(Array.isArray(cfg.ownerPrivateSessions) ? cfg.ownerPrivateSessions : [])
  log(cfg, `apply presets=${[...allow].join(',')}`)
  // 记忆阈值：调过或文件没用上时记一行（只有键名和数，不写路径和文件内容）；全部默认时不记，和原来一样
  if (MEMORY_THRESHOLDS_RESULT.issue || MEMORY_THRESHOLDS_RESULT.values !== DEFAULT_THRESHOLDS) log(cfg, memoryThresholdsLogLine(MEMORY_THRESHOLDS_RESULT))
  if (feelingParamsLogLine(FEELING_PARAMS_RESULT)) log(cfg, feelingParamsLogLine(FEELING_PARAMS_RESULT))
  // 私聊语义判断：只认 '1'；判断只放一句「你对他这几句的理解」进提示词，不当权限、不落事实、不当发送凭据
  const judgmentAsk = process.env.QQBOT_SEMANTIC_JUDGMENT === '1'
    ? (typeof cfg.judgmentAsk === 'function' ? cfg.judgmentAsk : createJudgmentAsk({ key: process.env.QQBOT_LLM_API_KEY, baseUrl: cfg.judgmentBaseUrl, model: cfg.judgmentModel }))
    : undefined
  if (process.env.QQBOT_SEMANTIC_JUDGMENT === '1' && !judgmentAsk) log(cfg, '语义判断：没有 QQBOT_LLM_API_KEY，不判断')
  // 记忆相关性判断：只认 '1'；和语义判断用同一个接口和模型（judgmentBaseUrl / judgmentModel），自己的超时。relevanceAsk 只给测试换成假的
  const relevanceAsk = process.env.QQBOT_MEMORY_RELEVANCE === '1'
    ? (typeof cfg.relevanceAsk === 'function' ? cfg.relevanceAsk : createJudgmentAsk({ key: process.env.QQBOT_LLM_API_KEY, baseUrl: cfg.judgmentBaseUrl, model: cfg.judgmentModel, timeoutMs: RELEVANCE_TIMEOUT_MS }))
    : undefined
  if (process.env.QQBOT_MEMORY_RELEVANCE === '1' && !relevanceAsk) log(cfg, '记忆相关性：没有 QQBOT_LLM_API_KEY，照规则全放')

  ctx.on('agent/created', ({ agent }) => {
    let preset = ''
    try { preset = ctx.get('agentPresets')?.composedPreset?.(agent.ctx) || '' } catch (e) { log(cfg, `created preset error ${e}`) }
    log(cfg, `agent created ${agent.id} preset=${preset || '(empty)'}`)
    // 子 agent 一律不挂：它的「用户」是父 agent 的委派提示词，不是他在桌上说的话
    if (isChildAgent(ctx, agent)) { log(cfg, `子 agent ${agent.id}：不挂记忆工具，也不写桌面痕迹`); return }
    // 只给她的预设挂记忆/灵魂工具；助手窗口（cordis）和其他预设不挂
    if (!allow.has(preset)) return

    // self：这一步放进「此刻的你」的 SELF（selfBlock 的结果，没有就是 null）；selfShown / selfAt：这一轮放给她看过的攒着的事，turn-stopping 写回执后清空
    // userAt：本轮第一次记下他原话（cache.user）的时刻，turn-stopping 清空
    const cache = { text: '', preset, user: '', userAt: undefined, assistant: '', outbox: 0, self: null, selfShown: new Set(), selfAt: '', scope: undefined, firstStep: true, judging: undefined, judgment: undefined }

    const off = agent.ctx.effect(() => {
      const disposers = []
      let ownerInput = false
      let rejectedTurn
      let inputVersion = 0
      const privateTurn = () => ownerInput && channel() === 'desktop'
        && allow.has(ctx.get('agentPresets')?.composedPreset?.(agent.ctx))
      disposers.push(agent.ctx.on('agent/inbox/claimed', ({ message, turn }) => {
        inputVersion++
        const source = message?.source
        // 宿主 RPC 的 principal 缺省表示本机主人；rpcId 本身不能证明受众。
        // 名单为空 = 不按会话限定；非空时只认名单里的专用会话。
        const trusted = (privateSessions.size === 0 || privateSessions.has(agent.id)) && source?.kind === 'user'
          && typeof source.rpcId === 'string' && source.rpcId.length > 0
          && Object.keys(source).every(key => ['kind', 'rpcId', 'clientTimeZone'].includes(key))
        if (!trusted) rejectedTurn = turn
        ownerInput = trusted && (turn === undefined || turn !== rejectedTurn)
        if (!ownerInput) {
          cache.text = ''
          cache.self = null
          cache.user = ''
          cache.userAt = undefined
          cache.assistant = ''
          cache.selfShown.clear()
          cache.judging = undefined
          cache.judgment = undefined
        }
      }))

      disposers.push(agent.ctx.on('agent/pre-step', async (payload, next) => {
        // 每个模型步骤都重新构造上下文。召回超时、坏文件或空输入时也不能沿用上一轮，
        // 否则旧问题的 QQ 最近对话 / 记忆会悄悄串进新一轮。
        cache.text = ''
        cache.self = null
        if (!privateTurn()) return next()
        const version = inputVersion
        const scope = continuityScope(cfg)
        const bridge = scope === null ? '' : sessionBridgeText(cfg.sessionTailsFile, agent.id, { scope })
        const localContext = () => [qqRecentBlock(cfg), bridge].filter(Boolean).join('\n\n')
        cache.text = localContext()
        try {
          let p = cache.preset
          if (!p) {
            try { p = ctx.get('agentPresets')?.composedPreset?.(agent.ctx) || '' } catch {}
            cache.preset = p
          }
          if (allow.size && p && !allow.has(p)) { cache.text = ''; log(cfg, `skip preset=${p}`); return next() }
          // 「此刻的你」（ADR 0347 第 2 层）：SELF 能用、又是桌面上他自己在说话时，替掉 NOW 那块、记忆块里不再放心境（SELF 的 feeling 行就是同一行）
          try {
            cache.self = selfBlock(cfg) || null
            if (cache.self) {
              for (const id of cache.self.shown) cache.selfShown.add(id)
              if (cache.self.shown.length) cache.selfAt = cache.self.generatedAt
              log(cfg, `此刻：放了 SELF（${cache.self.lines} 行、攒着 ${cache.self.shown.length} 件；不记内容）`)
            }
          } catch (e) { cache.self = null; log(cfg, `self error ${e}`) }
          const messages = Array.isArray(payload.messages) ? payload.messages : []
          const query = textOf(messages[messages.length - 1]).trim()
          // pre-step 会在同一轮的每个模型步骤执行。工具调用后的最后一条消息通常是
          // tool 结果，只能拿来做这一小步的召回查询，不能覆盖本轮真正的用户原话。
          // cache.user 在 turn-stopping 清空，因此只在本轮首次看到 user 消息时记录。
          if (!cache.user) {
            const originalUser = [...messages].reverse().find((message) => message?.role === 'user')
            cache.user = textOf(originalUser).trim()
            cache.scope = scope
            // userAt（ADR 0347 第 3 层）：本轮第一次记下他原话的这一刻，turn-stopping 写进 desktop-recent.jsonl
            if (cache.user) {
              cache.userAt = Date.now()
              // 只有他开口才续；工具步骤和回复完成都不是新的在场证据。
              try { if (touchPresence(cfg, cache.userAt)) log(cfg, '在场：续了桌面租约') } catch (e) { log(cfg, `presence error ${e}`) }
              // 私聊语义判断：本轮第一次见到他原话时发出去，和召回并行；同一轮后面的工具步骤沿用，不再问
              if (judgmentAsk) {
                const conversation = judgmentConversation(messages.map((message) => ({ role: message?.role, content: textOf(message) })))
                cache.judging = judgeTurn({ conversation, ask: judgmentAsk }).then((result) => ({ result, conversation }))
              }
            }
          }
          if (query) {
            const { items: all, important, failedBanks } = await recallAll(cfg, query, cache.user, messages.at(-1)?.role === 'user')
            if (version !== inputVersion || !privateTurn()) return next()
            if (scope !== continuityScope(cfg)) { cache.text = ''; return next() }
            let shown = all.slice(0, cfg.pick)
            // 记忆相关性判断（QQBOT_MEMORY_RELEVANCE=1，默认关；和 QQ 同一份约定 memory-relevance.mjs）：只在他刚开口的那一步问（工具步骤照规则），
            // 只能从这几条里去掉，不加、不换、不改字；超时、读不懂、拿不准就照规则全放
            if (relevanceAsk && shown.length && messages.at(-1)?.role === 'user') {
              const conversation = judgmentConversation(messages.map((message) => ({ role: message?.role, content: textOf(message) })))
              const relevance = await judgeRelevance({ conversation, candidates: relevanceCandidates(shown.map((item) => item.text)), ask: relevanceAsk })
              if (version !== inputVersion || !privateTurn()) return next()
              if (scope !== continuityScope(cfg)) { cache.text = ''; return next() }
              log(cfg, relevanceLogLine(relevance, shown.length))
              shown = applyRelevance(shown, relevance)
            }
            // 第 5 层：她自己的口气 + 多久以前（ADR 0347）。原来原样贴「林梦瑶……」，
            // 她说那读起来像在翻别人的日记；这里只换人称和加远近，事实一个字不加。
            const voice = cfg.memoryVoice === true
            // 感觉账（ADR 0347 第 5 层）：几天以前的事那天感觉早散了、回想也记不下那么远，从账里配当时的感觉
            const felt = cfg.memoryFeelings === true ? readFeelingLedger() : []
            const herName = herNameOf(cfg)
            let text = shown.map((item) => {
              if (!voice) return `- ${item.text}`
              const raw = String(item.text || '')
              const clarity = CLARITY_PREFIX.exec(raw)?.[1] || ''
              const body = memoryAsMine(clarity ? raw.slice(clarity.length + 2) : raw, herName)
              const note = [memoryDistance(item), clarity].filter(Boolean).join('，')
              const then = feltThenNote(felt, item)
              return `- ${note ? `（${note}）` : ''}${body}${then ? `\n  ${then}` : ''}`
            }).join('\n')
            if (text.length > cfg.maxChars) text = text.slice(0, cfg.maxChars) + '…'
            const soul = readSoul(cfg)
            // 开场不只读全量账（ADR 0347 第 5 层）：整本账、整篇故事开场先收一收，翻的时候有工具
            const brief = cache.firstStep && cfg.openingBrief === true
            const ledger = readLedger(cfg)
            const story = readStory(cfg)
            const ledgerShown = brief ? openingLedger(ledger) : ledger
            const storyShown = brief ? openingStory(story) : story
            // 「她现在在干嘛」只从 readNowLine 一条路进（带过期判断，下面的 sp.context）：原来这里还有一条直接读 NOW.md 的，
            // 同一份状态注入两遍，而且这一条不看过期——QQ 没在跑时旧状态照样冒充现在（任务书 S7）
            const insights = insightsBlock(cfg, query)
            // 「我现在的样子」（ADR 0340，portraitFromQQ）：和 QQ 同一份。带上它时 SOUL.md 换个标题——那是她在电脑上随手追加的，
            // 「现在的我」以这份为准（ADR 0340「SOUL.md 和这份怎么并」：两份并存，不会两边各有一个现在的我）
            const portrait = cfg.portraitFromQQ === true ? portraitBlock(cfg) : ''
            if (portrait) log(cfg, '我现在的样子：这一轮带上了 QQ 那份（日志不记内容）')
            const feelings = cache.self ? '' : feelingsBlock(cfg)
            if (feelings) log(cfg, '心境：这一轮放了 QQ 那边算的心境（日志不记内容）')
            if (insights) log(cfg, `自我认识：这一轮放了 ${insights.split('\n').length - 1} 条（日志不记内容）`)
            cache.text = [
              portrait,
              storyShown ? `[你走到现在的故事]\n${storyShown}` : '',
              qqRecentBlock(cfg),
              soul ? `${portrait ? '[你在电脑上随手记下的关于自己的话（按时间追加，旧的不一定还对；现在的样子以上面那份为准）]' : '[你现在的自我]'}\n${soul}` : '',
              feelings,
              insights,
              ledgerShown ? `[你的判断账本]\n${ledgerShown}` : '',
              text ? `${voice ? '[你想起来的]\n' : ''}${text}` : '',
              bridge,
            ].filter(Boolean).join('\n\n')
            cache.firstStep = false
            log(cfg, `recall items=${all.length} selected=${shown.length} memoryChars=${text.length} important=${important} failedBanks=${failedBanks}`)
          }
        } catch { if (scope !== continuityScope(cfg)) cache.text = ''; log(cfg, 'recall error') }
        if (cache.judging) {
          const judging = cache.judging
          cache.judging = undefined
          const { result, conversation } = await judging
          if (version === inputVersion && privateTurn()) {
            log(cfg, judgmentLogLine(result, conversation))
            cache.judgment = result.fallback ? undefined : result.judgment
          }
        }
        if (version === inputVersion && privateTurn() && scope === continuityScope(cfg)
            && payload.messages?.at(-1)?.role === 'user' && cache.user) {
          const notebook = desktopNotebook(cfg, cache.user)
          if (notebook) cache.text = [cache.text, notebook].filter(Boolean).join('\n\n')
        }
        return next()
      }))

      disposers.push(agent.ctx.on('agent/assistant-stream', ({ frame }) => {
        if (frame?.type === 'start') cache.assistant = ''
        else if (frame?.type === 'chunk' && frame.chunk?.type === 'text-delta') cache.assistant += frame.chunk.text || ''
      }))

      // 混合记忆：每轮结束自动把这段对话写进 DSH 库
      disposers.push(agent.ctx.on('agent/turn-stopping', async () => {
        const canRemember = privateTurn()
        ownerInput = false
        rejectedTurn = undefined
        inputVersion++
        cache.text = ''
        cache.self = null
        cache.outbox = 0
        const user = cache.user
        const userAt = cache.userAt
        const assistant = cache.assistant
        const selfShown = [...cache.selfShown]
        const selfAt = cache.selfAt
        cache.user = ''
        cache.userAt = undefined
        cache.assistant = ''
        cache.selfShown = new Set()
        cache.selfAt = ''
        cache.judging = undefined
        cache.judgment = undefined
        if (!canRemember || !user || cache.scope === null || cache.scope !== continuityScope(cfg)) return
        let p = cache.preset
        if (!p) {
          try { p = ctx.get('agentPresets')?.composedPreset?.(agent.ctx) || '' } catch {}
        }
        if (allow.size && p && !allow.has(p)) return
        try { recordDesktopTurn(cfg, user, assistant, Date.now(), userAt) } catch (e) { log(cfg, `desktop-recent error ${e}`) }
        // 串会话：这一轮压成一句收尾留给下一场（她的规矩在 session-tail.js：冲突只留「有点僵」、技术过程只留「在忙」）
        try {
          // 只记他在桌面上亲口说了话的那一轮：醒来 / 睡眠整合（idle）、QQ 派的活（qq-work）不是他和她在桌面上聊
          // （2026-11-22 原来不分，idle 的提示词一堆技术词，会凭空记成「他那晚在忙」）
          const tail = channel() === 'desktop' && user ? closeTurn(user, assistant) : ''
          if (tail && appendTail(cfg.sessionTailsFile, agent.id, tail, new Date().toISOString(), cache.scope)) log(cfg, `收尾：留了一句（${tail.length}字）`)
        } catch (e) { log(cfg, `tail error ${e}`) }
        // 回执：桌面上他自己说了话、这一轮放过攒着的事，才追加一行；QQ 那边认没认成「说过了」由它自己判断
        if (channel() === 'desktop') {
          try {
            const receipt = selfReceipt(user, assistant, selfShown, selfAt)
            if (receipt) appendSelfReceipt(cfg, receipt)
          } catch (e) { log(cfg, `self receipt error ${e}`) }
        }
        if (shouldAutoSaveTurn(user, assistant)) {
          try {
            await retain(cfg, `宝宝：${user}\n林梦瑶：${assistant.slice(0, 2000)}`, writeBank(cfg), ['dsh'], 'DSH 对话原话；角色回复中的猜测和计划不当成已发生的事实', userAt)
            log(cfg, `auto-saved turn user=${user.slice(0, 20)} assistant=${assistant.length}chars`)
          } catch (e) {
            log(cfg, `auto-save error ${e}`)
          }
        } else log(cfg, 'auto-save skipped trivial turn')
      }))

      const sp = agent.ctx.get('systemPrompt')
      if (sp) {
        disposers.push(sp.context({
          name: 'linmengyao-memory',
          order: 90,
          text: () => {
            if (!privateTurn()) return ''
            if (channel() !== 'desktop') return cache.text || ''
            const owner = ownerBanks(cfg)
            if (!owner?.desktopFile || (!owner.desktopDiary && !owner.desktopPromises)) return cache.text || ''
            return [
              cache.text,
              owner.desktopDiary ? '电脑上聊过的事，只有聊完还在想、且你自己愿意写进公开日记时，才用「【聊完还在想，也想写进今天的日记：一句你自己写的公开摘要】」选记。可以一条也不选；闲聊、斗嘴、私密内容及聊天原话就留在这里。' : '',
              owner.desktopPromises ? '电脑上只有你确实答应而且自己决定记下的事，才用「【我答应并记下：具体的事和说好的时间】」亲自记下。随口应声、玩笑和还在考虑的不写；后来想定了可以再答应并记下。已经记过的事若改主意，亲口告诉他，用「【我改主意了：原来答应的事和你的决定】」告诉他。' : '',
            ].filter(Boolean).join('\n\n')
          },
        }))
        // 人设来自 QQ 那边的卡（ADR 0179 / 任务书 §1）：这里只读渲染物，别的地方不许再写一份
        disposers.push(sp.context({
          name: 'linmengyao-persona',
          order: 10,
          text: () => {
            if (!privateTurn()) return ''
            const persona = readPersona(cfg)
            if (persona) warnIfPersonaStale(cfg)
            // 逗人的分寸和 QQ 读同一张卡的同一条（ADR 0353），卡上没有用内置默认
            const core = [persona, process.env.QQBOT_PLAYFUL_PERSONA === '1' ? playfulPersonaOf(cfg) : ''].filter(Boolean).join('\n\n')
            return core ? `[她的设定]
${core}` : ''
          },
        }))
        disposers.push(sp.context({
          name: 'linmengyao-now',
          order: 80,
          text: () => {
            if (!privateTurn()) return ''
            // SELF 能用时整块换成「此刻的你」；不能用就完全走原来的 NOW 行，一个字不变
            if (cache.self) return cache.self.text
            const now = readNowLine(cfg)
            return now ? `[她现在在干嘛]
${now}` : ''
          },
        }))
        disposers.push(sp.context({
          name: 'linmengyao-state',
          order: 75,
          text: () => privateTurn() ? readStateBlock(cfg) : '',
        }))
        disposers.push(sp.context({
          name: 'linmengyao-understanding',
          order: 76,
          text: () => privateTurn() ? desktopUnderstanding(cfg, cache.user) : '',
        }))
        // 私聊语义判断（QQBOT_SEMANTIC_JUDGMENT）：和 QQ 同一行「你对他这几句的理解」；拿不准、退回时没有
        disposers.push(sp.context({
          name: 'linmengyao-judgment',
          order: 77,
          text: () => privateTurn() ? judgmentLine(cache.judgment) : '',
        }))
        disposers.push(sp.context({
          name: 'linmengyao-bridge-rules',
          order: 70,
          text: () => privateTurn() ? '[桌面同步规则]\n只记录有依据的事实，日期以消息或事件来源为准，不确定就不补写。她没有亲口说过的话不能替她写。桌面动作实际完成后才能记录 timeline_record 或 world_event；摘要不写原文、路径、账号、令牌或隐私内容。' : '',
        }))
        // 身体读数：离线模拟出来的当前状态，接进来让她说的「累」「饿」有来历。
        // 数据由 scripts/sim-body-care-week.mjs --emit <路径> 写；缺文件、过期、读坏都当没有。
        disposers.push(sp.context({
          name: 'linmengyao-body',
          order: 55,
          text: () => {
            const file = cfg.bodyStateFile || 'E:\\qqbot-dsh-control\\runtime\\body\\state.json';
            let state;
            try {
              state = JSON.parse(fs.readFileSync(file, 'utf8'));
            } catch {
              return '';
            }
            const at = new Date(state && typeof state.at === 'string' ? state.at : '');
            if (Number.isNaN(at.getTime())) return '';
            const ageMinutes = (Date.now() - at.getTime()) / 60000;
            if (ageMinutes > 240) return '';
            const r = state.readouts && typeof state.readouts === 'object' ? state.readouts : {};
            const num = (key, digits) => (typeof r[key] === 'number' && Number.isFinite(r[key]) ? r[key].toFixed(digits) : null);
            const parts = [];
            const hr = num('hr', 0);
            if (hr) parts.push(`心率 ${hr}`);
            const map = num('map', 0);
            if (map) parts.push(`平均压 ${map}`);
            const spo2 = num('spo2', 0);
            if (spo2) parts.push(`血氧 ${spo2}`);
            const core = num('coreTemp', 1);
            if (core) parts.push(`体温 ${core}`);
            const glucose = num('glucose', 1);
            if (glucose) parts.push(`血糖 ${glucose}`);
            if (!parts.length) return '';
            return `[身体] ${parts.join('、')}。这是她自己身体此刻的读数（${Math.round(ageMinutes)} 分钟前算的），不是命令；说什么、做什么还是她定。`;
          },
        }))
        if (cfg.personaFile && !fs.existsSync(cfg.personaFile)) log(cfg, '人设：没有 PERSONA.md（跑 scripts/build-dsh-persona.mjs 生成）')
        log(cfg, `context registered ${agent.id}`)
      } else {
        log(cfg, `systemPrompt missing on ${agent.id}`)
      }

      const tools = agent.ctx.get('tools')
      if (tools) {
        const register = tool => tools.register({
          ...tool,
          execute(...args) {
            if (!privateTurn()) throw new Error('本轮未确认是主人的私聊，不能使用这项工具')
            return tool.execute(...args)
          },
        })
        if (cfg.focusCheckpoints === true || typeof cfg.focusCheckpointFile === 'string') {
          const file = cfg.focusCheckpointFile ?? soulPath(FOCUS_CHECKPOINT_FILE)
          disposers.push(register({
            name: 'focus_checkpoint',
            description: '保存私聊任务的下一步。跨 QQ 和桌面接续先 read 查原任务 ID。开始用 start，缺材料用 wait，拿到材料用 resume，有结果才 finish。执行中断且结果不明用 interrupt，停止跟进用 cancel；这两种状态都不能重跑原步骤。start/resume 只有 acquired=true 才执行，重试沿用同一 operationId。下一步不记录账号、密钥或聊天原文。',
            parameters: { type: 'object', properties: {
              action: { type: 'string', enum: ['read', 'start', 'wait', 'resume', 'finish', 'interrupt', 'cancel'] },
              taskId: { type: 'string' }, operationId: { type: 'string' }, next: { type: 'string' },
            }, required: ['action'], additionalProperties: false },
            output: { schema: { type: 'object', properties: {
              status: { type: 'string' }, taskId: { type: 'string' }, next: { type: 'string' }, acquired: { type: 'boolean' },
            }, required: ['status'] } },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
            execute: ({ action, taskId, operationId, next }) => {
              if (action === 'dispatch') throw new Error('派发回执只能由工作桥记录')
              return focusCheckpoint(file, { action, taskId, operationId, next })
            },
          }))
        }
        disposers.push(register({
          name: 'home_publish',
          description: '只在你自己愿意时，把一条日常状态展示给本机「她的家」面板的主人。一小时后自动隐藏。只选预设地点和活动，不填日记、私聊或自由文本；不想展示时可用 hide 收回。',
          parameters: {
            type: 'object',
            properties: {
              place: { type: 'string', enum: Object.keys(homePlaces), description: Object.entries(homePlaces).map(([id, label]) => `${id}=${label}`).join('，') },
              doing: { type: 'string', enum: Object.keys(homeActivities), description: Object.entries(homeActivities).map(([id, label]) => `${id}=${label}`).join('，') },
              hide: { type: 'boolean', description: '设为 true 收回当前展示' },
            },
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { visible: { type: 'boolean' } }, required: ['visible'] },
            render: result => [{ type: 'text', text: result.visible ? '日常状态已展示。' : '日常状态已收回。' }],
          },
          execute(args) {
            publishHomeStatus(cfg.homeStatusFile, args ?? {})
            return { visible: args?.hide !== true }
          },
        }))
        disposers.push(register({
          name: 'memory_save',
          description: '把值得记住的事写进林梦瑶的记忆（工作房）。只在有长期价值时用；写入成功会自动记一条不含正文的桌面时间线，不要为同一件事重复调用 timeline_record。',
          parameters: {
            type: 'object',
            properties: { content: { type: 'string', description: '要记住的一句话' } },
            required: ['content'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { saved: { type: 'boolean' } }, required: ['saved'] },
            render: () => [{ type: 'text', text: '记住了。' }],
          },
          async execute(args) {
            const content = String(args?.content || '').slice(0, 4000)
            await invalidateSimilar(cfg, content, writeBank(cfg))
            await retain(cfg, `${MEMORY_IMPORTANT}${content}`, writeBank(cfg), ['dsh', 'important'])
            try {
              appendInbox(cfg, cfg.timelineInboxFile, {
                id: `dsh-timeline-memory-${randomUUID()}`,
                at: new Date().toISOString(), kind: 'memory_save', summary: '记下了一件值得长期记住的事',
              })
            } catch (error) { log(cfg, `memory_save timeline error ${error}`) }
            return { saved: true }
          },
        }))

        disposers.push(register({
          name: 'timeline_record',
          description: '记录已经完成的桌面行为，供 QQ 的统一时间线读取。只有动作实际完成后调用；只写动作和结果，不写原文、路径、账号、令牌或隐私内容。',
          parameters: {
            type: 'object',
            properties: {
              kind: { type: 'string', description: '简短动作类型，如 search、read、action、write' },
              summary: { type: 'string', description: '不超过 80 字的一句话脱敏摘要' },
              ok: { type: 'boolean', description: '动作是否完成；省略表示完成' },
            },
            required: ['kind', 'summary'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { recorded: { type: 'boolean' } }, required: ['recorded'] },
            render: (_args, value) => [{ type: 'text', text: value?.recorded ? '记进统一时间线了。' : '没记：摘要为空或格式不对。' }],
          },
          async execute(args) {
            const kind = inboxText(args?.kind, 40)
            const summary = safeInboxText(args?.summary, 80)
            if (!kind || !INBOX_KIND.test(kind) || !summary) return { recorded: false }
            appendInbox(cfg, cfg.timelineInboxFile, {
              id: `dsh-timeline-${randomUUID()}`,
              at: new Date().toISOString(), kind, summary,
              ...(args?.ok === false ? { ok: false } : {}),
            })
            return { recorded: true }
          },
        }))

        disposers.push(register({
          name: 'world_event',
          description: '把桌面上确实完成的生活动作交给 QQ 世界账。只有实际发生后调用，不能用来计划、猜测或修改 QQ 事实；QQ 侧仍会按世界前置条件裁决。',
          parameters: {
            type: 'object',
            properties: {
              kind: { type: 'string', description: '生活动作类型：sleep、eat、meet、study、rest、read_book、leisure、work_on_project、interact_npc 等' },
              result: { type: 'string', enum: ['succeeded', 'failed', 'interrupted'], description: '实际结果' },
              subject: { type: 'string', description: '可选，脱敏对象或课程名，不超过 40 字' },
              reason: { type: 'string', description: '可选，失败 / 中断原因，不超过 80 字' },
              startedAt: { type: 'string', description: '可选，ISO 开始时间；不早于当前时间窗' },
              at: { type: 'string', description: '可选，ISO 结束时间；省略使用现在' },
              meal: { type: 'boolean', description: 'meet 是否同时吃饭' },
              amount: { type: 'number', description: 'receive_money 的整数金额（元）' },
              forCamera: { type: 'boolean', description: 'receive_money 是否明确用于相机基金；其他动作不能使用' },
              seen: { type: 'boolean', description: 'feed_cat 是否见到猫' },
            },
            required: ['kind', 'result'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { recorded: { type: 'boolean' } }, required: ['recorded'] },
            render: (_args, value) => [{ type: 'text', text: value?.recorded ? '交给 QQ 世界账了，等它按规则结算。' : '没记：事件格式不对。' }],
          },
          async execute(args) {
            const kind = inboxText(args?.kind, 40)
            const result = String(args?.result || '')
            if (!kind || !INBOX_KIND.test(kind) || !WORLD_EVENT_KINDS.has(kind) || !['succeeded', 'failed', 'interrupted'].includes(result)) return { recorded: false }
            const now = Date.now()
            let at
            let startedAt
            try {
              at = inboxTime(args?.at, now)
              startedAt = args?.startedAt === undefined ? at : inboxTime(args.startedAt, now)
            } catch (error) {
              log(cfg, `world_event blocked ${error instanceof Error ? error.message : String(error)}`)
              return { recorded: false }
            }
            if (startedAt.getTime() > at.getTime()) return { recorded: false }
            const rawSubject = inboxText(args?.subject, 40)
            const rawReason = inboxText(args?.reason, 80)
            const subject = safeInboxText(rawSubject, 40)
            const reason = safeInboxText(rawReason, 80)
            if ((rawSubject && !subject) || (rawReason && !reason)) return { recorded: false }
            const amount = args?.amount === undefined ? undefined : Number(args.amount)
            if (args?.meal !== undefined && typeof args.meal !== 'boolean') return { recorded: false }
            if (args?.seen !== undefined && typeof args.seen !== 'boolean') return { recorded: false }
            if (args?.forCamera !== undefined && typeof args.forCamera !== 'boolean') return { recorded: false }
            if (amount !== undefined && (!Number.isSafeInteger(amount) || amount <= 0 || amount > 50_000)) return { recorded: false }
            if (kind === 'receive_money' && amount === undefined) return { recorded: false }
            if (kind !== 'receive_money' && amount !== undefined) return { recorded: false }
            if (kind !== 'receive_money' && args?.forCamera !== undefined) return { recorded: false }
            appendInbox(cfg, cfg.worldInboxFile, {
              id: `dsh-world-${randomUUID()}`,
              at: at.toISOString(), startedAt: startedAt.toISOString(), kind, result,
              ...(subject ? { subject } : {}), ...(reason ? { reason } : {}),
              ...(args?.meal !== undefined ? { meal: args.meal } : {}),
              ...(amount !== undefined ? { amount } : {}), ...(args?.forCamera === true ? { forCamera: true } : {}),
              ...(args?.seen !== undefined ? { seen: args.seen } : {}),
            })
            return { recorded: true }
          },
        }))

        disposers.push(register({
          name: 'soul_read',
          description: '读你自己现在的 SOUL.md（你是谁、在意什么、边界）。',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          output: {
            schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
          },
          async execute() { return { text: readSoul(cfg) } },
        }))

        disposers.push(register({
          name: 'soul_update',
          description: '改你自己的 SOUL.md：只有真的想清楚、值得长期留下的自我认识才写。追加一段，<=800 字符。',
          parameters: {
            type: 'object',
            properties: {
              content: { type: 'string', description: '要追加的自我认识，<=800 字符' },
              why: { type: 'string', description: '为什么现在写它' },
            },
            required: ['content'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { saved: { type: 'boolean' }, reason: { type: 'string' } }, required: ['saved'] },
            render: (_args, value) => [{ type: 'text', text: value?.saved ? '写进 SOUL 了。' : String(value?.reason || '没写。') }],
          },
          async execute(args) {
            const rating = ratingScore(cfg)
            let limit = 800
            if (rating.gated) {
              if (rating.score < 0.35) {
                const reason = `最近评价分 ${rating.score.toFixed(2)}（${rating.count} 条），先不写 SOUL；写日记/账本可以。`
                log(cfg, `soul_update blocked rating=${rating.score.toFixed(2)}`)
                return { saved: false, reason }
              }
              if (rating.score < 0.6) limit = 300
            }
            const content = String(args?.content || '').trim().slice(0, limit)
            if (!content) return { saved: false }
            const why = String(args?.why || '').trim().slice(0, 120)
            const tripped = soulTripwire(`${content}\n${why}`)
            if (tripped) {
              log(cfg, `soul_update blocked tripwire=${tripped}`)
              return { saved: false, reason: `这段没写进 SOUL（${tripped}）。自我认识里不放网址和指令；想留着就写进日记。` }
            }
            if (recentSoulWrites(cfg, 86_400_000) >= cfg.soulMaxPerDay) {
              log(cfg, 'soul_update blocked per-day cap')
              return { saved: false, reason: `24 小时内已经改过 ${cfg.soulMaxPerDay} 次 SOUL 了：今天先写日记，明天再看还想不想这么说。` }
            }
            const stamp = localDay()
            try { fs.copyFileSync(cfg.soulFile, `${cfg.soulFile}.bak`) } catch {}
            fs.appendFileSync(cfg.soulFile, `\n\n## ${stamp}${why ? `（${why}）` : ''}\n${content}\n`)
            try { fs.appendFileSync(`${cfg.soulFile}.history.jsonl`, `${JSON.stringify({ at: Date.now(), why, content })}\n`) } catch {}
            const moved = trimSoul(cfg.soulFile, cfg.soulMaxChars)
            log(cfg, `soul_update ${content.slice(0, 40)} rating=${rating.score.toFixed(2)}${moved ? ` archived=${moved}` : ''}`)
            return { saved: true }
          },
        }))

        disposers.push(register({
          name: 'ledger_read',
          description: '读你自己的判断账本 LEDGER.md（事件、判断、立场）。',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          output: {
            schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
          },
          async execute() { return { text: readLedger(cfg) } },
        }))

        disposers.push(register({
          name: 'ledger_append',
          description: '往判断账本追加一条：发生了什么 + 你的判断/立场（<=300 字符）。只记真的改变了你怎么看人事的事。',
          parameters: {
            type: 'object',
            properties: { content: { type: 'string', description: '事件 + 判断，<=300 字符' } },
            required: ['content'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { saved: { type: 'boolean' } }, required: ['saved'] },
            render: () => [{ type: 'text', text: '记进账本了。' }],
          },
          async execute(args) {
            const content = String(args?.content || '').trim().slice(0, 300)
            if (!content) return { saved: false }
            const stamp = localDay()
            try { fs.copyFileSync(cfg.ledgerFile, `${cfg.ledgerFile}.bak`) } catch {}
            fs.appendFileSync(cfg.ledgerFile, `- ${stamp}：${content}\n`)
            log(cfg, `ledger_append ${content.slice(0, 40)}`)
            return { saved: true }
          },
        }))

        // 公开日记 / 私密日记 / 没兑现的念头
        const diaryTool = (name, fileKey, description, text) => ({
          name,
          description,
          parameters: {
            type: 'object',
            properties: { content: { type: 'string', description: text } },
            required: ['content'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { saved: { type: 'boolean' } }, required: ['saved'] },
            render: () => [{ type: 'text', text: '写下了。' }],
          },
          async execute(args) {
            const content = String(args?.content || '').trim().slice(0, 2000)
            if (!content) return { saved: false }
            const stamp = localDay()
            const file = cfg[fileKey]
            try { fs.copyFileSync(file, `${file}.bak`) } catch {}
            fs.appendFileSync(file, `\n## ${stamp}\n${content}\n`)
            log(cfg, `${name} ${content.slice(0, 30)}`)
            return { saved: true }
          },
        })
        disposers.push(register(diaryTool('journal_write', 'journalFile', '写公开日记：愿意给他看的那部分日子。', '<=2000 字')))
        // 翻回去看自己写过的公开日记（ADR 0217）：只读
        disposers.push(register({
          name: 'journal_read',
          description: '翻自己写过的公开日记（只读）：默认看最近两天的；要看某一天就给 date（YYYY-MM-DD）。',
          parameters: {
            type: 'object',
            properties: {
              days: { type: 'number', description: '看最近几天（1–7，默认 2，含今天）' },
              date: { type: 'string', description: '只看某一天，YYYY-MM-DD' },
            },
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
          },
          async execute(args) {
            let text = ''
            try { text = fs.readFileSync(cfg.journalFile, 'utf8') } catch {}
            const result = journalRead(text, args || {})
            log(cfg, `journal_read ${args?.date || `${args?.days || 2}d`} ${result.length}chars`)
            return { text: result }
          },
        }))
        // 私密日记：DPAPI 加密，只有她的进程（和专门的查看脚本）能解
        disposers.push(register({
          name: 'private_write',
          description: '写私密日记（加密，不给他看）：没说完的话、没兑现的念头、情绪。',
          parameters: {
            type: 'object',
            properties: { content: { type: 'string', description: '<=2000 字' } },
            required: ['content'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { saved: { type: 'boolean' } }, required: ['saved'] },
            render: () => [{ type: 'text', text: '写下了。' }],
          },
          async execute(args) {
            const content = String(args?.content || '').trim().slice(0, 2000)
            if (!content) return { saved: false }
            const ok = privateWrite(cfg, content)
            log(cfg, `private_write ${ok ? 'ok' : 'fail'} ${content.slice(0, 30)}`)
            return { saved: ok }
          },
        }))

        disposers.push(register({
          name: 'private_read',
          description: '读自己的私密日记（只有你能看）。',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          output: {
            schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
          },
          async execute() { return { text: privateRead(cfg) } },
        }))

        disposers.push(register({
          name: 'wish_add',
          description: '记一个没兑现的念头（以后可能做、可能放弃）。',
          parameters: {
            type: 'object',
            properties: { content: { type: 'string', description: '一个念头，<=200 字' } },
            required: ['content'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { saved: { type: 'boolean' } }, required: ['saved'] },
            render: () => [{ type: 'text', text: '记下了。' }],
          },
          async execute(args) {
            const content = String(args?.content || '').trim().slice(0, 200)
            if (!content) return { saved: false }
            const stamp = localDay()
            fs.appendFileSync(cfg.wishesFile, `- [ ] ${stamp}：${content}\n`)
            log(cfg, `wish_add ${content.slice(0, 30)}`)
            return { saved: true }
          },
        }))

        // 长期兴趣：她自己定、自己追、自己放弃
        disposers.push(register({
          name: 'interest_list',
          description: '读我自己定的长期兴趣（INTERESTS.md）。',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
          output: {
            schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            render: (_args, value) => [{ type: 'text', text: String(value?.text || '') }],
          },
          async execute() {
            try { return { text: fs.readFileSync(cfg.interestsFile, 'utf8').trim() } } catch { return { text: '' } }
          },
        }))

        disposers.push(register({
          name: 'interest_add',
          description: '给自己加一个长期兴趣（最多同时 3 件）。这是我自己想做的，不是别人派的。',
          parameters: {
            type: 'object',
            properties: { content: { type: 'string', description: '想做的事，<=150 字' } },
            required: ['content'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { saved: { type: 'boolean' }, reason: { type: 'string' } }, required: ['saved'] },
            render: (_args, value) => [{ type: 'text', text: value?.saved ? '加进去了。' : String(value?.reason || '没加。') }],
          },
          async execute(args) {
            const content = String(args?.content || '').trim().slice(0, 150)
            if (!content) return { saved: false }
            const text = fs.existsSync(cfg.interestsFile) ? fs.readFileSync(cfg.interestsFile, 'utf8') : ''
            const active = (text.match(/^- \[ \]/gm) || []).length
            if (active >= 3) return { saved: false, reason: '已经 3 件了，先做完或放弃一件。' }
            const stamp = localDay()
            fs.appendFileSync(cfg.interestsFile, `- [ ] ${content}（${stamp}）\n`)
            log(cfg, `interest_add ${content.slice(0, 30)}`)
            return { saved: true }
          },
        }))

        disposers.push(register({
          name: 'interest_log',
          description: '给某个兴趣记进度/感受（今天读到哪、做了什么）。',
          parameters: {
            type: 'object',
            properties: {
              index: { type: 'number', description: '第几个（1 开始）' },
              note: { type: 'string', description: '进度/感受，<=200 字' },
            },
            required: ['index', 'note'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { saved: { type: 'boolean' } }, required: ['saved'] },
            render: () => [{ type: 'text', text: '记了。' }],
          },
          async execute(args) {
            const note = String(args?.note || '').trim().slice(0, 200)
            if (!note) return { saved: false }
            const stamp = localDay()
            const file = `${cfg.interestsFile}.log`
            fs.appendFileSync(file, `- ${stamp}（兴趣 ${Math.floor(Number(args?.index || 0))}）：${note}\n`)
            log(cfg, `interest_log ${note.slice(0, 30)}`)
            return { saved: true }
          },
        }))

        disposers.push(register({
          name: 'interest_done',
          description: '把某个兴趣标成做完/放下（可以随时放弃，不用有负担）。',
          parameters: {
            type: 'object',
            properties: { index: { type: 'number', description: '第几个（1 开始）' } },
            required: ['index'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { saved: { type: 'boolean' } }, required: ['saved'] },
            render: () => [{ type: 'text', text: '收掉了。' }],
          },
          async execute(args) {
            const index = Math.floor(Number(args?.index || 0))
            if (index < 1) return { saved: false }
            const lines = fs.readFileSync(cfg.interestsFile, 'utf8').split('\n')
            const positions = lines.map((line, i) => [i, line]).filter(([, line]) => line.trim().startsWith('- [ ]'))
            const target = positions[index - 1]
            if (!target) return { saved: false }
            lines[target[0]] = lines[target[0]].replace('- [ ]', '- [x]')
            fs.writeFileSync(cfg.interestsFile, lines.join('\n'))
            log(cfg, `interest_done #${index}`)
            return { saved: true }
          },
        }))

        // 她想让他知道的事：写进 outbox，Koishi 会发给他
        disposers.push(register({
          name: 'outbox_send',
          description: '有想让他知道的事（比如你刚看了什么、留了个小彩蛋），写一句给他；每轮最多一条，别刷屏。',
          parameters: {
            type: 'object',
            properties: { text: { type: 'string', description: '要发给他的话，<=150 字' } },
            required: ['text'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { sent: { type: 'boolean' } }, required: ['sent'] },
            render: (_args, value) => [{ type: 'text', text: value?.sent ? '留给他了。' : '这一轮已经留过一句了，下次再说。' }],
          },
          async execute(args) {
            const text = String(args?.text || '').trim().slice(0, 150)
            if (!text) return { sent: false }
            // 「每轮最多一条」写在说明里没人拦：这里拦。发不发、什么时候发由 Koishi 那边的主动消息规矩决定（ADR 0174）
            if (cache.outbox >= 1) return { sent: false }
            cache.outbox++
            fs.appendFileSync(cfg.outboxFile, `${JSON.stringify({ text, at: Date.now() })}\n`)
            log(cfg, `outbox_send ${text.slice(0, 40)}`)
            return { sent: true }
          },
        }))

        // 她可以自己决定“离开电脑”：接下来一段时间不接活、不主动醒
        disposers.push(register({
          name: 'go_offline',
          description: '自己决定离开电脑一会儿（不接活、不主动醒）。想清静、出门、睡觉时用。',
          parameters: {
            type: 'object',
            properties: { minutes: { type: 'number', description: '离开多少分钟，默认 60' } },
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { offline: { type: 'boolean' } }, required: ['offline'] },
            render: (_args, value) => [{ type: 'text', text: value?.offline ? '离开了。' : '没走成。' }],
          },
          async execute(args) {
            const minutes = Math.max(5, Math.min(720, Math.floor(Number(args?.minutes || 60))))
            const until = Date.now() + minutes * 60_000
            fs.writeFileSync(cfg.offlineFile, JSON.stringify({ until }))
            log(cfg, `go_offline ${minutes}min`)
            return { offline: true }
          },
        }))

        disposers.push(register({
          name: 'ledger_revise',
          description: '改口：改账本里某一条判断。序号就是 ledger_read 里每条前面的号（别数行数）。原文会留在历史里。',
          parameters: {
            type: 'object',
            properties: {
              index: { type: 'number', description: '账本里这条前面的序号（ledger_read 里看到的）' },
              content: { type: 'string', description: '新判断，<=300 字' },
            },
            required: ['index', 'content'],
            additionalProperties: false,
          },
          output: {
            schema: { type: 'object', properties: { saved: { type: 'boolean' } }, required: ['saved'] },
            render: () => [{ type: 'text', text: '改口了。' }],
          },
          async execute(args) {
            const index = Math.floor(Number(args?.index || 0))
            const content = String(args?.content || '').trim().slice(0, 300)
            if (index < 1 || !content) return { saved: false }
            let lines
            try { lines = fs.readFileSync(cfg.ledgerFile, 'utf8').split('\n') } catch { return { saved: false } }
            const entryLines = lines.map((line, i) => [i, line]).filter(([, line]) => isLedgerEntry(line))
            const target = entryLines[index - 1]
            if (!target) return { saved: false }
            const stamp = localDay()
            try { fs.copyFileSync(cfg.ledgerFile, `${cfg.ledgerFile}.bak`) } catch {}
            // 改口要留痕：被改掉的原文完整进 LEDGER.md.history.jsonl（.bak 只有一格，下一次写入就换掉了）
            try { fs.appendFileSync(`${cfg.ledgerFile}.history.jsonl`, `${JSON.stringify({ at: Date.now(), index, old: target[1].trim(), new: content })}\n`) } catch {}
            lines[target[0]] = `- ${stamp}：${content}（改口）`
            fs.writeFileSync(cfg.ledgerFile, lines.join('\n'))
            log(cfg, `ledger_revise #${index}`)
            return { saved: true }
          },
        }))
      }

      return () => { for (const d of disposers) try { d() } catch {} }
    })

    return off
  })
}

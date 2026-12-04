// 补回预算（硬编码改造第八批「DSH 桌面、QQ 桥接与手机」，exchange/handoff/2026-11-28-hardcoded-policy-audit.md）：
// 三端「断开以后把漏掉的拿回来」时一次最多拿多少、翻几页、等多久，放在一张表里。
// 原来散写在三处，各写各的：
// - QQ 这边（packages/bot/src/memory/backfill.ts）：bot 停着或和 NapCat 断开期间的私聊，连上后从 NapCat 一页 20 条、最多翻 8 页、
//   最多花 12 秒往回找到本地最后一条；补回来的最后一条没回的消息在 3 小时以内才接话。
// - DSH 面板（本目录 chat.js）：面板上看 QQ 聊天、带着游标续读时，从 NapCat 一页 60 条、最多翻 8 页往回找游标那一条。
// - 手机桥（packages/chat-bridge/src/app-server.ts）：手机 App 重连 hello 之后，一次最多补发 1000 条（更早的 App 用 /api/history 往前翻）。
// 默认值就是原来写死的数（一个都没改）。三个是不同的进程，各自从同一个环境变量 QQBOT_CATCH_UP_PARAMS 指的文件、走同一个 loadCatchUpParams 读。
//
// 严格：文件读不了、不是一个 JSON 对象、有不认识的键、值不是整数或超出范围，有一样不对就**整个文件不用**，全部退回默认值，
// issue 里写原因（只写键名和原因，不写文件内容）。
//
// 不在这里的（是保护或者共享协议，不是调参）：帧大小、媒体大小、消息字数和段数上限、配对有效期和错几次锁、防重放的 nonce 窗口、
// 连接数上限、手机伴侣协议里的时钟偏差和版本号（packages/mobile-companion/src/protocol.ts；手机 PWA 里抄的那几份有契约测试对着）、
// 面板上一次显示几条的三个档（15 / 30 / 60）、手机聊天 App 自己往前翻一页 50 条（packages/chat-app，是 App 本地的默认）。

import { readFileSync } from 'node:fs'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE

/**
 * 每一项：value 默认值（原来写死的数）；min / max 允许的范围；readers 谁读（qq / desk / app）；where 原来写在哪；note 是什么。
 */
export const CATCH_UP_PARAM_SPECS = Object.freeze({
  qqBackfillPageSize: { value: 20, min: 5, max: 100, readers: ['qq'], where: 'backfill.ts BACKFILL_COUNT', note: 'QQ 重连补回时向 NapCat 一页要几条' },
  qqBackfillPages: { value: 8, min: 1, max: 30, readers: ['qq'], where: 'backfill.ts readReconnectHistory 的 page < 8', note: 'QQ 重连补回最多看几页（含第一页），还没找到本地最后一条就记一行「可能有缺口」' },
  qqBackfillBudgetMs: { value: 12 * SECOND, min: SECOND, max: 2 * MINUTE, readers: ['qq'], where: 'backfill.ts BACKFILL_PAGING_BUDGET_MS', note: 'QQ 重连补回往回翻页最多花多久' },
  qqCatchUpReplyMs: { value: 3 * HOUR, min: 10 * MINUTE, max: 24 * HOUR, readers: ['qq'], where: 'backfill.ts CATCH_UP_WINDOW_MS', note: '补回来的最后一条没回的消息在这么久以内才接话，更早的只补记录、等他下一条时一起回' },
  deskHistoryPageSize: { value: 60, min: 60, max: 200, readers: ['desk'], where: 'chat.js HISTORY_PAGE_SIZE', note: 'DSH 面板看 QQ 聊天时向 NapCat 一页要几条（不能小于面板一次最多显示的 60 条）' },
  deskHistoryPages: { value: 8, min: 1, max: 30, readers: ['desk'], where: 'chat.js HISTORY_PAGE_LIMIT', note: 'DSH 面板带着游标续读时最多看几页（含第一页），还没找到游标就标「不完整」' },
  appReplayMax: { value: 1000, min: 50, max: 10_000, readers: ['app'], where: 'app-server.ts REPLAY_MAX', note: '手机 App 重连后一次最多补发几条（更早的 App 自己用 /api/history 往前翻）' },
})

export const CATCH_UP_PARAM_KEYS = Object.freeze(Object.keys(CATCH_UP_PARAM_SPECS))
/** 默认值（就是原来写死的数） */
export const CATCH_UP_PARAM_DEFAULTS = Object.freeze(Object.fromEntries(CATCH_UP_PARAM_KEYS.map(key => [key, CATCH_UP_PARAM_SPECS[key].value])))

/**
 * 用一份覆盖值（JSON 解析出来的对象）算出整张表：有一样不对就整个不用，返回默认值和原因。
 * 返回 { values, issue? }；values 是冻结的整张表。
 */
export function resolveCatchUpParams(overrides) {
  const fallback = issue => ({ values: CATCH_UP_PARAM_DEFAULTS, issue })
  if (overrides === undefined) return { values: CATCH_UP_PARAM_DEFAULTS }
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return fallback('不是一个 JSON 对象')
  const values = { ...CATCH_UP_PARAM_DEFAULTS }
  for (const [key, value] of Object.entries(overrides)) {
    const spec = Object.hasOwn(CATCH_UP_PARAM_SPECS, key) ? CATCH_UP_PARAM_SPECS[key] : undefined
    if (!spec) return fallback(`不认识的键 ${JSON.stringify(key).slice(0, 60)}`)
    if (!Number.isSafeInteger(value)) return fallback(`${key} 不是整数`)
    if (value < spec.min || value > spec.max) return fallback(`${key} 超出范围 ${spec.min}–${spec.max}`)
    values[key] = value
  }
  return { values: Object.freeze(values) }
}

/**
 * 从 QQBOT_CATCH_UP_PARAMS 指的文件读（file 由调用方从环境变量取，各进程各自 process.env.QQBOT_CATCH_UP_PARAMS）。
 * 没给文件就是默认值；读不了 / 读不懂就默认值加原因。不抛错。read 只给测试换。
 */
export function loadCatchUpParams(file, read = readFileSync) {
  if (file === undefined || file === '') return resolveCatchUpParams(undefined)
  let text
  try { text = String(read(file, 'utf8')) } catch { return { values: CATCH_UP_PARAM_DEFAULTS, issue: '文件读不了' } }
  let value
  try { value = JSON.parse(text) } catch { return { values: CATCH_UP_PARAM_DEFAULTS, issue: '不是合法的 JSON' } }
  return resolveCatchUpParams(value)
}

/** 调过的键（和默认值不一样的） */
export const tunedCatchUpKeys = result => CATCH_UP_PARAM_KEYS.filter(key => result.values[key] !== CATCH_UP_PARAM_DEFAULTS[key])

/** 日志那一行：调过哪几个键、改成多少，文件不对时写原因；不写路径。全部默认时返回 undefined（不记，和原来的日志一样） */
export function catchUpParamsLogLine(result) {
  if (result.issue) return `补回预算：QQBOT_CATCH_UP_PARAMS 的文件没用上（${result.issue}），全部用默认值`
  const changed = tunedCatchUpKeys(result)
  return changed.length ? `补回预算：调过 ${changed.map(key => `${key}=${result.values[key]}`).join('，')}，其余默认` : undefined
}

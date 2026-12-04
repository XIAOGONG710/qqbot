// 面板展示参数（硬编码改造第八批第二步「DSH 桌面、QQ 桥接与手机」：面板展示窗口放配置）。
// 只有 DSH 桌面面板读，是面板本地的默认值，不和 QQ、手机共用（共用的补回预算在 catch-up-params.mjs）。
// 原来写死在 her-state.js（她这几天列几天、一天列几件、每件摘要几个字、几秒内不重算）、logs-view.js（日志一页几条）、
// public-memory.js（公开记忆一页几条、搜过的结果留多久）、project-panels.js（项目指标几分钟内不重算）。
// 默认值就是原来写死的数（一个都没改）。
//
// 要调：环境变量 QQBOT_PANEL_PARAMS 指向一个 JSON 文件，只写要改的键，例如 {"herDaysListed": 30}。面板进程和它起的子进程
// （panel-jobs，环境变量原样带过去）各自启动时读一次，改了要重启 DSH。
// 严格：文件读不了、不是一个 JSON 对象、有不认识的键、值不是整数或超出范围，有一样不对就**整个文件不用**，全部退回默认值，
// issue 里写原因（只写键名和原因，不写文件内容）。
//
// 不在这里的（是保护，不是调参）：每页最多几条和最多翻几页（logs-view / public-memory 的 MAX_LIMIT、MAX_PAGE）、导出最多几条、
// 读文件的字节上限（her-state SMALL / LARGE、logs-view TAIL_BYTES、panel-job-child 的几个 *_MAX）、记忆正文和实体的截断、
// 缓存最多几项、子进程超时和并发、配置备份留几份、她的一天从凌晨 2 点算起（panel-time.js，和 QQ 那边是同一个事实）。

import { readFileSync } from 'node:fs'

const SECOND = 1000
const MINUTE = 60 * SECOND

/**
 * 每一项：value 默认值（原来写死的数）；min / max 允许的范围；where 原来写在哪；note 是什么。
 */
export const PANEL_PARAM_SPECS = Object.freeze({
  herDaysListed: { value: 14, min: 1, max: 90, where: 'her-state.js DAYS_LISTED', note: '「她这几天」的日子列表列最近几天' },
  herDayEvents: { value: 80, min: 10, max: 500, where: 'her-state.js DAY_EVENTS_MAX', note: '某一天最多列几件事' },
  herSummaryChars: { value: 60, min: 20, max: 200, where: 'her-state.js SUMMARY_MAX', note: '每件事的摘要最多几个字' },
  herStateTtlMs: { value: 5 * SECOND, min: SECOND, max: MINUTE, where: 'her-state.js HER_TTL_MS', note: '「她」那几页几秒内不重新起子进程算' },
  logPageSize: { value: 20, min: 1, max: 50, where: 'logs-view.js LOG_LIMIT', note: '日志页默认一页几条（不能超过每页上限 50）' },
  memoryPageSize: { value: 8, min: 1, max: 12, where: 'public-memory.js PAGE_LIMIT', note: '公开记忆默认一页几条（不能超过每页上限 12）' },
  memoryCacheMs: { value: 30 * SECOND, min: SECOND, max: 10 * MINUTE, where: 'public-memory.js CACHE_MS', note: '公开记忆搜过的结果留多久再重新问 Hindsight' },
  metricsTtlMs: { value: 10 * MINUTE, min: MINUTE, max: 60 * MINUTE, where: 'project-panels.js METRICS_TTL_MS', note: '项目指标和清单几分钟内不重新起子进程算' },
})

export const PANEL_PARAM_KEYS = Object.freeze(Object.keys(PANEL_PARAM_SPECS))
/** 默认值（就是原来写死的数） */
export const PANEL_PARAM_DEFAULTS = Object.freeze(Object.fromEntries(PANEL_PARAM_KEYS.map(key => [key, PANEL_PARAM_SPECS[key].value])))

/**
 * 用一份覆盖值（JSON 解析出来的对象）算出整张表：有一样不对就整个不用，返回默认值和原因。
 * 返回 { values, issue? }；values 是冻结的整张表。
 */
export function resolvePanelParams(overrides) {
  const fallback = issue => ({ values: PANEL_PARAM_DEFAULTS, issue })
  if (overrides === undefined) return { values: PANEL_PARAM_DEFAULTS }
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return fallback('不是一个 JSON 对象')
  const values = { ...PANEL_PARAM_DEFAULTS }
  for (const [key, value] of Object.entries(overrides)) {
    const spec = Object.hasOwn(PANEL_PARAM_SPECS, key) ? PANEL_PARAM_SPECS[key] : undefined
    if (!spec) return fallback(`不认识的键 ${JSON.stringify(key).slice(0, 60)}`)
    if (!Number.isSafeInteger(value)) return fallback(`${key} 不是整数`)
    if (value < spec.min || value > spec.max) return fallback(`${key} 超出范围 ${spec.min}–${spec.max}`)
    values[key] = value
  }
  return { values: Object.freeze(values) }
}

/** 从 QQBOT_PANEL_PARAMS 指的文件读。没给文件就是默认值；读不了 / 读不懂就默认值加原因。不抛错。read 只给测试换。 */
export function loadPanelParams(file, read = readFileSync) {
  if (file === undefined || file === '') return resolvePanelParams(undefined)
  let text
  try { text = String(read(file, 'utf8')) } catch { return { values: PANEL_PARAM_DEFAULTS, issue: '文件读不了' } }
  let value
  try { value = JSON.parse(text) } catch { return { values: PANEL_PARAM_DEFAULTS, issue: '不是合法的 JSON' } }
  return resolvePanelParams(value)
}

/** 日志那一行：调过哪几个键、改成多少，文件不对时写原因；不写路径。全部默认时返回 undefined（不记） */
export function panelParamsLogLine(result) {
  if (result.issue) return `面板展示参数：QQBOT_PANEL_PARAMS 的文件没用上（${result.issue}），全部用默认值`
  const changed = PANEL_PARAM_KEYS.filter(key => result.values[key] !== PANEL_PARAM_DEFAULTS[key])
  return changed.length ? `面板展示参数：调过 ${changed.map(key => `${key}=${result.values[key]}`).join('，')}，其余默认` : undefined
}

/** 这个进程启动时读一次的结果 */
export const PANEL_PARAMS_RESULT = loadPanelParams(process.env.QQBOT_PANEL_PARAMS)
export const PANEL_PARAMS = PANEL_PARAMS_RESULT.values

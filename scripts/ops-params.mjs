// 运维参数（硬编码改造第七批「运维、备份与恢复」，exchange/handoff/2026-11-28-hardcoded-policy-audit.md）：服务守护、每日备份、
// DSH 面板的状态探测共用的一张表。
// 原来本机服务的端口、外网探测的域名、几点做备份、备份留几天、多久算备份过期、告警前等多久、重启预算，散写在
// scripts/services-watchdog.mjs、scripts/backup.mjs、scripts/backup-state.mjs、scripts/net-watch.mjs 和
// dsh-plugins/dsh-qqbot-services 的 local-status.js / status-fallback.js / chat.js 里，同一个端口写了好几遍。
// 现在都在这里：默认值就是原来写死的数（一个都没改）。
//
// 要调：环境变量 QQBOT_OPS_PARAMS 指向一个 JSON 文件，只写要改的键，例如 {"backupHour": 4}。守护、备份脚本和 DSH 面板
// 各自是独立进程，都从同一个环境变量、同一个文件、同一个 loadOpsParams 读，所以读到的数一样（用户环境变量设一次，新开的进程都看得到）。
// 严格：文件读不了、不是一个 JSON 对象、有不认识的键、值的类型不对或超出范围、几个端口撞了、几个数之间对不上，
// 有一样不对就**整个文件不用**，全部退回默认值，issue 里写原因（只写键名和原因，不写文件内容）。宁可不调，也不让守护拿一半新一半旧的数。
//
// 不在这里的（是保护，不是调参）：恢复时禁止覆写的顶层目录、符号链接和路径边界、哈希校验、AI 视觉参考文件 5 MB 上限、
// 状态包小于多少字节算没备上、pg_dump / psql 的超时、守护心跳多久算停（watchdog-heartbeat.mjs）、维护目录。
// Hindsight 的 HTTP 地址本来就走 QQBOT_HINDSIGHT_URL（守护）和 Koishi 配置的 hindsightUrl（面板），这里不重复。

import { readFileSync } from 'node:fs'

const SECOND = 1000
const MINUTE = 60 * SECOND

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i

/**
 * 每一项：value 默认值（原来写死的数）；min / max 允许的范围（整数项）；type 'host' 的是域名；readers 谁读；where 原来写在哪；note 是什么。
 */
export const OPS_PARAM_SPECS = Object.freeze({
  // ── 服务地址 ──
  napcatPort: { value: 3001, min: 1024, max: 65535, readers: ['watchdog', 'panel'], where: 'services-watchdog.mjs portOpen(3001) 和告警的 ws://127.0.0.1:3001/；local-status.js LOCAL_PORTS；status-fallback.js PROBE_PORTS；chat.js exchange', note: 'NapCat 的 OneBot WebSocket 端口（本机）。改了 NapCat 那边也要一起改' },
  koishiPort: { value: 5140, min: 1024, max: 65535, readers: ['watchdog', 'panel'], where: 'services-watchdog.mjs portOpen(5140)；local-status.js / status-fallback.js', note: 'Koishi 控制台端口（本机）。改了 Koishi 配置也要一起改' },
  controlPlanePort: { value: 9999, min: 1024, max: 65535, readers: ['watchdog'], where: 'services-watchdog.mjs CONTROL_PLANE_PORT', note: '记忆控制台（Hindsight Control Plane）的端口' },
  hindsightDbPort: { value: 5433, min: 1024, max: 65535, readers: ['backup'], where: 'backup.mjs pg_dump 的 -p 5433', note: '每日备份 pg_dump 连的 Hindsight Postgres 端口。注意：hindsight-watchdog.mjs、memory-date-audit.mjs 读的是环境变量 QQBOT_HINDSIGHT_DB_PORT（默认也是 5433），备份原来就不读它；两处统一会改变线上设了那个环境变量时的行为，这一批没动' },
  netHost: { value: 'api.deepseek.com', type: 'host', readers: ['watchdog'], where: 'services-watchdog.mjs NET_HOST', note: '外网探测解析和连 443 的域名（模型接口的域名）' },
  // ── 备份 ──
  backupHour: { value: 3, min: 0, max: 23, readers: ['watchdog'], where: 'services-watchdog.mjs BACKUP_HOUR', note: '几点以后做当天的备份' },
  backupKeepDays: { value: 7, min: 1, max: 90, readers: ['backup'], where: 'backup.mjs keepDays', note: '备份留几天（最后一份完整的不删）' },
  backupRetryMinutes: { value: 30, min: 5, max: 720, readers: ['backup'], where: 'backup-state.mjs RETRY_DELAY_MS', note: '上次备份不完整，隔多久再试' },
  backupStaleDays: { value: 2, min: 1, max: 30, readers: ['watchdog'], where: 'backup-state.mjs backupHealth 的 maxAgeDays', note: '最近一份完整备份隔了几天就算不健康、告诉用户' },
  // ── 告警 ──
  memoryAlertMinutes: { value: 10, min: 1, max: 240, readers: ['watchdog'], where: 'services-watchdog.mjs MEMORY_ALERT_MINUTES', note: '记忆服务连续不通多久才打扰用户（短暂重启不吭声）' },
  netWindow: { value: 10, min: 3, max: 60, readers: ['watchdog'], where: 'services-watchdog.mjs NET_WINDOW；net-watch.mjs window', note: '外网看最近几次检查' },
  netBadMin: { value: 7, min: 1, max: 60, readers: ['watchdog'], where: 'services-watchdog.mjs createNetWatch 的 badMin', note: '最近几次里不通的有这么多次算断（不能大于 netWindow）' },
  netGoodRun: { value: 5, min: 1, max: 60, readers: ['watchdog'], where: 'services-watchdog.mjs createNetWatch 的 goodRun', note: '断了以后连着这么多次都通算恢复（不能大于 netWindow）' },
  // ── 重启预算 ──
  checkEveryMs: { value: MINUTE, min: 10 * SECOND, max: 5 * MINUTE, readers: ['watchdog'], where: 'services-watchdog.mjs EVERY_MS', note: '守护多久查一次（上限 5 分钟：面板 20 分钟没心跳就当守护停了）' },
  restartAfterChecks: { value: 2, min: 1, max: 30, readers: ['watchdog'], where: 'services-watchdog.mjs 的 bad.* >= 2', note: '连着几次检查都不正常才拉起（NapCat、Hindsight 没进程、Koishi）' },
  hindsightStuckChecks: { value: 6, min: 2, max: 60, readers: ['watchdog'], where: 'services-watchdog.mjs 的 bad.hindsight >= 6', note: 'Hindsight 进程在、端口连着几次不通就当它卡死、掐掉重拉（要大于 restartAfterChecks）' },
  maxRestarts: { value: 3, min: 1, max: 20, readers: ['watchdog'], where: 'services-watchdog.mjs MAX_RESTARTS', note: '同一个服务在 restartWindowMinutes 里最多拉几次，超过就停手等人' },
  restartWindowMinutes: { value: 10, min: 1, max: 240, readers: ['watchdog'], where: 'services-watchdog.mjs RESTART_WINDOW_MS', note: '重启预算按多长的窗口算' },
  koishiStaleMinutes: { value: 3, min: 1, max: 60, readers: ['watchdog'], where: 'services-watchdog.mjs KOISHI_STALE_MS', note: 'NapCat 好了这么久、Koishi 最后一次连接还是断开，就重启 Koishi' },
  controlPlaneRetryMinutes: { value: 5, min: 1, max: 120, readers: ['watchdog'], where: 'services-watchdog.mjs 的 5 * 60_000', note: '记忆控制台没开时隔多久再拉一次（不占重启预算）' },
})

export const OPS_PARAM_KEYS = Object.freeze(Object.keys(OPS_PARAM_SPECS))
/** 默认值（就是原来写死的数） */
export const OPS_PARAM_DEFAULTS = Object.freeze(Object.fromEntries(OPS_PARAM_KEYS.map(key => [key, OPS_PARAM_SPECS[key].value])))

const PORT_KEYS = ['napcatPort', 'koishiPort', 'controlPlanePort', 'hindsightDbPort']

/**
 * 用一份覆盖值（JSON 解析出来的对象）算出整张表：有一样不对就整个不用，返回默认值和原因。
 * 返回 { values, issue? }；values 是冻结的整张表。
 */
export function resolveOpsParams(overrides) {
  const fallback = issue => ({ values: OPS_PARAM_DEFAULTS, issue })
  if (overrides === undefined) return { values: OPS_PARAM_DEFAULTS }
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return fallback('不是一个 JSON 对象')
  const values = { ...OPS_PARAM_DEFAULTS }
  for (const [key, value] of Object.entries(overrides)) {
    const spec = Object.hasOwn(OPS_PARAM_SPECS, key) ? OPS_PARAM_SPECS[key] : undefined
    if (!spec) return fallback(`不认识的键 ${JSON.stringify(key).slice(0, 60)}`)
    if (spec.type === 'host') {
      if (typeof value !== 'string' || !HOSTNAME.test(value)) return fallback(`${key} 不是域名`)
    } else {
      if (!Number.isSafeInteger(value)) return fallback(`${key} 不是整数`)
      if (value < spec.min || value > spec.max) return fallback(`${key} 超出范围 ${spec.min}–${spec.max}`)
    }
    values[key] = value
  }
  if (new Set(PORT_KEYS.map(key => values[key])).size !== PORT_KEYS.length) return fallback('端口有重复')
  if (values.netBadMin > values.netWindow) return fallback('netBadMin 大于 netWindow')
  if (values.netGoodRun > values.netWindow) return fallback('netGoodRun 大于 netWindow')
  if (values.hindsightStuckChecks <= values.restartAfterChecks) return fallback('hindsightStuckChecks 不大于 restartAfterChecks')
  return { values: Object.freeze(values) }
}

/**
 * 从 QQBOT_OPS_PARAMS 指的文件读（file 由调用方从环境变量取）。没给文件就是默认值；读不了 / 读不懂就默认值加原因。不抛错。
 * read 只给测试换。
 */
export function loadOpsParams(file, read = readFileSync) {
  if (file === undefined || file === '') return resolveOpsParams(undefined)
  let text
  try { text = String(read(file, 'utf8')) } catch { return { values: OPS_PARAM_DEFAULTS, issue: '文件读不了' } }
  let value
  try { value = JSON.parse(text) } catch { return { values: OPS_PARAM_DEFAULTS, issue: '不是合法的 JSON' } }
  return resolveOpsParams(value)
}

/** 日志那一行：用了默认值还是调过的（调了哪几个键、改成多少），文件不对时写原因；不写路径 */
export function opsParamsLogLine(result) {
  if (result.issue) return `运维参数：QQBOT_OPS_PARAMS 的文件没用上（${result.issue}），全部用默认值`
  const changed = OPS_PARAM_KEYS.filter(key => result.values[key] !== OPS_PARAM_DEFAULTS[key])
  return changed.length ? `运维参数：调过 ${changed.map(key => `${key}=${result.values[key]}`).join('，')}，其余默认` : '运维参数：全部默认'
}

/** 进程启动时读一次的结果（各进程自己的 process.env.QQBOT_OPS_PARAMS） */
export const OPS_PARAMS_RESULT = loadOpsParams(process.env.QQBOT_OPS_PARAMS)
export const OPS_PARAMS = OPS_PARAMS_RESULT.values

/** 本机 NapCat 的 OneBot 地址（告警、面板发消息都走它） */
export const napcatUrl = (params = OPS_PARAMS) => `ws://127.0.0.1:${params.napcatPort}/`

const SPOKEN = ['零', '一', '两', '三', '四', '五', '六', '七', '八', '九', '十']
/** 日志里说一段时长：整分钟十以内用汉字（「两分钟」「六分钟」，和原来的日志一字不差），别的写数字 */
export function spokenDuration(ms) {
  if (ms % MINUTE === 0) {
    const minutes = ms / MINUTE
    return minutes >= 1 && minutes <= 10 ? `${SPOKEN[minutes]}分钟` : `${minutes} 分钟`
  }
  return `${Math.round(ms / SECOND)} 秒`
}

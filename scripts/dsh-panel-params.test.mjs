// 面板展示参数（硬编码改造第八批第二步）：面板本地的默认值，只有 DSH 面板读。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  PANEL_PARAMS, PANEL_PARAMS_RESULT, PANEL_PARAM_DEFAULTS, PANEL_PARAM_KEYS, PANEL_PARAM_SPECS, loadPanelParams, panelParamsLogLine, resolvePanelParams,
} from '../dsh-plugins/dsh-qqbot-services/panel-params.mjs'
import { LOG_LIMIT, createLogsView } from '../dsh-plugins/dsh-qqbot-services/logs-view.js'
import { PAGE_LIMIT } from '../dsh-plugins/dsh-qqbot-services/public-memory.js'

const plugin = join(import.meta.dirname, '..', 'dsh-plugins', 'dsh-qqbot-services')
const source = name => readFileSync(join(plugin, name), 'utf8')
const dir = mkdtempSync(join(tmpdir(), 'dsh-panel-params-'))
after(() => rmSync(dir, { recursive: true, force: true }))

describe('默认值就是原来写死的数', () => {
  test('逐项对照', () => {
    assert.deepEqual({ ...PANEL_PARAM_DEFAULTS }, {
      herDaysListed: 14, herDayEvents: 80, herSummaryChars: 60, herStateTtlMs: 5000,
      logPageSize: 20, memoryPageSize: 8, memoryCacheMs: 30_000, metricsTtlMs: 600_000,
    })
  })
  test('没设环境变量：面板用默认值，不记日志', () => {
    assert.deepEqual({ ...PANEL_PARAMS }, { ...PANEL_PARAM_DEFAULTS })
    assert.equal(PANEL_PARAMS_RESULT.issue, undefined)
    assert.equal(panelParamsLogLine(PANEL_PARAMS_RESULT), undefined)
    assert.equal(LOG_LIMIT, 20)
    assert.equal(PAGE_LIMIT, 8)
  })
  test('每一项都写了原来在哪、是什么；默认值在范围里', () => {
    for (const key of PANEL_PARAM_KEYS) {
      const spec = PANEL_PARAM_SPECS[key]
      assert.ok(spec.where && spec.note, key)
      assert.ok(spec.value >= spec.min && spec.value <= spec.max, key)
    }
  })
  test('原处不再留写死的数；页面不再另写一页几条（由服务端按表给）；面板启动时调过才记一行', () => {
    assert.doesNotMatch(source('her-state.js'), /DAY_EVENTS_MAX = 80|DAYS_LISTED = 14|SUMMARY_MAX = 60|HER_TTL_MS = 5_000/)
    assert.doesNotMatch(source('logs-view.js'), /LOG_LIMIT = 20/)
    assert.doesNotMatch(source('public-memory.js'), /PAGE_LIMIT = 8|CACHE_MS = 30_000/)
    assert.doesNotMatch(source('project-panels.js'), /METRICS_TTL_MS = 10 \* 60_000/)
    assert.doesNotMatch(source('client.js'), /limit=8|limit: '20'/)
    assert.match(source('index.js'), /const panelParams = panelParamsLogLine\(PANEL_PARAMS_RESULT\)\s*if \(panelParams\) noteProbe\(panelParams\)/)
  })
  test('每页上限还是保护：表里的默认页大小不能超过它', () => {
    assert.equal(PANEL_PARAM_SPECS.logPageSize.max, 50)
    assert.match(source('logs-view.js'), /const MAX_LIMIT = 50/)
    assert.equal(PANEL_PARAM_SPECS.memoryPageSize.max, 12)
    assert.match(source('public-memory.js'), /const MAX_LIMIT = 12/)
  })
})

describe('严格：有一样不对就整个文件不用', () => {
  test('合法的覆盖只改写了的键', () => {
    const { values, issue } = resolvePanelParams({ herDaysListed: 30, logPageSize: 10 })
    assert.equal(issue, undefined)
    assert.equal(values.herDaysListed, 30)
    assert.equal(values.logPageSize, 10)
    assert.equal(values.memoryPageSize, 8)
    assert.ok(Object.isFrozen(values))
  })
  for (const [name, overrides, reason] of [
    ['不是对象', 'x', '不是一个 JSON 对象'],
    ['数组', [], '不是一个 JSON 对象'],
    ['不认识的键', { daysListed: 3 }, '不认识的键'],
    ['原型键', JSON.parse('{"__proto__": {"logPageSize": 5}}'), '不认识的键'],
    ['不是整数', { herDaysListed: 1.5 }, 'herDaysListed 不是整数'],
    ['超过每页上限', { logPageSize: 51 }, 'logPageSize 超出范围'],
    ['公开记忆超过每页上限', { memoryPageSize: 13 }, 'memoryPageSize 超出范围'],
    ['缓存太短', { herStateTtlMs: 10 }, 'herStateTtlMs 超出范围'],
  ]) {
    test(name, () => {
      const { values, issue } = resolvePanelParams(overrides)
      assert.equal(values, PANEL_PARAM_DEFAULTS)
      assert.ok(issue?.includes(reason), `${issue} 应包含 ${reason}`)
    })
  }
  test('读文件和日志行（不写路径）', () => {
    assert.deepEqual(loadPanelParams(undefined), { values: PANEL_PARAM_DEFAULTS })
    assert.equal(loadPanelParams('x', () => '{').issue, '不是合法的 JSON')
    const missing = loadPanelParams(join(dir, 'secret-name.json'))
    assert.equal(panelParamsLogLine(missing), '面板展示参数：QQBOT_PANEL_PARAMS 的文件没用上（文件读不了），全部用默认值')
    assert.equal(panelParamsLogLine(resolvePanelParams({ herDaysListed: 30 })), '面板展示参数：调过 herDaysListed=30，其余默认')
  })
})

describe('另开进程设 QQBOT_PANEL_PARAMS', () => {
  const logsView = pathToFileURL(join(plugin, 'logs-view.js')).href
  const memory = pathToFileURL(join(plugin, 'public-memory.js')).href
  // 30 行合成的守护日志；不传 limit 时日志页按表里的默认页大小给
  const script = `
    const { createLogsView, LOG_LIMIT } = await import(${JSON.stringify(logsView)})
    const { PAGE_LIMIT } = await import(${JSON.stringify(memory)})
    const lines = Array.from({ length: 30 }, (_, i) => '2026/12/4 10:' + String(i).padStart(2, '0') + ':00 napcat：恢复正常')
    const view = createLogsView({ root: '.', readTail: () => lines })
    const page = view.list({ source: 'operations', page: 1, limit: Number(null) })
    console.log(JSON.stringify({ LOG_LIMIT, PAGE_LIMIT, items: page.items.length, limit: page.limit }))`
  const run = file => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script],
    { encoding: 'utf8', env: { ...process.env, QQBOT_PANEL_PARAMS: file } }))

  test('没设：日志页一页 20 条、公开记忆一页 8 条', () => {
    assert.deepEqual(run(''), { LOG_LIMIT: 20, PAGE_LIMIT: 8, items: 20, limit: 20 })
  })
  test('设对了：页面不传 limit 时按新数给', () => {
    const file = join(dir, 'good.json')
    writeFileSync(file, JSON.stringify({ logPageSize: 7, memoryPageSize: 12 }))
    assert.deepEqual(run(file), { LOG_LIMIT: 7, PAGE_LIMIT: 12, items: 7, limit: 7 })
  })
  test('写错一个键：全部默认', () => {
    const file = join(dir, 'bad.json')
    writeFileSync(file, JSON.stringify({ logPageSize: 7, memoryPageSize: 99 }))
    assert.deepEqual(run(file), { LOG_LIMIT: 20, PAGE_LIMIT: 8, items: 20, limit: 20 })
  })
})

test('默认值下日志页的行为和原来一样（不传 limit 给 20 条，传了按传的）', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `2026/12/4 10:${String(i).padStart(2, '0')}:00 napcat：恢复正常`)
  const view = createLogsView({ root: '.', readTail: () => lines })
  assert.equal(view.list({ source: 'operations', limit: 0 }).items.length, 20)
  assert.equal(view.list({ source: 'operations', limit: 5 }).items.length, 5)
})

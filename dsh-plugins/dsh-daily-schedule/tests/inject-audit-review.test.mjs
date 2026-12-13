// 审查反例固化（报告 docs/reviews/2026-12-13-project-audit.md 第 5 项「计划、说法、完成在不同入口混为一谈」）：
// 只给日程、不写任何执行回执时，injectionText 在当前实现里会把安排写成「她今天早些时候：去蓝星公园拍照」
// 和「她正在：洗照片」（见 docs/reviews/audit-2026-12-13/checks/plan.mjs）。因此这里断言的是目标行为——
// 计划在没有拿到完成回执之前只能是「打算」，现在不满足，故全部用 test.skip 固化，待修好再逐个启用。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'

import { DEFAULT_CONFIG, writeDay } from '../lib/store.js'
import { injectionText } from '../lib/inject.js'

const dirs = []
const savedEnv = new Map()
const ENV_KEYS = ['DSH_HOME', 'USERPROFILE', 'HOME']

function isolateHome() {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key])
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-schedule-audit-'))
  dirs.push(dir)
  process.env.DSH_HOME = dir
  process.env.USERPROFILE = dir
  process.env.HOME = dir
  return dir
}

const cfg = {
  ...DEFAULT_CONFIG,
  characterName: '合成',
  useHerWorld: false,
  useHerCards: false,
  imageStudio: false,
  inject: { ...DEFAULT_CONFIG.inject, voiceOn: false },
}

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test.skip('审查反例（待修）：报告 5 —— 只有日程没有执行回执时，不得把拍照写成早些时候去过或正在做；计划在使用前只能是打算', () => {
  isolateHome()
  const activity = '去蓝星公园拍照'
  const date = '2026-12-08'
  writeDay({ date, items: [{ start: '08:00', end: '09:00', activity }] })
  const text = injectionText(cfg, new Date(`${date}T10:00:00+08:00`))

  // 报告原话：断开上游时提示词把「安排」写成「经历」。拿到回执前，这条只能算打算，不能算已经发生。
  assert.ok(
    !(text.includes('早些时候') && text.includes(activity)),
    '计划在没有完成回执前不能进「她今天早些时候」：那只列已经发生过的事',
  )
  assert.ok(
    !(text.includes('她正在：') && text.includes(activity)),
    '计划在没有完成回执前不能进「她正在」：没回执就无法断定此刻在做',
  )
  assert.match(text, /打算|原本打算|想去|想做|准备/, '既然没有回执，提到这条时只能保留「打算」的原始语义')
})

test.skip('审查反例（待修）：报告 5 —— 写了未成行回执后只能保留「原本打算」，不得写成去过；当前代码还没有回执结构，读不到回执时更不能声称已发生', () => {
  isolateHome()
  const activity = '去蓝星公园拍照'
  const date = '2026-12-09'
  // 同一天写下「已取消 / 未成行」的回执作对照。当前代码没有回执结构，只会读 items，
  // 因此这一步同时验证「读不到回执时不得声称已发生」；报告第 5 项要求有回执时保留「原本打算」。
  writeDay({
    date,
    items: [{ start: '08:00', end: '09:00', activity }],
    receipts: [{ activity, status: 'cancelled', note: '未成行' }],
  })
  const text = injectionText(cfg, new Date(`${date}T10:00:00+08:00`))

  assert.ok(
    !(text.includes('早些时候') && text.includes(activity)),
    '未成行的安排不能进「她今天早些时候」，不能写成去过 / 去过蓝星公园',
  )
  assert.doesNotMatch(text, /去过|去了/, '未成行的安排不能出现「去过 / 去了」这种完成措辞')
  assert.match(text, /原本打算|打算/, '未成行的安排要保留「原本打算」而不是当作已完成的事实')
  assert.ok(
    !(text.includes('她正在：') && text.includes(activity)),
    '未成行的安排不能被写成「她正在」',
  )
})

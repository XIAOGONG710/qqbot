/**
 * smoke-history-compact.mjs —— history.jsonl 压缩只按 id 去重，不许丢老记录。
 * 正例：超过 2000 条（旧上限）且含同一 id 的多次状态更新 → 压缩后条数不减、重复 id 只留最新一条。
 * 反例：没有 history 文件时压缩是空操作；readHistory 的 limit 仍按新的在前截断。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-image-history-'))
mkdirSync(root, { recursive: true })
const store = await import('../lib/store.js')
store.__setRootForTest(root)

// 反例：文件不存在时压缩是空操作，不创建文件
store.compactHistory()
assert.equal(existsSync(store.historyPath()), false, '无历史文件时不应创建文件')

// 2001 条独立记录 + 一条同 id 状态更新（共 2002 行、2001 个 id）。
// 老代码 compactHistory() 内部 readHistory(2000) 只取最新 2000 条，会把最老那一条永久删掉。
const N = 2001
const rows = []
for (let i = 0; i < N; i++) {
  rows.push({ id: `gen-${i}`, at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(), seq: i, status: 'done' })
}
rows.push({ ...rows[0], status: 'updated', note: '后补的状态更新' })
writeFileSync(store.historyPath(), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

store.compactHistory()
const lines = readFileSync(store.historyPath(), 'utf8').split('\n').filter(Boolean)
assert.equal(lines.length, N, `压缩后应保留 ${N} 个唯一 id，不能丢老记录`)
const byId = new Map(lines.map((l) => { const e = JSON.parse(l); return [e.id, e] }))
assert.equal(byId.size, N)
assert.equal(byId.get('gen-0').status, 'updated', '同一 id 应保留最后一条（状态更新）')
assert.equal(byId.get('gen-0').note, '后补的状态更新')
assert.ok(byId.has('gen-2000'), '最老那条也必须还在')

// 反例：readHistory 的 limit 仍是给查询用的（新的在前）
assert.equal(store.readHistory(1)[0].id, 'gen-2000')

console.log('ALL HISTORY-COMPACT TESTS PASSED')

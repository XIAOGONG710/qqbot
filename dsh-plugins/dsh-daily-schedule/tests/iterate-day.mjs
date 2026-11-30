/**
 * iterate-day.mjs —— 把一份「模型原始输出」接上插件自己的处理链。
 *
 * 用法：node tests/iterate-day.mjs <date>
 *   raw  → parseSchedule → alignMeals → linkItems → out
 *
 * 只调用 lib/ 下的函数：处理链里发现的所有毛病，都必须由插件自己修，
 * 绝不回头改 tests/fixtures/gen/raw-*.txt。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { alignMeals, parseSchedule } from '../lib/generate.js'
import { linkItems } from '../lib/dress.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const arg = process.argv[2] || ''
const date = /^\d{4}-/.test(arg) ? arg : `2026-${arg}`
const rawFile = path.join(here, 'fixtures', 'gen', `raw-${date}.txt`)
const outFile = path.join(here, 'fixtures', 'gen', `out-${date}.json`)

// 只给处理链用到的最小配置：读世界账、固定时区；不接生图库，免得这轮迭代混进穿搭库因素。
const cfg = {
  enabled: true,
  characterName: '林梦瑶',
  timeZone: 'Asia/Shanghai',
  useHerWorld: true,
  imageStudio: false,
  link: {},
}

let raw
try {
  raw = readFileSync(rawFile, 'utf8')
} catch (e) {
  console.log(`READ ERROR ${date}: ${e.message}`)
  process.exit(1)
}

let parsed
try {
  parsed = parseSchedule(raw, date)
} catch (e) {
  // 解析失败必须打印原因，不吞掉；这一圈重建不出日程，退出码 1。
  console.log(`PARSE ERROR ${date}: ${e?.message || e}`)
  process.exit(1)
}

const items = linkItems(alignMeals(parsed.items, cfg, date), cfg, { fill: true })
const out = { date, title: parsed.title, mood: parsed.mood, items }
writeFileSync(outFile, `${JSON.stringify(out, null, 2)}\n`, 'utf8')
console.log(`WROTE out-${date}.json（${items.length} 段）${parsed.issues ? `；处理链记录：${parsed.issues.join('；')}` : ''}`)

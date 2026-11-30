// 没有生图衣柜时也要有穿搭：按人设写文字，不编品牌和具体衣服；有衣柜时保持原逻辑。
// 用法：node tests/smoke-plain-outfit.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-ds-plain-'))
process.env.DSH_HOME = tmp

const store = await import('../lib/store.js')
const W = await import('../lib/wardrobe.js')
const D = await import('../lib/dress.js')

const cfg = store.getConfig()
const w0 = W.loadWardrobe(true)
assert.equal(w0.available, false, '临时 DSH_HOME 里没有生图工作室')

// 1) 生成提示词里有按人设写的文字穿搭。
const p0 = D.wardrobePrompt(cfg, w0)
assert.match(p0.sections, /她怎么穿（没有生图衣柜/)
assert.match(p0.sections, /8 人间|爱拍照|不爱打扮但会挑/)
assert.match(p0.rules.join('\n'), /outfit 留空.*outfit_note/)

// 2) 补全后每段都有文字穿搭，但没有品牌、没有具体衣服名字。
const items = D.linkItems([
  { start: '00:00', end: '07:00', activity: '睡觉', location: '宿舍' },
  { start: '07:00', end: '12:00', activity: '上课', location: '教室' },
  { start: '12:00', end: '13:00', activity: '吃午饭', location: '食堂' },
  { start: '13:00', end: '18:00', activity: '出门拍照', location: '城里' },
], cfg, { fill: true }, w0)
assert.equal(items.length, 4)
for (const it of items) {
  assert.equal(it.outfit, undefined, '没有衣柜就不写库里的衣服名')
  assert.ok(it.outfitNote && it.outfitNote.length > 6, '每段都有文字穿搭')
  assert.ok(!/耐克|阿迪|优衣库|JK短裙|睡衣|针织衫|连衣裙/.test(it.outfitNote), '不编品牌和具体衣服')
}
assert.match(items[0].outfitNote, /舒服/)
assert.match(items[1].outfitNote, /教室/)
assert.match(items[3].outfitNote, /拍照/)
assert.ok(D.hasOutfits({ items }) && D.outfitRuns({ items }).length === 4)

// 3) 有衣柜时原逻辑不变：库里的名字留在 outfit。
const studio = path.join(tmp, 'image-studio', 'library', 'outfits', '测试外套')
mkdirSync(studio, { recursive: true })
writeFileSync(path.join(studio, 'entry.json'), JSON.stringify({ name: '测试外套', tags: ['外套'] }), 'utf8')
const w1 = W.loadWardrobe(true)
assert.equal(w1.available, true)
const dressed = D.linkItems([
  { start: '00:00', end: '12:00', activity: '上课', location: '教室', outfit: '测试外套' },
  { start: '12:00', end: '24:00', activity: '睡觉', location: '宿舍', outfit: '睡衣' },
], cfg, { fill: true }, w1)
assert.equal(dressed[0].outfit, '测试外套', '库里的名字照旧保留')
assert.equal(dressed[1].outfitNote, '睡衣', '库里没有的照旧转进备注')
assert.match(D.wardrobePrompt(cfg, w1).sections, /【她的衣柜】/)

console.log('ALL PLAIN OUTFIT TESTS PASSED')

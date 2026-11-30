/**
 * smoke-compose-keywords.mjs —— 关键词参数不是字符串时不能把 [object Object] 写进生图提示词。
 * 正例：正常字符串关键词照旧展开到 finalPrompt / keywords。
 * 反例：对象 / 数组 / 数字 / 布尔关键词被忽略，提示词里没有垃圾。
 */
import assert from 'node:assert/strict'
import { compose } from '../lib/compose.js'

const cfg = {
  api: { defaultAspect: '3:4' },
  compose: { maxRefs: 8, refsPerCharacter: 2, refsPerOther: 1, autoMatch: false, useDefaultOutfit: false, followSchedule: false, stylePrompt: '', catalogInPrompt: false, identityOnly: true },
}
const lib = { characters: [], outfits: [], scenes: [], props: [] }
const presets = { expression: [{ name: '开心', prompt: '嘴角上扬，眼睛亮着', aliases: [] }] }

const good = compose({ prompt: '坐在窗边', expression: '开心', pose: '托腮', shot: '近景', light: '暖光' }, cfg, lib, presets)
assert.match(good.finalPrompt, /嘴角上扬，眼睛亮着/)
assert.equal(good.keywords.expression, '开心')
assert.equal(good.keywords.pose, '托腮')

const bad = compose({ prompt: '坐在窗边', expression: { name: '开心' }, pose: ['托腮'], shot: 1, light: false }, cfg, lib, presets)
assert.equal(bad.finalPrompt.includes('[object Object]'), false, '对象不能进提示词')
assert.equal(bad.finalPrompt.includes('【动作】1'), false, '数字不能进提示词')
assert.equal(bad.keywords.expression, undefined, '非字符串关键词不算数')
assert.equal(bad.keywords.pose, undefined)

console.log('ALL COMPOSE-KEYWORDS TESTS PASSED')

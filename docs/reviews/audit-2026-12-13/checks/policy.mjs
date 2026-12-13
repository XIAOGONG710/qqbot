// 纯内存反事实实验。未接入任何产品模块。用读时授权 + 来源修订约束两种本地记忆与桌面行。
// 用一份来源模拟一个独立证明。多条文字共同推导的材料必须整组有效，独立证明之间只需一组有效。
import assert from 'node:assert/strict'
const sources = new Map(), items = [], withdrawn = new Set()
const key = (owner, channel, sourceId, seq) => JSON.stringify([owner, channel, sourceId, seq])
const add = (owner, channel, id, seq, at, received, revision=1) => {
  const k = key(owner,channel,id,seq)
  sources.set(k,{ owner, channel, at, received, revision })
  return [k,revision]
}
const save = (text, created, ...groups) => items.push({ text, created, groups })
function view(owner, asOf, permitted) {
  if(!owner) return []
  const valid = ([id, revision]) => {
    const s=sources.get(id)
    return s && s.owner===owner && permitted.has(s.channel) && s.revision===revision &&
      !withdrawn.has(id) && s.at<=asOf && s.received<=asOf
  }
  return items.filter(row=>row.created<=asOf && row.groups.some(group=>group.length>0 && group.every(valid))).map(row=>row.text)
}
const qq = new Set(['qq']), both = new Set(['qq','desktop'])
const a=add('A','qq',13,100,2,2), b=add('B','qq',13,100,2,2), again=add('A','qq',13,101,3,3)
const fix=add('A','qq',15,102,4,4),answer=add('A','qq',14,103,3,3)
const desk=add('A','desktop',13,100,2,2),late=add('A','qq',16,104,1,7)
save('trace-A',2,[a]);save('trace-B',2,[b]);save('desktop-A',2,[desk])
save('two witnesses',3,[a],[again]);save('correction-A',4,[a,answer,fix])
save('delayed',2,[late]);save('legacy',1,[]);save('missing',1,[['?',1]])
let checks=0
function expect(owner,t,rights,expected){assert.deepEqual(view(owner,t,rights),expected);checks++}
expect('A',2,qq,['trace-A'])
expect('A',3,both,['trace-A','desktop-A','two witnesses'])
expect('A',4,both,['trace-A','desktop-A','two witnesses','correction-A'])
expect('B',4,both,['trace-B'])
expect(undefined,4,both,[])
withdrawn.add(fix[0]);expect('A',4,both,['trace-A','desktop-A','two witnesses'])
withdrawn.add(a[0]);expect('A',4,both,['desktop-A','two witnesses'])
expect('A',2,qq,[])
expect('B',4,both,['trace-B'])
expect('A',7,qq,['two witnesses','delayed'])
add('A','qq',13,101,3,3,2)
expect('A',7,qq,['delayed'])
save('stale in-flight summary',7,[a])
expect('A',7,both,['desktop-A','delayed'])
expect('A',7,new Set(),[])
console.log('isolated policy example only, checks passed:',checks)

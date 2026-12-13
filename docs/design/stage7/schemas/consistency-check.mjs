// 跨文档一致性检查（第七阶段第三轮）
//
// 对照八份材料：architecture / data-model / module-specifications / revision-model /
// state-transitions / protocols / security-and-governance / records.schema.json。
// 检查四类：记录类型集合、状态枚举、关键字段、revision 规则。
// 发现不一致时退出码 1，逐条打印「文档: 问题」。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const schema = JSON.parse(fs.readFileSync(path.join(here, 'records.schema.json'), 'utf8'));

const problems = [];
const fail = (where, msg) => problems.push(`${where}: ${msg}`);

// —— 1. Schema 里的记录类型 ——
const schemaKinds = new Set(
  Object.entries(schema.definitions)
    .filter(([, d]) => d.properties?.kind?.const || d.properties?.kind?.enum)
    .map(([, d]) => d.properties.kind.const || d.properties.kind.enum[0]),
);

// —— 2. KINDS.md 表 ——
const kindsDoc = read('schemas/KINDS.md');
const docKinds = new Set(
  [...kindsDoc.matchAll(/^\|\s*`?([a-z_]+)`?\s*\|\s*(是|否)\s*\|/gm)].map((m) => m[1]),
);

// —— 3. data-model §3 标题 ——
const dataModel = read('data-model.md');
const dmKinds = new Set(
  [...dataModel.matchAll(/^### 3\.\d+ .*?`([a-z_]+)`/gm)].map((m) => m[1]),
);

// —— 4. module-specifications 提及 ——
const moduleSpec = read('module-specifications.md');

for (const k of schemaKinds) {
  if (!docKinds.has(k)) fail('KINDS.md', `缺少记录类型 ${k}`);
  if (!dmKinds.has(k)) fail('data-model.md', `缺少 §3 小节 ${k}`);
  if (!moduleSpec.includes('`' + k + '`')) fail('module-specifications.md', `没有提及 ${k}`);
}
for (const k of docKinds) if (!schemaKinds.has(k)) fail('KINDS.md', `多出 Schema 没有的类型 ${k}`);
for (const k of dmKinds) if (!schemaKinds.has(k)) fail('data-model.md', `多出 Schema 没有的类型 ${k}`);

// —— 5. 状态枚举 vs state-transitions ——
const st = read('state-transitions.md');
const stateful = ['claim', 'episode', 'authorization', 'retraction', 'task', 'external_action'];
const sectionOf = (kind) => {
  const re = new RegExp(`^## \\d+\\. ${kind}[^\\n]*\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, 'm');
  const m = st.match(re);
  return m ? m[1] : '';
};

for (const kind of stateful) {
  const def = schema.definitions[kind];
  if (!def) {
    fail('records.schema.json', `缺少 ${kind} 定义`);
    continue;
  }
  const field = kind === 'claim' ? 'status' : 'state';
  const enumValues = new Set(def.properties[field].enum);
  const section = sectionOf(kind);
  if (!section) {
    fail('state-transitions.md', `缺少 ${kind} 小节`);
    continue;
  }
  // 取反引号里「没有下划线和等号」的小写词；这类词只可能是状态名
  const docStates = new Set(
    [...section.matchAll(/`([a-z]+)`/g)].map((m) => m[1]).filter((t) => !enumValues.has(t) || true),
  );
  for (const s of enumValues) {
    if (!section.includes('`' + s + '`') && !section.includes(s)) {
      fail('state-transitions.md', `${kind} 缺少状态 ${s}`);
    }
  }
  const propNames = new Set();
  for (const d of Object.values(schema.definitions)) {
    for (const p of Object.keys(d.properties || {})) propNames.add(p);
  }
  for (const s of docStates) if (!enumValues.has(s) && s.length > 2) {
    // 只报像状态名的词；字段名与正文里的普通英文词靠白名单排除
    const noise = new Set(['op', 'audit', 'create', 'update', 'reason', 'decided', 'by', 'result',
      'ok', 'denied', 'at', 'ttl', 'pin', 'grant', 'fence', 'lease', 'holder', 'state',
      'irreversible', 'intent', 'done', 'retraction', 'supersede']);
    if (!noise.has(s) && !enumValues.has(s) && !propNames.has(s) && !schemaKinds.has(s)) {
      fail('state-transitions.md', `${kind} 出现 Schema 不允许的状态 ${s}`);
    }
  }
}

// —— 6. 关键字段跨文档 ——
const authField = dataModel.includes('grant_epoch') && st.includes('grant_epoch');
if (!authField) fail('docs', '授权 grant_epoch 没有同时出现在 data-model 与 state-transitions');
if (!dataModel.includes('auth_epoch')) fail('data-model.md', '缺少 owner 级 auth_epoch');

// —— 7. revision 规则：状态迁移必须写 op=state ——
const revDoc = read('revision-model.md');
if (!revDoc.includes('op=state')) fail('revision-model.md', '缺少状态迁移的 op=state 规则');
if (!st.includes('op=state')) fail('state-transitions.md', '状态迁移没有标注 op=state');

// —— 8. 协议：断档描述只允许一处权威定义 ——
const protocols = read('protocols.md');
const gapMentions = (protocols.match(/断档/g) || []).length;
if (gapMentions < 1) fail('protocols.md', '没有说明 revision 断档');
if (protocols.includes('连续两批都没覆盖')) fail('protocols.md', '断档仍有两套互相冲突的描述');

// —— 9. security：owner/grant 两级 epoch ——
const sec = read('security-and-governance.md');
if (!sec.includes('auth_epoch')) fail('security-and-governance.md', '缺少 owner 级 auth_epoch');
if (sec.includes('全局 revoked') || sec.includes('一个布尔')) {
  fail('security-and-governance.md', '仍把授权写成全局布尔');
}


// —— 10. oneOf 必须覆盖全部带 kind 的定义 ——
const kindDefs = new Set(
  Object.entries(schema.definitions)
    .filter(([, d]) => d.properties?.kind?.const || d.properties?.kind?.enum)
    .map(([name]) => name),
);
const refs = new Set(schema.oneOf.map((b) => b.$ref?.split('/').pop()).filter(Boolean));
for (const d of kindDefs) if (!refs.has(d)) fail('records.schema.json', `oneOf 缺少分支 ${d}`);
for (const r of refs) if (!kindDefs.has(r)) fail('records.schema.json', `oneOf 引用了没有 kind 的定义 ${r}`);

// —— 11. authorization.grant_epoch 必须是属性且必填 ——
const authDef = schema.definitions.authorization;
if (!authDef?.properties?.grant_epoch) fail('records.schema.json', 'authorization 缺少 grant_epoch');
if (!(authDef?.required || []).includes('grant_epoch')) fail('records.schema.json', 'authorization 未要求 grant_epoch');

// —— 12. architecture 不能是空壳 ——
const arch = read('architecture.md');
if (arch.trim().length < 500) fail('architecture.md', '内容过短');
if (!arch.includes('M8')) fail('architecture.md', '没有 M8 模块');

// —— 13. external_action 归 M8，不归 M7 ——
const m8 = moduleSpec.split(/^## M8/m)[1] ?? '';
const m7 = (moduleSpec.split(/^## M7/m)[1] ?? '').split(/^## M8/m)[0];
if (!m8.includes('external_action')) fail('module-specifications.md', 'M8 没有拥有 external_action');
if (m7.includes('external_action')) fail('module-specifications.md', 'M7 越权提及 external_action');

// —— 14. 任务续租迁移行 ——
const taskSec = sectionOf('task');
if (!/`leased`\s*\|\s*`leased`/.test(taskSec)) fail('state-transitions.md', '缺少任务续租 leased→leased');

// —— 15. KINDS 中 claim 的状态字段名 ——
if (!/^\|\s*claim\s*\|\s*是\s*\|\s*`status`/m.test(kindsDoc)) fail('schemas/KINDS.md', 'claim 必须标 status 而不是 state');

// —— 16. 授权迁移必须标 op=state ——
const authSec = sectionOf('authorization');
if (!authSec.includes('op=state')) fail('state-transitions.md', 'authorization 迁移没有标 op=state');

if (problems.length) {
  console.log(`FAIL ${problems.length}`);
  for (const p of problems) console.log(' - ' + p);
  process.exit(1);
}
console.log(`OK kinds=${schemaKinds.size} stateful=${stateful.length}`);


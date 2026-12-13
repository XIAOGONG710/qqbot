// 一次性严格化工具（第七阶段第二轮，2026-12-13）
//
// 作用：把 records.schema.json 的每个记录分支从「allOf 信封 + 分支」改写成
// 「信封字段与分支字段合并、additionalProperties: false」的形式，
// 并给 identity 加禁止模型/客户端/会话字段的约束。
//
// 为什么要合并：draft-07 里 additionalProperties 只认同一层 properties，
// allOf 拆开后写 false 会把信封字段全部误杀。
//
// 运行：node docs/design/stage7/schemas/strictify.mjs
// 输出覆盖 records.schema.json；脚本保留作为可追溯的改写记录。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, 'records.schema.json');
const schema = JSON.parse(fs.readFileSync(file, 'utf8'));

const env = schema.definitions.envelope;
const envProps = env.properties;
const envRequired = env.required;

const IDENTITY_BAN = {
  not: {
    anyOf: [
      { required: ['model_id'] },
      { required: ['client_id'] },
      { required: ['session_id'] },
      { required: ['model'] },
      { required: ['client'] },
      { required: ['session'] },
    ],
  },
};

let changed = 0;
for (const [name, def] of Object.entries(schema.definitions)) {
  if (!def || !Array.isArray(def.allOf) || def.allOf.length !== 2) continue;
  const [first, second] = def.allOf;
  if (!first.$ref || !first.$ref.endsWith('/envelope')) continue;
  if (!second || !second.properties) continue;
  if (second.type && second.type !== 'object') continue;

  const merged = {
    type: 'object',
    properties: { ...envProps, ...second.properties },
    required: [...new Set([...(second.required || []), ...envRequired])],
    additionalProperties: false,
  };
  const out = { ...second, ...merged };
  // 分支自己的 required 已并入；保留其他约束（title/description）不动
  if (name === 'identity') Object.assign(out, IDENTITY_BAN);
  schema.definitions[name] = out;
  changed++;
}

fs.writeFileSync(file, JSON.stringify(schema, null, 2) + '\n', 'utf8');
console.log(`strictified ${changed} definitions`);
console.log('identity additionalProperties:', schema.definitions.identity.additionalProperties);
console.log('identity not:', JSON.stringify(schema.definitions.identity.not));

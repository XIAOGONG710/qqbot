/**
 * verify/schema-check.js — 零依赖的最小 JSON Schema 校验器。
 *
 * 只实现 schema/records.schema.json 实际用到的关键字子集：
 *   type（含类型数组）/ const / enum / required / properties / items
 *   minLength / minimum / maximum / pattern / $ref / allOf / oneOf / if-then
 * 不追求通用。通用校验该用 ajv；这里追求的是**不装任何依赖也能在 CI 里跑**，
 * 于是"schema 可单独校验"这句话是真的，而不是文档里的一句愿望。
 *
 * 用法：node verify/schema-check.js   （干净 exit 0，有违规 exit 1）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SCHEMA = JSON.parse(fs.readFileSync(path.join(HERE, '../schema/records.schema.json'), 'utf8'));

function resolveRef(ref, root) {
  let cur = root;
  for (const seg of ref.replace(/^#\//, '').split('/')) cur = cur?.[seg];
  return cur ?? {};
}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}
function typeOk(v, t) {
  const a = typeOf(v);
  return t === 'number' ? (a === 'number' || a === 'integer') : a === t;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** @returns {string[]} 违规列表，空数组 = 通过 */
export function validate(value, schema, p = '$', root = SCHEMA) {
  if (!schema || typeof schema !== 'object') return [];
  if (schema.$ref) return validate(value, resolveRef(schema.$ref, root), p, root);
  const errs = [];

  if (schema.const !== undefined && !same(value, schema.const)) {
    errs.push(`${p}: const 应为 ${JSON.stringify(schema.const)}，实为 ${JSON.stringify(value)}`);
  }
  if (schema.enum && !schema.enum.some(e => same(e, value))) {
    errs.push(`${p}: ${JSON.stringify(value)} 不在 enum [${schema.enum.join(', ')}]`);
  }
  if (schema.type) {
    const ts = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!ts.some(t => typeOk(value, t))) errs.push(`${p}: 类型应为 ${ts.join('|')}，实为 ${typeOf(value)}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errs.push(`${p}: 长度 ${value.length} < minLength ${schema.minLength}`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errs.push(`${p}: "${value.slice(0, 40)}" 不匹配 ${schema.pattern}`);
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errs.push(`${p}: ${value} < minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errs.push(`${p}: ${value} > maximum ${schema.maximum}`);
  }
  if (typeOf(value) === 'object') {
    for (const r of schema.required ?? []) {
      if (!(r in value)) errs.push(`${p}: 缺必填字段 "${r}"`);
    }
    if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties) {
      errs.push(`${p}: 只有 ${Object.keys(value).length} 个键 < minProperties ${schema.minProperties}`);
    }
    for (const [k, v] of Object.entries(value)) {
      const sub = schema.properties?.[k];
      if (sub) errs.push(...validate(v, sub, `${p}.${k}`, root));
    }
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((v, i) => errs.push(...validate(v, schema.items, `${p}[${i}]`, root)));
  }
  for (const sub of schema.allOf ?? []) errs.push(...validate(value, sub, p, root));
  if (schema.oneOf) {
    const hits = schema.oneOf.filter(b => validate(value, b, p, root).length === 0);
    if (hits.length !== 1) errs.push(`${p}: oneOf 命中 ${hits.length} 个分支（要求恰好 1 个）`);
  }
  if (schema.if && validate(value, schema.if, p, root).length === 0 && schema.then) {
    errs.push(...validate(value, schema.then, p, root));
  }
  return errs;
}

export function loadRecords(file = path.join(HERE, '../fixtures/store.jsonl')) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim())
    .map((l, i) => ({ line: i + 1, rec: JSON.parse(l) }));
}

/** oneOf 分支按 properties.kind.const 建索引，避免每条记录都试全部 13 个分支。 */
export function branchesByKind(schema = SCHEMA) {
  const m = new Map();
  for (const b of schema.oneOf ?? []) {
    const k = b.properties?.kind?.const;
    if (k) m.set(k, b);
  }
  return m;
}

export function checkStore(records = loadRecords(), schema = SCHEMA) {
  const byKind = branchesByKind(schema);
  // update 分支没有 kind.const（kind 是 enum），按 op 判别，见 schema X6。
  const updateBranch = (schema.oneOf ?? []).find(b => b.properties?.op?.const === 'update');
  const violations = [];
  const seen = new Map();
  for (const { line, rec } of records) {
    seen.set(rec.kind, (seen.get(rec.kind) ?? 0) + 1);
    // envelope 单独校验一次，错误信息比 oneOf 的"命中 0 个分支"有用得多
    const errs = validate(rec, schema.$defs.envelope, `$L${line}.envelope`);
    const br = rec.op === 'update' ? updateBranch : byKind.get(rec.kind);
    if (!br) errs.push(`$L${line}: 未知 kind "${rec.kind}"（oneOf 里没有这个分支）`);
    else errs.push(...validate(rec, br, `$L${line}.${rec.kind}`));
    if (errs.length) violations.push({ line, id: rec.id, kind: rec.kind, errors: errs });
  }
  return {
    records: records.length,
    branches: (schema.oneOf ?? []).length,
    kinds: [...byKind.keys()].sort(),
    kind_counts: Object.fromEntries([...seen].sort()),
    violations,
    ok: violations.length === 0,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.join(HERE, 'schema-check.js');
if (isMain) {
  const r = checkStore();
  console.log(`records=${r.records}  oneOf 分支=${r.branches}  ok=${r.ok}`);
  console.log('各类记录数:', JSON.stringify(r.kind_counts));
  for (const v of r.violations) console.log(`  L${v.line} ${v.id} (${v.kind}): ${v.errors.join(' | ')}`);
  process.exit(r.ok ? 0 : 1);
}

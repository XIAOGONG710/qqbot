// 最小 JSON Schema 校验器：只实现本目录 schema 用到的关键字。
// 用法：node validate.mjs
// 目的不是替代 ajv，而是让 schema 与示例在零依赖的情况下可被机器检查。
// 与 ajv 的交叉检查见 ajv-check.mjs。
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(readFileSync(join(here, 'records.schema.json'), 'utf8'));
const lines = readFileSync(join(here, 'examples', 'records.jsonl'), 'utf8')
  .split('\n')
  .filter((l) => l.trim());

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

function typeMatches(v, t) {
  const actual = typeOf(v);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  return actual === t;
}

function resolve(ref) {
  if (!ref.startsWith('#/')) throw new Error(`unsupported ref ${ref}`);
  let node = schema;
  for (const part of ref.slice(2).split('/')) {
    node = node?.[part];
    if (node === undefined) throw new Error(`unresolved ref ${ref}`);
  }
  return node;
}

function validate(value, s, path, errs) {
  if (s.$ref) return validate(value, resolve(s.$ref), path, errs);
  if (s.allOf) for (const sub of s.allOf) validate(value, sub, path, errs);
  if (s.oneOf) {
    const hits = s.oneOf.filter((sub) => {
      const local = [];
      validate(value, sub, path, local);
      return local.length === 0;
    });
    if (hits.length !== 1) errs.push(`${path}: oneOf matched ${hits.length} branches`);
  }
  if (s.anyOf) {
    const hit = s.anyOf.some((sub) => {
      const local = [];
      validate(value, sub, path, local);
      return local.length === 0;
    });
    if (!hit) errs.push(`${path}: anyOf matched 0 branches`);
  }
  if (s.not) {
    const local = [];
    validate(value, s.not, path, local);
    if (local.length === 0) errs.push(`${path}: matched forbidden schema (not)`);
  }
  if (s.if) {
    const cond = [];
    validate(value, s.if, path, cond);
    if (cond.length === 0 && s.then) validate(value, s.then, path, errs);
    if (cond.length > 0 && s.else) validate(value, s.else, path, errs);
  }
  if (s.const !== undefined && value !== s.const) {
    errs.push(`${path}: expected const ${JSON.stringify(s.const)}, got ${JSON.stringify(value)}`);
  }
  if (s.enum && !s.enum.includes(value)) {
    errs.push(`${path}: ${JSON.stringify(value)} not in enum`);
  }
  if (s.type) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((t) => typeMatches(value, t))) {
      errs.push(`${path}: expected type ${types.join('|')}, got ${typeOf(value)}`);
      return;
    }
    if (value === null) return;
  }
  if (typeof value === 'string') {
    if (s.minLength !== undefined && value.length < s.minLength) {
      errs.push(`${path}: shorter than ${s.minLength}`);
    }
    if (s.pattern && !new RegExp(s.pattern).test(value)) {
      errs.push(`${path}: ${JSON.stringify(value)} does not match ${s.pattern}`);
    }
    if (s.format === 'date-time') {
      const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
      if (!iso.test(value)) errs.push(`${path}: ${JSON.stringify(value)} is not an RFC 3339 date-time`);
    }
  }
  if (typeof value === 'number') {
    if (s.minimum !== undefined && value < s.minimum) errs.push(`${path}: below minimum ${s.minimum}`);
    if (s.maximum !== undefined && value > s.maximum) errs.push(`${path}: above maximum ${s.maximum}`);
  }
  if (Array.isArray(value)) {
    if (s.minItems !== undefined && value.length < s.minItems) {
      errs.push(`${path}: fewer than ${s.minItems} items`);
    }
    if (s.items) value.forEach((item, i) => validate(item, s.items, `${path}[${i}]`, errs));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of s.required ?? []) {
      if (!(key in value)) errs.push(`${path}: missing required ${key}`);
    }
    for (const [key, sub] of Object.entries(s.properties ?? {})) {
      if (key in value) validate(value[key], sub, `${path}.${key}`, errs);
    }
    if (s.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in (s.properties ?? {}))) errs.push(`${path}: unexpected property ${key}`);
      }
    }
    if (s.additionalProperties && typeof s.additionalProperties === 'object') {
      for (const [key, v] of Object.entries(value)) {
        if (!(key in (s.properties ?? {}))) validate(v, s.additionalProperties, `${path}.${key}`, errs);
      }
    }
  }
}

let failed = 0;
lines.forEach((line, i) => {
  const rec = JSON.parse(line);
  const errs = [];
  validate(rec, schema, `${rec.kind ?? `line${i + 1}`}(${rec.id ?? i + 1})`, errs);
  if (errs.length) {
    failed++;
    console.log(`FAIL ${rec.kind} ${rec.id}`);
    for (const e of errs) console.log(`  - ${e}`);
  } else {
    console.log(`PASS ${rec.kind} ${rec.id}`);
  }
});

console.log(`\nrecords=${lines.length} passed=${lines.length - failed} failed=${failed}`);

// 负例：每个都必须在 schema 校验下失败，否则说明 schema 太松。
const negDir = join(here, 'negatives');
const negFiles = readdirSync(negDir).filter((f) => f.endsWith('.json')).sort();
let leaked = 0;
for (const f of negFiles) {
  const rec = JSON.parse(readFileSync(join(negDir, f), 'utf8'));
  const errs = [];
  validate(rec, schema, `neg:${f}`, errs);
  if (errs.length === 0) {
    leaked++;
    console.log(`NEG-LEAK ${f} 被接受（应拒绝）`);
  } else {
    console.log(`NEG-OK   ${f} -> ${errs[0]}`);
  }
}
console.log(`negatives=${negFiles.length} rejected=${negFiles.length - leaked} leaked=${leaked}`);
process.exit(failed || leaked ? 1 : 0);

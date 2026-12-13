// 用标准校验器（ajv）交叉检查同一份 schema、同一批正例与负例。
//
// 与 validate.mjs 的关系：
//   validate.mjs 是零依赖的最小实现，日常用；
//   ajv-check.mjs 用成熟实现复核，防止最小实现漏掉关键字。
// 两者结论必须一致：正例全部接受，负例全部拒绝。
//
// ajv 不是本仓库的依赖（仓库设计为实验目录零依赖）。脚本按顺序查找：
//   1. 常规 require('ajv')
//   2. 环境变量 AJV_PATH 指向的目录
//   3. 本机已知位置 .tmp/proto/client/node_modules/ajv
// 找不到时输出 SKIP 并返回 0（不假装验证过），报告里如实写。
//
// 用法：node ajv-check.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

function loadAjv() {
  const candidates = ['ajv'];
  if (process.env.AJV_PATH) candidates.push(path.join(process.env.AJV_PATH, 'ajv'));
  candidates.push(path.resolve(here, '../../../../.tmp/proto/client/node_modules/ajv'));
  for (const c of candidates) {
    try {
      return { mod: require(c), from: c };
    } catch {
      /* next */
    }
  }
  return null;
}

function loadFormats() {
  for (const c of ['ajv-formats', path.resolve(here, '../../../../.tmp/proto/client/node_modules/ajv-formats')]) {
    try {
      return require(c);
    } catch {
      /* next */
    }
  }
  return null;
}

const found = loadAjv();
if (!found) {
  console.log('SKIP ajv not found; set AJV_PATH to a directory containing node_modules/ajv');
  process.exit(0);
}

const Ajv = found.mod.default ?? found.mod;
const ajv = new Ajv({ allErrors: true, strict: false });
const formats = loadFormats();
if (formats) (formats.default ?? formats)(ajv);
else console.log('WARN ajv-formats not found: format 关键字未校验，结论只覆盖 type/enum/required 等');
const schema = JSON.parse(fs.readFileSync(path.join(here, 'records.schema.json'), 'utf8'));
const validateSchema = ajv.compile(schema);

const records = fs
  .readFileSync(path.join(here, 'examples', 'records.jsonl'), 'utf8')
  .split('\n')
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l));

let bad = 0;
for (const rec of records) {
  if (!validateSchema(rec)) {
    bad++;
    console.log(`AJV-REJECT example ${rec.kind} ${rec.id}`);
    console.log('  ' + ajv.errorsText(validateSchema.errors));
  }
}

const negDir = path.join(here, 'negatives');
let leaked = 0;
for (const f of fs.readdirSync(negDir).filter((x) => x.endsWith('.json')).sort()) {
  const rec = JSON.parse(fs.readFileSync(path.join(negDir, f), 'utf8'));
  if (validateSchema(rec)) {
    leaked++;
    console.log(`AJV-LEAK negative accepted: ${f}`);
  }
}

console.log(`ajv=${require(found.from + '/package.json').version} from=${found.from}`);
console.log(`examples=${records.length} rejected=${bad}`);
console.log(`negatives=${fs.readdirSync(negDir).filter((x) => x.endsWith('.json')).length} leaked=${leaked}`);
process.exit(bad || leaked ? 1 : 0);

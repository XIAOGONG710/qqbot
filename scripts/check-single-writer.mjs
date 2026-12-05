#!/usr/bin/env node
// 单写者静态闸门原型（R1 的 two_writers）
//
// 只读：扫描 scripts/sim-body-*.mjs，对规格「唯一写者」表里出现的字段找赋值点，
// 按写者键聚合后输出表格。绝不编辑任何被扫文件，也不改模型代码。
//
// 用法：node scripts/check-single-writer.mjs
// 退出码恒为 0：本原型只报不改，不做门禁拦截。
//
// 字段清单不是手写的：从规格 74-101 行的反引号 token 现场提取（见下方口径）。

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const SPEC_PATH = 'docs/ai拟人化/身体框架/100-身体黑盒联动规格.md';
const SPEC_FROM = 74;
const SPEC_TO = 101;
const SCAN_DIR = 'scripts';
const SCAN_RE = /^sim-body-.*\.mjs$/;

// 反引号 token 中不是身体量的例外（必须逐条给理由，不许悄悄丢）
const TOKEN_EXCEPTIONS = new Map([
  ['two_writers', '验收门诊断术语，不是身体量'],
]);

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---------------------------------------------------------------------------
// 1. 从规格读字段清单
// ---------------------------------------------------------------------------
function readSpecFields() {
  const lines = readFileSync(SPEC_PATH, 'utf8').split(/\r?\n/);
  const fields = new Map();          // name -> { name, specLines:Set, exprs:Set }
  const noFieldRows = [];            // 表里有行但没给字段名
  const skippedTokens = [];          // 反引号 token 中被排除的
  const tableRows = [];

  for (let ln = SPEC_FROM; ln <= SPEC_TO; ln++) {
    const text = lines[ln - 1] ?? '';
    const cells = text.split('|').map((s) => s.trim());
    const isRow = cells.length >= 5 && cells[0] === '' && cells[cells.length - 1] === '';
    if (!isRow) continue;

    const label = cells[1] || '';
    if (label === '输入/状态' || /^[-: ]+$/.test(label)) continue; // 表头 / 分隔行
    tableRows.push({ line: ln, label });

    const tokens = [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    const found = [];
    for (const tok of tokens) {
      const except = TOKEN_EXCEPTIONS.get(tok);
      if (except) { skippedTokens.push({ line: ln, token: tok, why: except }); continue; }
      if (/\(\)/.test(tok)) {
        skippedTokens.push({ line: ln, token: tok, why: '函数调用/方法名，不是字段名' });
        continue;
      }
      // 路径式 token（如 消化系统/02）是文档链接；表达式里的 / 不算
      if (/^[^\s]+\/[^\s]+$/.test(tok) && !/[=><]/.test(tok)) {
        skippedTokens.push({ line: ln, token: tok, why: '文档链接，不是字段名' });
        continue;
      }
      for (const id of tok.match(/[A-Za-z_][A-Za-z0-9_]*/g) || []) {
        let rec = fields.get(id);
        if (!rec) { rec = { name: id, specLines: new Set(), exprs: new Set() }; fields.set(id, rec); }
        rec.specLines.add(ln);
        if (tok !== id) rec.exprs.add(tok);
        found.push(id);
      }
    }
    if (found.length === 0) noFieldRows.push({ line: ln, label });
  }
  return { fields, noFieldRows, skippedTokens, tableRows };
}

// ---------------------------------------------------------------------------
// 2. 扫描赋值点
// ---------------------------------------------------------------------------
// 从赋值点之前的文本里取「接收者」：标识符链 / 计算成员 / 调用。
function receiverFromPrefix(prefix) {
  const m = prefix.match(/([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\[[^\]]+\]|\s*\(\s*\))*)\s*$/);
  return m ? m[1].replace(/\s+/g, '') : '<未知接收者>';
}

// 对象字面量：从本行赋值点之前的文本 + 前 3 行里找最近的外层绑定名
function literalOwner(line, lines, idx, col) {
  const before = lines.slice(Math.max(0, idx - 3), idx).join(' ') + ' ' + line.slice(0, col);
  const ms = [...before.matchAll(/([A-Za-z_$][\w$]*)\s*(?:=|:)\s*\{/g)];
  return ms.length ? ms[ms.length - 1][1] : '<匿名字面量>';
}

function scanField(field) {
  const files = readdirSync(SCAN_DIR).filter((f) => SCAN_RE.test(f)).sort();
  const sites = [];             // { file, line, kind, writerKey, snippet }
  const f = esc(field);

  for (const file of files) {
    const lines = readFileSync(join(SCAN_DIR, file), 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      const ln = idx + 1;

      // (a) x.字段 = / +=  ...；x['字段'] = ...
      const memRe = new RegExp('\\.\\s*' + f + '\\s*(?:[+\\-*/%]?)=(?![=>])', 'g');
      for (const m of line.matchAll(memRe)) {
        sites.push({ file, line: ln, kind: '成员赋值', writerKey: receiverFromPrefix(line.slice(0, m.index)), snippet: line.trim() });
      }
      const cmpRe = new RegExp("\\[\\s*(['\"])" + f + "\\1\\s*\\]\\s*(?:[+\\-*/%]?)=(?![=>])", 'g');
      for (const m of line.matchAll(cmpRe)) {
        sites.push({ file, line: ln, kind: '计算成员赋值', writerKey: receiverFromPrefix(line.slice(0, m.index)), snippet: line.trim() });
      }

      // (b) 对象字面量属性 `字段:`
      const litRe = new RegExp('(?:^|[{,])\\s*(' + f + ')\\s*:', 'g');
      for (const m of line.matchAll(litRe)) {
        // 取字段名本身的列，而不是匹配起点（可能是前一个 `{`），否则外层绑定会认错
        const col = m.index + m[0].indexOf(m[1]);
        const owner = literalOwner(line, lines, idx, col);
        sites.push({ file, line: ln, kind: '对象字面量', writerKey: '字面量:' + owner, snippet: line.trim() });
      }

      // (c) .set('字段', ...) —— Map/自定义 set 写法
      const setRe = new RegExp("\\.set\\(\\s*(['\"])" + f + "\\1\\s*,", 'g');
      for (const m of line.matchAll(setRe)) {
        sites.push({ file, line: ln, kind: '.set()', writerKey: receiverFromPrefix(line.slice(0, m.index)) + '.set', snippet: line.trim() });
      }
    });
  }

  // 写者键带文件名：不同文件里的同名接收者视为不同写者
  for (const s of sites) s.writerKey = s.file + '::' + s.writerKey;
  return sites;
}

// ---------------------------------------------------------------------------
// 3. 输出
// ---------------------------------------------------------------------------
function verdict(sites) {
  if (sites.length === 0) return '找不到写者';
  const writers = new Set(sites.map((s) => s.writerKey));
  return writers.size === 1 ? '单一写者' : '多写者(two_writers)';
}

function siteText(sites) {
  if (!sites.length) return '—';
  return sites.map((s) => `${s.file}:${s.line} [${s.writerKey}]`).join('; ');
}

function printReport(spec, probeFields, selfTestProbe) {
  const out = [];
  out.push('# 单写者静态闸门原型 — two_writers 只读扫描');
  out.push('');
  out.push(`规格：${SPEC_PATH} 第 ${SPEC_FROM}–${SPEC_TO} 行`);
  out.push(`扫描：${SCAN_DIR}/${SCAN_RE.source.replace(/^\^|\$$/g, '')}（${readdirSync(SCAN_DIR).filter((f) => SCAN_RE.test(f)).length} 个文件）`);
  out.push('只读：本脚本不编辑任何被扫文件；退出码恒为 0。');
  out.push('');

  out.push('## 写者表扫描结果');
  out.push('');
  out.push('| 量 | 写者位置（文件:行 [写者键]） | 判定 |');
  out.push('|---|---|---|');
  let single = 0, multi = 0, none = 0;
  const byVerdict = { '单一写者': [], '多写者(two_writers)': [], '找不到写者': [] };
  for (const rec of spec.fields.values()) {
    const sites = scanField(rec.name);
    const v = verdict(sites);
    byVerdict[v].push(rec.name);
    if (v === '单一写者') single++; else if (v === '多写者(two_writers)') multi++; else none++;
    const specRef = `规格${[...rec.specLines].join(',')}` + (rec.exprs.size ? `（表达式：${[...rec.exprs].join('；')}）` : '');
    out.push(`| \`${rec.name}\` <br>${specRef} | ${siteText(sites)} | ${v} |`);
  }
  out.push('');
  out.push(`合计：单一写者 ${single} / 多写者 ${multi} / 找不到写者 ${none}（共 ${spec.fields.size} 个规格字段）。`);
  out.push('');
  out.push('- 多写者字段：' + (byVerdict['多写者(two_writers)'].join(', ') || '（无）'));
  out.push('- 找不到写者字段：' + (byVerdict['找不到写者'].join(', ') || '（无）'));
  out.push('');

  out.push('## 规格未给字段名的行');
  out.push('');
  if (spec.noFieldRows.length === 0) out.push('（无）');
  for (const r of spec.noFieldRows) out.push(`- 规格第 ${r.line} 行：${r.label} —— 该行「唯一写者」列只有自然语言归属说明，未给反引号字段名，不强行猜。`);
  out.push('');

  out.push('## 被排除的反引号 token');
  out.push('');
  for (const t of spec.skippedTokens) out.push(`- 规格第 ${t.line} 行 \`${t.token}\`：${t.why}`);
  out.push('');

  out.push('## 误报与口径');
  out.push('');
  out.push('1. **写者键怎么定**：成员/计算成员/`.set()` 取赋值点左侧的接收者表达式（如 `st.reserve`、`b.readouts`）；对象字面量取最近的外层绑定名（本行及前 3 行的 `名字 = {` / `名字: {`），找不到就记 `<匿名字面量>`。写者键一律加文件名前缀：不同文件里的同名接收者算不同写者。');
  out.push('2. **同一函数内多处赋值**：键相同 → 算 1 个写者，不报多写者。只有同一字段出现 ≥2 个不同写者键才报 `two_writers`。');
  out.push('3. **不同文件同名字段但对象不同**：靠写者键里的文件名区分，不会被误合并成「单一写者」。');
  out.push('4. **`Object.assign`**：`Object.assign(t, { 字段: ... })` 里的属性会按「对象字面量」被扫到；但目标 `t` 没被解析，所以不会把 `t` 当成写者键。只报属性落点，不报合并目标。');
  out.push('5. **扫不到的写法**：解构赋值（`const { 字段 } = x` 是读不是写，不算）；`x[变量] = ...`（键是变量，静态无法确定）；`Reflect.set` / `Proxy` / `structuredClone` / JSON 反序列化；跨文件 re-export 的对象别名；运行期拼出来的字符串键；模板字符串键。这些一律不假装覆盖。');
  out.push('6. **「找不到写者」不等于没人写**：规格用的是概念字段名（如 `plasmaGlucose`、`glucose_influx`、`stoolUrgency`），代码里可能叫别的名字（如 `glucosePool`、`influx`、`urgency`）。本原型严格按规格字面量匹配，不做同义词推断；对照说明见审计文档。');
  out.push('7. **规格范围**：只取第 74–101 行（六、七两节）。第五节 67–73 行、第八节 107–113 行的字段不在本次范围。');
  out.push('8. **退出码**：恒为 0。本原型只输出证据，不拦截；把它变成门禁是后续 R 的事。');
  out.push('');

  out.push('## 自测探针（非规格字段：`readouts` 验多写者，其余验单写者/别名）');
  out.push('');
  for (const name of probeFields) {
    const sites = scanField(name);
    out.push(`探针 \`${name}\`：写者位置 ${siteText(sites)}；判定 ${verdict(sites)}。`);
  }
  out.push('');
  const probeOk = verdict(scanField(selfTestProbe)) === '多写者(two_writers)';
  out.push(probeOk
    ? `✔ 自测通过：已知有多处赋值的探针 \`${selfTestProbe}\` 被报为多写者。`
    : `自测失败：探针 \`${selfTestProbe}\` 未被报为多写者。`);
  out.push('');
  out.push(`pass ${single + multi} 个字段有写者证据；${none} 个找不到写者。`);

  process.stdout.write(out.join('\n') + '\n');
}

const spec = readSpecFields();
const extraProbes = [];
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--probe') {
    extraProbes.push(...(process.argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  }
}
// readouts 是已知多处赋值的量（day.mjs:285 字面量 + day.mjs:419 b.readouts），验多写者能被报出；
// influx/urge/bloating 是规格字段在代码里的别名，验单写者判定。
printReport(spec, ['readouts', 'influx', 'urge', 'bloating', ...extraProbes], 'readouts');
process.exitCode = 0;

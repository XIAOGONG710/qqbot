#!/usr/bin/env node
// 单写者静态闸门原型（R1 的 two_writers）— 别名/夹具增强版
//
// 只读：扫描 scripts/sim-body-*.mjs，对规格「唯一写者」表里出现的字段找赋值点，
// 按写者键聚合后输出表格。绝不编辑任何被扫文件，也不改模型代码。
//
// 用法：node scripts/check-single-writer.mjs
// 退出码恒为 0：本原型只报不改，不做门禁拦截；「可拦」判定的分级见输出末尾。
//
// 字段清单不是手写的：从规格 74-101 行的反引号 token 现场提取（见下方口径）。
// 规格名与代码名不一致时，走下方显式 ALIASES（每条都带文件:行证据），别名同样被扫描，
// 命中 ≥2 个运行时写者照样报 two_writers。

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

// ---------------------------------------------------------------------------
// 0. 显式别名表：规格名 → 代码里的一个或多个名字
//    每一条都写清证据（哪个文件哪一行赋值）；别名不豁免扫描。
// ---------------------------------------------------------------------------
const ALIASES = new Map([
  ['glucose_influx', [
    { name: 'influx', why: 'sim-body-absorption.mjs:235 newGlucose() 内 influx: []；:314 g.influx.push() 是追加不是赋值' },
  ]],
  ['water_influx', [
    { name: 'absorbed', why: 'sim-body-digestion.mjs:133 fresh() 内 absorbed: { w: 0, … }，水量记在 absorbed.w（无 water_influx 字段）' },
  ]],
  ['stoolUrgency', [
    { name: 'urge', why: 'sim-body-digestion.mjs:302 readouts() 内 urge: urgeFromInventory(s.stool)' },
  ]],
  ['fullness', [
    { name: 'bloating', why: 'sim-body-digestion.mjs:301 readouts() 内 bloating: 100*clamp01(...)' },
  ]],
  ['plasmaGlucose', [
    { name: 'glucosePool', why: 'sim-body-glucose.mjs:169 newState() 初值；:241 advance() 写 st.circulation.glucosePool；:258 同函数读数投影' },
  ]],
  ['muscleGlycogen', [
    { name: 'muscleGlycogenC', why: 'sim-body-liver.mjs:231 初值；:302 st.muscleGlycogenC -= lactateMade（带碳单位后缀 C）' },
  ]],
  ['energy_balance', [
    { name: 'energyWrites', why: 'sim-body-longitudinal.mjs:49 INIT；:255 settleActivity()；:305 run()（写者审计流水）' },
  ]],
  ['sympathetic_cardiac', [
    { name: 'sympathetic_tone', why: 'sim-body-day.mjs:368 读数；sim-body-sensory.mjs:30 UPSTREAM 常量' },
    { name: 'sym', why: 'sim-body-neural.mjs:34 initial() 交感基线；:130 夹具 sym: 0.1' },
  ]],
]);

// 真没实现的 4 个：全仓 sim-body-*.mjs 里 token 0 命中，也没有对应字段。
// 单独成栏，绝不与「名字对不上」混成一句「找不到写者」。
const UNIMPLEMENTED = new Map([
  ['constipation', '全仓 0 次命中；无便秘标志位'],
  ['ketone_level', '全仓 0 次命中；酮体读数未实现'],
  ['respiratory_drive', '全仓 0 次命中'],
  ['sympathetic_adrenal', '全仓 0 次命中'],
]);

// 名字对不上、但代码里是内联计算而非可扫字段（也不是「未实现」）。
const NO_OWN_FIELD = new Map([
  ['stoolMassG', 'sim-body-digestion.mjs:289-290 urgeFromInventory() 内联 (sum(stool, SOLIDS) + stool.w) / CAP.stool，无独立字段'],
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
// 1b. 每个文件的行上下文：所在函数 + 花括号深度 + 是否在测试块/测试区段
//     用花括号深度栈定位函数；先剥掉字符串与行注释，避免模板串里的括号扰乱深度。
// ---------------------------------------------------------------------------
function stripCode(line) {
  return line
    .replace(/\/\/.*$/, '')
    .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, '""');
}

function buildLineContext(lines) {
  const out = new Array(lines.length);
  const stack = [];                  // { name, bodyDepth }
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const code = stripCode(lines[i]);
    let func = '<顶层>';
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k].bodyDepth <= depth) { func = stack[k].name; break; }
    }
    out[i] = { func, depth, section: '', inTestBlock: false };

    const opens = (code.match(/\{/g) || []).length;
    const closes = (code.match(/\}/g) || []).length;
    depth += opens - closes;
    const decls = [
      ...[...code.matchAll(/(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/g)].map((m) => m[1]),
      ...[...code.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*(?:\{|\()/g)].map((m) => m[1]),
    ];
    // 只在本行花括号净增加时才入栈：单行箭头 `S = (…) => ({ x })` 的括号当行闭合，不留悬挂函数。
    if (opens > closes) for (const name of decls) stack.push({ name, bodyDepth: depth });
    while (stack.length && stack[stack.length - 1].bodyDepth > depth) stack.pop();
  }
  // 反向补区段与测试块（只对命中行做，成本可忽略）
  for (let i = 0; i < lines.length; i++) {
    for (let j = i; j >= 0 && i - j < 200; j--) {
      const sec = lines[j].match(/^\s*\/\/\s*-{2,}\s*(.+)$/);
      if (sec) { out[i].section = sec[1].trim(); break; }
    }
    for (let j = i; j >= 0 && i - j < 200; j--) {
      if (/^\s*(?:describe|it|test)\s*\(/.test(lines[j]) && out[j].depth < out[i].depth) {
        out[i].inTestBlock = true;
        break;
      }
    }
  }
  return out;
}

// 顶层 fixture 局部：const fullReserve = glucoseNewState() 这类「从新状态构造器造出来」的变量。
// 必须该赋值语句本身就落在测试区段/测试块里才算夹具：simulate() 里的 const st = newState() 是运行时状态，不算。
function fixtureLocals(lines, ctx) {
  const map = new Map();              // varName -> line
  lines.forEach((line, idx) => {
    const m = line.match(/\b([A-Za-z_$][\w$]*)\s*=\s*(?:[\w$]+\.)?\w*(?:State|Fixture|Sample)\s*\(/);
    if (!m) return;
    const c = ctx[idx];
    if (/\b(?:test|fixture|sample)\b|测试|对照/.test(c.section) || c.inTestBlock) map.set(m[1], idx + 1);
  });
  return map;
}

// 分类：把测试夹具与运行时写入分开（写者键带文件名 + 函数名/区段）
function categorize(site, ctx, fixtures, lines) {
  const receiverRoot = (site.writerKey.split('::').pop() || '').match(/^[A-Za-z_$][\w$]*/)?.[0] || '';
  if (site.file.endsWith('.test.mjs')) return '测试夹具';
  if (ctx.inTestBlock) return '测试夹具';
  if (/测试|对照/.test(ctx.section)) return '测试夹具';
  if (fixtures.has(receiverRoot) && fixtures.get(receiverRoot) < site.line) return '测试夹具';
  if (/^(?:new[A-Z]|initial|init[A-Z]?$)/.test(ctx.func)) return '初始化';
  if (ctx.func === '<顶层>' && ctx.depth > 0) {
    // 顶层字面量：Object.freeze({...}) / const INIT = {...} 是初始库存，算初始化；其余内联状态算夹具
    for (let j = site.line - 1; j >= Math.max(0, site.line - 40); j--) {
      if (/Object\.freeze\s*\(\s*\{/.test(lines[j])) return '初始化';
      if (/^\s*(?:const|let|var)\s+INIT\s*=/.test(lines[j])) return '初始化';
    }
    return '测试夹具';
  }
  return '运行时写入';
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

const contextCache = new Map();
function fileContext(file) {
  if (!contextCache.has(file)) {
    const lines = readFileSync(join(SCAN_DIR, file), 'utf8').split(/\r?\n/);
    const ctx = buildLineContext(lines);
    contextCache.set(file, { lines, ctx, fixtures: fixtureLocals(lines, ctx) });
  }
  return contextCache.get(file);
}

function scanField(field) {
  const files = readdirSync(SCAN_DIR).filter((f) => SCAN_RE.test(f)).sort();
  const sites = [];             // { file, line, kind, writerKey, snippet, func, section, cat }
  const f = esc(field);

  for (const file of files) {
    const { lines, ctx, fixtures } = fileContext(file);
    lines.forEach((line, idx) => {
      const ln = idx + 1;
      const c = ctx[idx];
      const add = (kind, writerKey) => {
        sites.push({ file, line: ln, kind, writerKey: file + '::' + writerKey, snippet: line.trim(),
          func: c.func, section: c.section, depth: c.depth,
          cat: categorize({ file, line: ln, writerKey }, c, fixtures, lines) });
      };

      // (a) x.字段 = / +=  ...；x['字段'] = ...
      const memRe = new RegExp('\\.\\s*' + f + '\\s*(?:[+\\-*/%]?)=(?![=>])', 'g');
      for (const m of line.matchAll(memRe)) add('成员赋值', receiverFromPrefix(line.slice(0, m.index)));
      const cmpRe = new RegExp("\\[\\s*(['\"])" + f + "\\1\\s*\\]\\s*(?:[+\\-*/%]?)=(?![=>])", 'g');
      for (const m of line.matchAll(cmpRe)) add('计算成员赋值', receiverFromPrefix(line.slice(0, m.index)));

      // (b) 对象字面量属性 `字段:`
      const litRe = new RegExp('(?:^|[{,])\\s*(' + f + ')\\s*:', 'g');
      for (const m of line.matchAll(litRe)) {
        // 取字段名本身的列，而不是匹配起点（可能是前一个 `{`），否则外层绑定会认错
        const col = m.index + m[0].indexOf(m[1]);
        add('对象字面量', '字面量:' + literalOwner(line, lines, idx, col));
      }

      // (c) .set('字段', ...) —— Map/自定义 set 写法
      const setRe = new RegExp("\\.set\\(\\s*(['\"])" + f + "\\1\\s*,", 'g');
      for (const m of line.matchAll(setRe)) add('.set()', receiverFromPrefix(line.slice(0, m.index)) + '.set');
    });
  }

  // 同一文件 + 同一函数内，若该字段已有成员/计算成员/.set 的「运行时写入」，
  // 则把同函数内的「对象字面量」读数投影归并到同一写者键（如 glucose.mjs:241 写 st.reserve.liverGlycogen，:258 投影 liverGlycogen: newGly）。
  const memberKeys = new Map();      // file|func -> writerKey
  for (const s of sites) {
    if (s.cat === '运行时写入' && s.kind !== '对象字面量') memberKeys.set(s.file + '|' + s.func, s.writerKey);
  }
  for (const s of sites) {
    if (s.cat === '运行时写入' && s.kind === '对象字面量') {
      const k = memberKeys.get(s.file + '|' + s.func);
      if (k) { s.writerKey = k; s.merged = true; }
    }
  }
  return sites;
}

// 扫描一个规格字段：本名 + 全部别名（别名同样过扫描，不豁免）
function scanSpecField(name) {
  const names = [name, ...(ALIASES.get(name) || []).map((a) => a.name)];
  const sites = [];
  for (const n of names) sites.push(...scanField(n));
  return sites;
}

// ---------------------------------------------------------------------------
// 3. 判定与输出
// ---------------------------------------------------------------------------
// 原型自测仍用「原始写者键」判定（既有断言不删改）；报告用分级后的口径。
function verdict(sites) {
  if (sites.length === 0) return '找不到写者';
  const writers = new Set(sites.map((s) => s.writerKey));
  return writers.size === 1 ? '单一写者' : '多写者(two_writers)';
}

// 报告口径：只数「运行时写入」；夹具不计；初始化仅在无运行时写入时作兜底证据。
function reportVerdict(sites) {
  if (sites.length === 0) return '找不到写者';
  const runtime = sites.filter((s) => s.cat === '运行时写入');
  const pool = runtime.length ? runtime : sites.filter((s) => s.cat === '初始化');
  if (pool.length === 0) return '找不到写者';
  const writers = new Set(pool.map((s) => s.writerKey));
  return writers.size === 1 ? '单一写者' : '多写者(two_writers)';
}

function siteText(sites) {
  if (!sites.length) return '—';
  return sites.map((s) => {
    const tag = s.cat === '运行时写入' ? '' : ` [${s.cat}]`;
    const merged = s.merged ? '=读数投影' : '';
    return `${s.file}:${s.line} <${s.func}> [${s.writerKey}]${tag}${merged}`;
  }).join('; ');
}

function printReport(spec, probeFields, selfTestProbe) {
  const out = [];
  out.push('# 单写者静态闸门原型 — two_writers 只读扫描（别名/夹具增强版）');
  out.push('');
  out.push(`规格：${SPEC_PATH} 第 ${SPEC_FROM}–${SPEC_TO} 行`);
  out.push(`扫描：${SCAN_DIR}/${SCAN_RE.source.replace(/^\^|\$$/g, '')}（${readdirSync(SCAN_DIR).filter((f) => SCAN_RE.test(f)).length} 个文件）`);
  out.push('只读：本脚本不编辑任何被扫文件；退出码恒为 0。');
  out.push('');

  // 别名表：证据逐条落地
  out.push('## 别名表（规格名 → 代码名，逐条带证据）');
  out.push('');
  out.push('| 规格字段 | 代码里的名字 | 证据（文件:行） |');
  out.push('|---|---|---|');
  if (ALIASES.size === 0) out.push('| （无） | — | — |');
  for (const [specName, entries] of ALIASES) {
    for (const e of entries) out.push(`| \`${specName}\` | \`${e.name}\` | ${e.why} |`);
  }
  out.push('');
  out.push('- 别名不豁免：命中 ≥2 个**运行时写者**照样报 `two_writers`（见 `energyWrites`）。');
  out.push('- 未实现 4 字段单列：`' + [...UNIMPLEMENTED.keys()].join('`, `') + '`。');
  out.push('');

  out.push('## 写者表扫描结果（本名 + 别名一起扫）');
  out.push('');
  out.push('| 量 | 扫描名 | 写者位置（文件:行 <函数> [写者键] / 分类） | 判定 |');
  out.push('|---|---|---|---|');
  const counts = { '单一写者': 0, '多写者(two_writers)': 0, '未实现': 0, '名字对不上（无独立字段）': 0, '找不到写者': 0 };
  const byVerdict = { '单一写者': [], '多写者(two_writers)': [], '未实现': [], '名字对不上（无独立字段）': [], '找不到写者': [] };
  for (const rec of spec.fields.values()) {
    const name = rec.name;
    const names = [name, ...(ALIASES.get(name) || []).map((a) => a.name)];
    const sites = scanSpecField(name);
    let v;
    if (UNIMPLEMENTED.has(name)) v = '未实现';
    else if (NO_OWN_FIELD.has(name)) v = '名字对不上（无独立字段）';
    else v = reportVerdict(sites);
    counts[v]++;
    byVerdict[v].push(name);
    const specRef = `规格${[...rec.specLines].join(',')}` + (rec.exprs.size ? `（表达式：${[...rec.exprs].join('；')}）` : '');
    const extra = UNIMPLEMENTED.has(name) ? ` —— ${UNIMPLEMENTED.get(name)}`
      : NO_OWN_FIELD.has(name) ? ` —— ${NO_OWN_FIELD.get(name)}` : '';
    out.push(`| \`${name}\` <br>${specRef} | \`${names.join('\` + \`')}\` | ${siteText(sites)}${extra} | ${v} |`);
  }
  out.push('');
  out.push(`覆盖率：共 ${spec.fields.size} 个规格字段 —— 单一写者 ${counts['单一写者']} / 多写者 ${counts['多写者(two_writers)']} / 未实现 ${counts['未实现']} / 名字对不上（无独立字段）${counts['名字对不上（无独立字段）']} / 残留找不到写者 ${counts['找不到写者']}。`);
  out.push('');
  out.push('- 多写者字段：' + (byVerdict['多写者(two_writers)'].join(', ') || '（无）'));
  out.push('- 未实现字段：' + (byVerdict['未实现'].join(', ') || '（无）'));
  out.push('- 名字对不上（无独立字段）：' + (byVerdict['名字对不上（无独立字段）'].join(', ') || '（无）'));
  out.push('');
  out.push('## 未实现（4，与「名字对不上」分开）');
  out.push('');
  for (const [k, why] of UNIMPLEMENTED) out.push(`- \`${k}\`：${why}`);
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

  out.push('## 误报与口径（旧 8 条保留，新增 9–14）');
  out.push('');
  out.push('1. **写者键怎么定**：成员/计算成员/`.set()` 取赋值点左侧的接收者表达式（如 `st.reserve`、`b.readouts`）；对象字面量取最近的外层绑定名（本行及前 3 行的 `名字 = {` / `名字: {`），找不到就记 `<匿名字面量>`。写者键一律加**文件名 + 函数名/区段**前缀：不同文件、不同函数里的同名接收者算不同写者。');
  out.push('2. **同一函数内多处赋值**：键相同 → 算 1 个写者，不报多写者。只有同一字段出现 ≥2 个不同写者键才报 `two_writers`。');
  out.push('3. **不同文件同名字段但对象不同**：靠写者键里的文件名区分，不会被误合并成「单一写者」。');
  out.push('4. **`Object.assign`**：`Object.assign(t, { 字段: ... })` 里的属性会按「对象字面量」被扫到；但目标 `t` 没被解析，所以不会把 `t` 当成写者键。只报属性落点，不报合并目标。');
  out.push('5. **扫不到的写法**：解构赋值（`const { 字段 } = x` 是读不是写，不算）；`x[变量] = ...`（键是变量，静态无法确定）；`Reflect.set` / `Proxy` / `structuredClone` / JSON 反序列化；跨文件 re-export 的对象别名；运行期拼出来的字符串键；模板字符串键。这些一律不假装覆盖。');
  out.push('6. **「找不到写者」不等于没人写**：规格用的是概念字段名，代码里可能叫别的名字。本版用显式 `ALIASES` 逐条落地并照常扫描；没有别名证据的留「名字对不上（无独立字段）」，全仓 0 命中的 4 个归「未实现」。');
  out.push('7. **规格范围**：只取第 74–101 行（六、七两节）。第五节 67–73 行、第八节 107–113 行的字段不在本次范围。');
  out.push('8. **退出码**：恒为 0。本原型只输出证据，不拦截；把它变成门禁是后续 R 的事。');
  out.push('9. **分类（写者键的区分能力）**：每个命中点标 `运行时写入` / `测试夹具` / `初始化`。`*.test.mjs`、`test()`/`describe()`/`it()` 块内、`// ---- 测试 N` 区段、以及接收者来自 `fullReserve = glucoseNewState()` 这类新状态构造器夹具的，标 `测试夹具`；`newState()` / `newGlucose()` / `initial()` 内的库存初值标 `初始化`。');
  out.push('10. **夹具不计入写者**：`liverGlycogen` 的 `sim-body-day.mjs:1072`（满仓对照夹具）与 `sim-body-glucose.mjs:171`（`newState()` 初值）因此不再被当成运行时第二写者。');
  out.push('11. **初始化兜底**：某字段只有初始化写入、没有运行时写入时，初始化点作为唯一写者证据保留（如 `influx` 的 `sim-body-absorption.mjs:235`）；一旦有运行时写入，初始化点不再另算一个写者。');
  out.push('12. **读数投影归并**：同一文件 + 同一函数内已有成员写入时，同函数的对象字面量读数（如 `sim-body-glucose.mjs:258` 的 `liverGlycogen: newGly`）归并到该写者键，标注 `=读数投影`，不再单算写者。');
  out.push('13. **别名不豁免**：别名命中 ≥2 个运行时写者仍报 `two_writers`（如 `energyWrites`），不因「这是别名」而放行。');
  out.push('14. **可拦分级**（退出码仍恒 0）：`P0 可拦` = 单一字段出现 ≥2 个**运行时写入**写者；`P1 观察` = 别名命中多写者但其中含初始化/读数投影，或字段落在「名字对不上（无独立字段）」；`P2 提示` = 未实现字段、规格未给字段名的行。本版只分级不拦截。');
  out.push('');

  out.push('## 自测探针（非规格字段：`readouts` 验多写者，其余验单写者/别名；沿用原始写者键口径，既有断言不删改）');
  out.push('');
  for (const name of probeFields) {
    const sites = scanField(name);
    out.push(`探针 \`${name}\`：写者位置 ${siteText(sites)}；判定 ${verdict(sites)}。`);
  }
  out.push('');
  const probeOk = verdict(scanField(selfTestProbe)) === '多写者(two_writers)';
  out.push(probeOk
    ? `✔ 自测通过：已知多处赋值的探针 \`${selfTestProbe}\` 被报为多写者。`
    : `自测失败：探针 \`${selfTestProbe}\` 未被报为多写者。`);
  out.push('');
  out.push(`pass ${counts['单一写者'] + counts['多写者(two_writers)']} 个字段有写者证据；${counts['未实现']} 个未实现；${counts['名字对不上（无独立字段）']} 个名字对不上（无独立字段）；${counts['找不到写者']} 个残留找不到写者。`);

  process.stdout.write(out.join('\n') + '\n');
}

const spec = readSpecFields();
const extraProbes = [];
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--probe') {
    extraProbes.push(...(process.argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  }
}
// readouts 是已知多处赋值的量（day.mjs:285 初始化 + day.mjs:419 b.readouts），验多写者能被报出；
// influx/urge/bloating 是规格字段在代码里的别名，验单写者判定。
printReport(spec, ['readouts', 'influx', 'urge', 'bloating', ...extraProbes], 'readouts');
process.exitCode = 0;

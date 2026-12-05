#!/usr/bin/env node
// 提交闸门：给「主管」（CodeBuddy 一审）跑的机械核对脚本。
// 只做能脚本判定的事：改动范围、禁区、断言有没有被删/改弱、测试日志是否真跑过、有没有夹带。
// 它不判断「该不该改」——那是主代理二审的事。
//
// 用法：
//   node scripts/check-submission.mjs --task .tmp/task-x.md
//   node scripts/check-submission.mjs --allow "scripts/**,docs/**" [--base HEAD] [--log .tmp/test.log] [--json]
//
// 任务书里写一行 `ALLOW: scripts/a.mjs, docs/b.md` 即可，脚本会解析。
// 退出码 0 = 过闸，1 = 不过闸（主管不许签）。

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const opt = { allow: '', task: '', base: 'HEAD', log: '', json: false, ignore: [], peers: '' };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--json') { opt.json = true; continue; }
  if (!a.startsWith('--')) continue;
  const k = a.slice(2);
  if (!(k in opt)) throw new Error(`未知参数 --${k}`);
  // --ignore 可重复，逗号分隔；用来豁免同时段其他并行任务的产物
  if (k === 'ignore') { opt.ignore.push(...(args[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean)); continue; }
  opt[k] = args[++i] ?? '';
}

const GIT = ['-c', 'core.quotepath=false'];
const git = (...a) => execFileSync('git', [...GIT, ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function allowFromTask(p) {
  const text = readFileSync(p, 'utf8');
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*ALLOW\s*[:：]\s*(.+)$/.exec(line);
    if (m) out.push(...m[1].split(/[,，]/).map((s) => s.trim()).filter(Boolean));
  }
  return out;
}

function globToRe(g) {
  const src = g
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*')
    .replace(/\?/g, '[^/]');
  return new RegExp(`^${src}$`);
}

const allow = opt.task ? allowFromTask(opt.task) : [];
if (opt.allow) allow.push(...opt.allow.split(',').map((s) => s.trim()).filter(Boolean));

// --peers: 同时段并行的其他任务书，各自声明的 ALLOW 一律豁免（除本单自己的）
const peersIgnored = [];
if (opt.peers) {
  const self = opt.task ? resolve(opt.task) : '';
  let names = [];
  try {
    names = readdirSync(opt.peers).filter((f) => /^task-.*\.md$/.test(f)).sort();
  } catch (e) {
    problems.push(`--peers 目录读不了：${opt.peers}（${e.code || e.message}）`);
  }
  for (const f of names) {
    const p = join(opt.peers, f);
    if (self && resolve(p) === self) continue;
    for (const pat of allowFromTask(p)) {
      if (!allow.includes(pat)) { allow.push(pat); peersIgnored.push(pat); }
    }
  }
}
const allowRes = allow.map(globToRe);

const problems = [];
const warnings = [];

if (allow.length === 0) {
  problems.push('没有声明允许改动的范围（任务书里缺 ALLOW: 行，也没传 --allow）——不许签');
}

// 永远不该出现在提交里的路径，就算 ALLOW 写了也不放行
const FORBIDDEN = [
  [/^runtime\//, 'runtime/ 是运行时数据与密钥'],
  [/^vendor\//, 'vendor/ 是上游子模块'],
  [/^node_modules\//, 'node_modules'],
  [/^\.git\//, '.git'],
  [/(^|\/)\.env(\.|$)/, '环境变量文件'],
  [/\.(pem|key|p12|pfx)$/, '证书/私钥'],
  [/^characters\/[^/]+\/real\//, '真实角色资料'],
];

let tracked = [];
let untracked = [];
try {
  tracked = git('diff', '--name-only', opt.base).split('\n').filter(Boolean);
  untracked = git('ls-files', '--others', '--exclude-standard').split('\n').filter(Boolean);
} catch (err) {
  problems.push(`读不到 git 改动（base=${opt.base}）：${String(err.message).split('\n')[0]}`);
}

const files = [...new Set([...tracked, ...untracked])].map((p) => ({ path: p, isNew: untracked.includes(p) }));
const ignoreRes = opt.ignore.map(globToRe);
const exempt = [];

for (const f of files) {
  if (ignoreRes.some((re) => re.test(f.path))) { exempt.push(f.path); continue; }
  const hit = FORBIDDEN.find(([re]) => re.test(f.path));
  if (hit) problems.push(`禁区：${f.path} —— ${hit[1]}`);
  if (allowRes.length && !allowRes.some((re) => re.test(f.path))) {
    problems.push(`越界：${f.path} 不在任务书允许范围内`);
  }
}

// 断言被删/被改弱：只允许加，不允许删或软化
const ASSERT = /\bassert\.|\bexpect\s*\(/;
const touchedTests = [];
for (const f of files) {
  if (f.isNew) {
    if (/\.(test|spec)\.(mjs|js|ts|tsx)$/.test(f.path)) {
      warnings.push(`新增测试文件 ${f.path}：未跟踪状态读不到 diff，主管需贴文件内容核对断言`);
    }
    continue;
  }
  if (!/\.(test|spec)\.(mjs|js|ts|tsx)$/.test(f.path) && !/(^|\/)test\//.test(f.path)) continue;
  const d = git('diff', '--unified=0', opt.base, '--', f.path);
  const lines = d.split(/\r?\n/);
  const removed = lines.filter((l) => l.startsWith('-') && !l.startsWith('---'));
  const added = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++'));
  const removedAsserts = removed.filter((l) => ASSERT.test(l));
  const addedAsserts = added.filter((l) => ASSERT.test(l));
  if (removedAsserts.length) {
    problems.push(`删断言：${f.path} 删掉 ${removedAsserts.length} 行断言 —— ${removedAsserts[0].slice(1).trim().slice(0, 80)}`);
  } else if (removed.length && addedAsserts.length) {
    warnings.push(`${f.path}：改了 ${removed.length} 行、加了 ${addedAsserts.length} 行断言，主管需逐行确认不是软化既有断言`);
  }
  if (removed.length || added.length) touchedTests.push(f.path);
}

// 测试日志：必须能看到真的跑过且通过
if (opt.log) {
  if (!existsSync(opt.log)) {
    problems.push(`日志文件不存在：${opt.log}`);
  } else {
    const t = readFileSync(opt.log, 'utf8');
    if (/✖|not ok |# fail [1-9]/.test(t)) problems.push(`日志里有失败记录：${opt.log}`);
    if (!/✔|ok \d+|# pass [1-9]|pass \d+/.test(t)) warnings.push(`日志里看不到通过记录，确认不是空跑：${opt.log}`);
    if (/0 passing|# pass 0\b/.test(t)) problems.push(`日志显示 0 个通过：${opt.log}`);
  }
} else {
  warnings.push('没传 --log：主管必须附上测试原始输出，否则不算通过一审');
}

// 有没有自作主张产生提交
try {
  const head = git('rev-parse', 'HEAD').trim();
  const base = git('rev-parse', opt.base).trim();
  if (head !== base) warnings.push(`工作区 HEAD 已偏离 ${opt.base}（${base.slice(0, 7)} → ${head.slice(0, 7)}）：规则禁止 CodeBuddy 自己提交`);
} catch { /* base 解析失败时由上面的改动读取报错兜底 */ }

const report = { pass: problems.length === 0, allow, base: opt.base, files, exempt, problems, warnings, touchedTests };
if (opt.json) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
} else {
  const out = [];
  out.push(`# 提交闸门：${report.pass ? '通过' : '不通过'}`);
  out.push('');
  out.push(`- base: ${opt.base}`);
  out.push(`- 允许范围: ${allow.length ? allow.join(', ') : '（未声明）'}`);
  out.push(`- 改动文件: ${files.length} 个`);
  for (const f of files) out.push(`  - ${f.isNew ? '新增' : '改动'} ${f.path}`);
  if (peersIgnored.length) out.push(`- 已豁免（--peers，同时段其他任务书声明的产物）: ${peersIgnored.length} 个`);
  if (exempt.length) {
    out.push(`- 已豁免（--ignore，属于同时段其他任务）: ${exempt.length} 个`);
    for (const p of exempt) out.push(`  - ${p}`);
  }
  out.push('');
  out.push('## 阻断项');
  out.push(problems.length ? problems.map((p) => `- ${p}`).join('\n') : '- 无');
  out.push('');
  out.push('## 需人工确认');
  out.push(warnings.length ? warnings.map((p) => `- ${p}`).join('\n') : '- 无');
  process.stdout.write(out.join('\n') + '\n');
}
process.exitCode = report.pass ? 0 : 1;

// A13：一致性检查器的变异测试。
// 每个用例把 stage7 目录整体复制到临时目录，只改一处，再跑复制过去的检查器。
// 期望：基线退出 0；七个变异各退出 1；阳性对照（删 Claim 章节）退出 1。
//
// 运行：node --test docs/design/stage7/schemas/checker-mutations.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const stage7 = path.join(here, '..');

function runWith(mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's7-check-'));
  fs.cpSync(stage7, dir, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}examples`) && !src.includes(`${path.sep}negatives`)
      && !src.includes('protocol-tests') && !src.includes('node_modules'),
  });
  const api = {
    read: (rel) => fs.readFileSync(path.join(dir, rel), 'utf8'),
    write: (rel, text) => fs.writeFileSync(path.join(dir, rel), text),
    json: (rel) => JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8')),
    writeJson: (rel, obj) => fs.writeFileSync(path.join(dir, rel), JSON.stringify(obj, null, 2)),
    // 按 Markdown 二级标题切出某一节，回调改完再写回
    editSection(rel, titleRe, fn) {
      const text = api.read(rel);
      const m = text.match(new RegExp(`^## ${titleRe}[^\\n]*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm'));
      if (!m) throw new Error(`section not found: ${titleRe} in ${rel}`);
      const replaced = fn(m[1]);
      api.write(rel, text.slice(0, m.index) + text.slice(m.index).replace(m[1], replaced));
    },
  };
  mutate(api);
  const r = spawnSync(process.execPath, [path.join(dir, 'schemas', 'consistency-check.mjs')], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
}

test('基线：未变异时退出 0', () => {
  const r = runWith(() => {});
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('阳性对照：删掉 Claim 章节标题', () => {
  const r = runWith((f) => {
    f.write('state-transitions.md', f.read('state-transitions.md').replace(/^## \d+\. claim.*$/m, '## claim（改坏了）'));
  });
  assert.equal(r.status, 1, r.stdout);
});

test('变异 1：只移除一条 oneOf 分支，定义保留', () => {
  const r = runWith((f) => {
    const s = f.json('schemas/records.schema.json');
    s.oneOf = s.oneOf.filter((b) => !b.$ref?.includes('/claim'));
    f.writeJson('schemas/records.schema.json', s);
  });
  assert.equal(r.status, 1, r.stdout);
});

test('变异 2：删除授权定义的 grant_epoch 及必填项', () => {
  const r = runWith((f) => {
    const s = f.json('schemas/records.schema.json');
    delete s.definitions.authorization.properties.grant_epoch;
    s.definitions.authorization.required = s.definitions.authorization.required.filter((x) => x !== 'grant_epoch');
    f.writeJson('schemas/records.schema.json', s);
  });
  assert.equal(r.status, 1, r.stdout);
});

test('变异 3：清空架构文件', () => {
  const r = runWith((f) => f.write('architecture.md', ''));
  assert.equal(r.status, 1, r.stdout);
});

test('变异 4：external_action 从 M8 移到 M7', () => {
  const r = runWith((f) => {
    f.editSection('module-specifications.md', 'M8', (sec) => sec.replace(/external_action/g, '外部动作'));
    f.editSection('module-specifications.md', 'M7', (sec) => sec + '\n- 拥有记录：`external_action`\n');
  });
  assert.equal(r.status, 1, r.stdout);
});

test('变异 5：删除任务续租迁移行', () => {
  const r = runWith((f) => {
    f.editSection('state-transitions.md', '\\d+\\. task', (sec) =>
      sec.split(/\r?\n/).filter((l) => !/`leased`\s*\|\s*`leased`/.test(l)).join('\n'));
  });
  assert.equal(r.status, 1, r.stdout);
});

test('变异 6：KINDS 中 Claim 的 status 改成 state', () => {
  const r = runWith((f) => {
    f.write('schemas/KINDS.md', f.read('schemas/KINDS.md').replace(/(\|\s*claim\s*\|\s*是\s*\|\s*)`status`/, '$1`state`'));
  });
  assert.equal(r.status, 1, r.stdout);
});

test('变异 7：授权节的 op=state 改成 op=update', () => {
  const r = runWith((f) => {
    f.editSection('state-transitions.md', '\\d+\\. authorization', (sec) => sec.replace(/op=state/g, 'op=update'));
  });
  assert.equal(r.status, 1, r.stdout);
});

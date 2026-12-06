import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runBodyScenario } from './sim-body-scenario.mjs';
import { advance as reproAdvance, initial as reproInitial } from './sim-body-reproductive.mjs';

const start = { id: 'walk', kind: '活动', at: 4, second: 20, phase: '开始', action: '走路', intensity: 1 };
const stop = { id: 'stop', kind: '活动', at: 5, second: 10, phase: '停止', action: '走路' };
const drink = { id: 'water', kind: '饮水', at: 2, second: 15, water: 120 };
const fixture = { mode: 'synthetic', untilMinute: 7, sampleMinutes: [2, 3, 4, 5, 6, 7],
  facts: [start, drink, stop] };

test('external input drives actual state without future leakage', () => {
  const result = runBodyScenario(fixture);
  assert.equal(result.production, false);
  assert.deepEqual(result.samples.map(s => s.minute), fixture.sampleMinutes);
  assert.deepEqual(result.samples.map(s => s.water.drunkMl), [0, 120, 120, 120, 120, 120]);
  assert.equal(result.samples[2].movementDose, 0);
  assert.ok(Math.abs(result.samples.at(-1).movementDose - 50 / 60) < 1e-9);
  assert.deepEqual(Object.keys(result.samples.at(-1).systems), ['神经','内分泌','循环','呼吸','消化','泌尿','免疫','运动','生殖']);
  assert.equal(result.samples.some(s => 'facts' in s), false);
});

test('same timed events out of order and duplicate deliveries preserve outputs', () => {
  const result = runBodyScenario(fixture);
  const shuffled = runBodyScenario({ ...fixture, facts: [stop, drink, start, start] });
  assert.deepEqual(shuffled, result);
  assert.throws(() => runBodyScenario({ ...fixture, facts: [...fixture.facts, { ...drink, water: 500 }] }), /同 ID 冲突/);
});

test('bad time or event fails explicitly instead of guessing facts', () => {
  assert.throws(() => runBodyScenario({ ...fixture, mode: 'live' }), /synthetic/);
  assert.throws(() => runBodyScenario({ ...fixture, facts: [{ ...drink, second: 60 }] }), /second/);
  assert.throws(() => runBodyScenario({ ...fixture, facts: [{ ...drink, water: -1 }] }), /water/);
  assert.throws(() => runBodyScenario({ ...fixture, facts: [{ ...drink, kind: '猜测喝水' }] }), /kind/);
  assert.throws(() => runBodyScenario({ ...fixture, sampleMinutes: [20] }), /sampleMinutes/);
});

test('local observations preserve unknown versus computed, without feeding the water ledger', () => {
  const localFacts = [
    { id: 'wet-hand', kind: '确认局部水接触', at: 4, second: 15, region: '左手', wetness: 50, drySmoothness: 20, wetSmoothness: 60 },
    { id: 'dry-hand', kind: '确认局部擦干', at: 5, second: 15, region: '左手' },
  ];
  const result = runBodyScenario({ ...fixture, facts: localFacts });
  assert.equal(result.samples[2].localSensation.handSmoothness.左手, null);
  assert.equal(result.samples[3].localSensation.handSmoothness.左手, 40);
  assert.equal(result.samples[4].localSensation.handSmoothness.左手, null);
  assert.equal(result.samples.at(-1).water.drunkMl, 0);
  assert.throws(() => runBodyScenario({ ...fixture, facts: [{ ...localFacts[0], wetness: 101 }] }), /wetness/);
});

test('external replay uses confirmed facts and safely replaces only affected sampled history', () => {
  const original = { ...fixture, facts: [start, stop] };
  const trusted = runBodyScenario(fixture);
  const result = runBodyScenario({ ...original, replay: { checkpointMinute: 2, lateFacts: [drink, drink] } });
  assert.equal(result.replay.status, 'published');
  assert.equal(result.replay.checkpointMinute, 2);
  assert.equal(result.replay.previousVersion, 0);
  assert.equal(result.replay.version, 1);
  assert.deepEqual(result.replay.previousSamples, runBodyScenario(original).samples);
  assert.deepEqual(result.samples, trusted.samples);
  assert.deepEqual(result.replay.changedSampleMinutes, [3, 4, 5, 6, 7]);
});

test('duplicates and unsafe checkpoints do not replace the original publication', () => {
  const original = runBodyScenario(fixture);
  const duplicate = runBodyScenario({ ...fixture, replay: { checkpointMinute: 2, lateFacts: [drink] } });
  assert.equal(duplicate.replay.status, 'duplicate');
  assert.equal(duplicate.replay.version, 0);
  assert.deepEqual(duplicate.samples, original.samples);
  const blocked = runBodyScenario({ ...fixture, facts: [start, stop], replay: { checkpointMinute: 3, lateFacts: [drink] } });
  assert.equal(blocked.replay.status, 'needs_checkpoint');
  assert.deepEqual(blocked.replay.pendingFactIds, ['water']);
  assert.deepEqual(blocked.samples, blocked.replay.previousSamples);
  assert.throws(() => runBodyScenario({ ...fixture, replay: { checkpointMinute: 2, lateFacts: [{ ...drink, water: 300 }] } }), /同 ID 冲突/);
});

test('replay compares old and corrected sleep without letting a message confirm waking', () => {
  const sleep = { id: 'sleep', kind: '确认入睡', at: 1 };
  const msg = { id: 'message', kind: '消息', at: 241, second: 5 };
  const wake = { id: 'wake', kind: '确认醒来', at: 241, second: 30 };
  const r = runBodyScenario({ mode: 'synthetic', untilMinute: 243, sampleMinutes: [241,242,243],
    facts: [sleep,msg], replay: { checkpointMinute: 240, lateFacts: [wake] } });
  assert.equal(r.replay.previousSamples[2].asleep, true);
  assert.equal(r.samples[0].asleep, true);
  assert.equal(r.samples[1].asleep, false);
  assert.ok(r.samples[1].appearance.eyePuffiness > 0);
});

test('CLI returns valid JSON with no built-in regression log on stdout', () => {
  const cli = fileURLToPath(new URL('./sim-body-scenario.mjs', import.meta.url));
  const json = fileURLToPath(new URL('./sim-body-scenario.example.json', import.meta.url));
  const r = spawnSync(process.execPath, [cli, json], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.production, false);
  assert.ok(data.samples.at(-1).water.drunkMl > 0);
});

function inJournal(t) {
  const dir = mkdtempSync(join(tmpdir(), 'body-scenario-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = name => join(dir, name + '.json');
  const write = (name, value) => writeFileSync(path(name), JSON.stringify(value));
  const cli = fileURLToPath(new URL('./sim-body-scenario.mjs', import.meta.url));
  const run = (command, ...names) => spawnSync(process.execPath, [cli, command, ...names.map(path)], { encoding: 'utf8' });
  const json = (...args) => { const r = run(...args); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
  const bytes = name => readFileSync(path(name), 'utf8');
  return { write, run, json, bytes, path };
}

test('CLI across separate processes keeps old and deferred facts, then publishes twice in order', (t) => {
  const { write, json, bytes } = inJournal(t);
  const initial = { ...fixture, facts: [start, stop] };
  write('scenario', initial);
  const base = json('--save', 'scenario', 'v0');
  assert.deepEqual(json('--read', 'v0'), base);
  const originalBytes = bytes('v0');
  write('too-late', { checkpointMinute: 3, lateFacts: [drink] });
  const blocked = json('--correct', 'v0', 'too-late', 'deferred');
  assert.equal(blocked.replay.status, 'needs_checkpoint');
  assert.equal(blocked.version, 0);
  assert.deepEqual(blocked.pendingFactIds, ['water']);
  assert.deepEqual(blocked.samples, base.samples);
  assert.deepEqual(json('--read', 'deferred').pendingFactIds, ['water']);

  write('retry', { checkpointMinute: 2, lateFacts: [] });
  const corrected = json('--correct', 'deferred', 'retry', 'v1');
  assert.equal(corrected.version, 1);
  assert.deepEqual(corrected.pendingFactIds, []);
  assert.deepEqual(corrected.samples, runBodyScenario(fixture).samples);
  const extra = { ...drink, id: 'extra-water', at: 5, water: 70 };
  write('extra', { checkpointMinute: 5, lateFacts: [extra, extra] });
  const second = json('--correct', 'v1', 'extra', 'v2');
  assert.equal(second.replay.previousVersion, 1);
  assert.equal(second.version, 2);
  assert.deepEqual(second.samples, runBodyScenario({ ...fixture, facts: [...fixture.facts, extra] }).samples);
  assert.deepEqual(json('--read', 'v2').samples, second.samples);

  const resent = json('--correct', 'v2', 'extra', 'duplicate');
  assert.equal(resent.replay.status, 'duplicate');
  assert.equal(resent.version, 2);
  assert.equal(bytes('v0'), originalBytes);
});

test('CLI refuses overwrites, conflicting facts and broken journals without touching the old file', (t) => {
  const { write, run, json, bytes, path } = inJournal(t);
  write('scenario', fixture);
  json('--save', 'scenario', 'v0');
  const original = bytes('v0');
  write('duplicate', { checkpointMinute: 0, lateFacts: [drink] });
  assert.notEqual(run('--correct', 'v0', 'duplicate', 'v0').status, 0);
  assert.notEqual(run('--save', 'scenario', 'v0').status, 0);

  write('conflict', { checkpointMinute: 0, lateFacts: [{ ...drink, water: 190 }] });
  const conflict = run('--correct', 'v0', 'conflict', 'unexpected');
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /同 ID 冲突/);
  assert.equal(existsSync(path('unexpected')), false);

  const corrupted = JSON.parse(original);
  corrupted.state.version = 9;
  write('corrupted', corrupted);
  const rejected = run('--read', 'corrupted');
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /checksum/);
  assert.equal(bytes('v0'), original);
});

// 旧版痛经投影夹具：独立按生殖日界链重建（首午夜前历史初始痛 0，午夜显式 0 供血）。
function legacyPainAt(minute) {
  if (minute < 1440) return 0;
  let state = reproInitial(0, -1);
  let pain = 0;
  for (let t = 1440; t <= minute; t += 1440) {
    state = reproAdvance(state, t * 60000, { genital_blood_flow: 0 });
    pain = state.dysmenorrheaPain;
  }
  return pain;
}

function legacyJournal(scenario, mutate) {
  const samples = runBodyScenario(scenario).samples.map(row => ({
    ...row,
    systems: { ...row.systems, 生殖: { ...row.systems['生殖'], pain: legacyPainAt(row.minute) } },
  }));
  if (mutate) mutate(samples);
  const state = {
    scenario: { mode: 'synthetic', untilMinute: scenario.untilMinute,
      sampleMinutes: scenario.sampleMinutes, facts: scenario.facts },
    samples, version: 0, pending: [],
  };
  return { format: 'body-scenario-synthetic/v1', state,
    checksum: createHash('sha256').update(JSON.stringify(state)).digest('hex') };
}

test('legacy journal: strict compatibility, deferred checkpoint, atomic republication', (t) => {
  const { write, json, bytes } = inJournal(t);
  const scenario = { mode: 'synthetic', untilMinute: 1920,
    sampleMinutes: [120, 1439, 1440, 1500, 1920], facts: [] };
  const legacy = legacyJournal(scenario);
  const oldSamples = legacy.state.samples;
  // 跨多日：首午夜前历史 0，午夜后经期 100；新版全部转为未知。
  assert.deepEqual(oldSamples.map(s => s.systems['生殖'].pain), [0, 0, 100, 100, 100]);
  write('old', legacy);
  assert.deepEqual(json('--read', 'old').samples, oldSamples);
  const oldBytes = bytes('old');

  const lateDrink = { id: 'late-water', kind: '饮水', at: 3, water: 120 };
  // 过晚检查点：迟到事实已过生效分钟，不能换版，保留旧 samples 并按原规则待校正。
  write('too-late', { checkpointMinute: 1500, lateFacts: [lateDrink] });
  const blocked = json('--correct', 'old', 'too-late', 'deferred');
  assert.equal(blocked.replay.status, 'needs_checkpoint');
  assert.equal(blocked.version, 0);
  assert.deepEqual(blocked.samples, oldSamples);
  assert.deepEqual(blocked.pendingFactIds, ['late-water']);
  assert.equal(bytes('old'), oldBytes);

  // 独立进程重启后读到待校正状态，用更早检查点原子发布一个新版；重复投递不额外入账。
  assert.deepEqual(json('--read', 'deferred').samples, oldSamples);
  write('retry', { checkpointMinute: 2, lateFacts: [lateDrink, lateDrink] });
  const corrected = json('--correct', 'deferred', 'retry', 'v1');
  assert.equal(corrected.replay.status, 'published');
  assert.equal(corrected.replay.previousVersion, 0);
  assert.equal(corrected.version, 1);
  assert.deepEqual(corrected.replay.previousSamples, oldSamples);
  assert.deepEqual(corrected.replay.changedSampleMinutes, [120, 1439, 1440, 1500, 1920]);
  // 新版全部日内范围使用未知，不把旧数字与新 null 混用。
  assert.deepEqual(corrected.samples.map(s => s.systems['生殖'].pain), [null, null, null, null, null]);
  assert.deepEqual(corrected.samples.map(s => s.water.drunkMl), [120, 120, 120, 120, 120]);
  assert.deepEqual(json('--read', 'v1').samples, corrected.samples);
  const v1Bytes = bytes('v1');
  assert.equal(bytes('old'), oldBytes);

  // 重复投递同一更正：不静默换版，饮水量不重复入账。
  const resent = json('--correct', 'v1', 'retry', 'duplicate');
  assert.equal(resent.replay.status, 'duplicate');
  assert.equal(resent.version, 1);
  assert.deepEqual(resent.samples, corrected.samples);
  assert.deepEqual(resent.samples.map(s => s.water.drunkMl), [120, 120, 120, 120, 120]);
  assert.equal(bytes('v1'), v1Bytes);
  assert.equal(bytes('old'), oldBytes);
});

test('legacy compatibility rejects arbitrary numbers and partial new/old mixing', (t) => {
  const { write, run, bytes } = inJournal(t);
  const scenario = { mode: 'synthetic', untilMinute: 1920,
    sampleMinutes: [120, 1440, 1500], facts: [{ id: 'known', kind: '消息', at: 2, second: 0 }] };
  for (const [name, mutate] of [
    ['arbitrary', s => { s[1].systems['生殖'].pain = 42; }],
    ['mixed', s => { s[2].systems['生殖'].pain = null; }],
  ]) {
    write(name, legacyJournal(scenario, mutate));
    const before = bytes(name);
    write('correction', { checkpointMinute: 1, lateFacts: [{ id: 'msg', kind: '消息', at: 3 }] });
    const out = run('--correct', name, 'correction', 'published-' + name);
    assert.notEqual(out.status, 0, name + ' 必须被拒绝');
    assert.match(out.stderr, /differs from the current simulator/);
    write('duplicate', { checkpointMinute: 1, lateFacts: scenario.facts });
    const duplicate = run('--correct', name, 'duplicate', 'duplicate-' + name);
    assert.notEqual(duplicate.status, 0, name + ' 重复投递也须校验原发布');
    assert.match(duplicate.stderr, /differs from the current simulator/);
    assert.equal(bytes(name), before);
  }
});

// ---------- 发布幂等：回执前崩溃、换路径重试只读原发布 ----------
// 三条迟到事实：迟到停走、复走、饮水。全部落在检查点之后。
const lateStop = { id: 'late-stop', kind: '活动', at: 3, phase: '停止', action: '走路' };
const lateWalk = { id: 'late-walk', kind: '活动', at: 4, phase: '开始', action: '走路', intensity: 1 };
const lateDrink = { id: 'late-drink', kind: '饮水', at: 2, water: 120 };
const walkBase = { mode: 'synthetic', untilMinute: 6, sampleMinutes: [1, 2, 3, 4, 5, 6],
  facts: [{ id: 'walk-start', kind: '活动', at: 1, phase: '开始', action: '走路', intensity: 1 }] };
const batch = { checkpointMinute: 1, lateFacts: [lateStop, lateWalk, lateDrink] };

// 临时脚本副本：把相对 import 改写成绝对 file URL，再按注入点改动；业务文件本身不动。
function copiedCli(transform) {
  const url = new URL('./sim-body-scenario.mjs', import.meta.url);
  let source = readFileSync(fileURLToPath(url), 'utf8');
  source = source.replace(/from '\.\/([^']+\.mjs)'/g, (_, name) =>
    `from '${pathToFileURL(fileURLToPath(new URL('./' + name, url))).href}'`);
  const result = transform(source);
  assert.notEqual(result, source, 'CLI 注入未命中，业务代码结构可能已变');
  return result;
}
const injectAfterPublish = source => {
  const needle = "process.stdout.write(JSON.stringify(main(process.argv.slice(2)), null, 2) + '\\n');";
  assert.ok(source.includes(needle), '缺少回执注入点');
  return source.replace(needle,
    "const __receipt = main(process.argv.slice(2)); process.exit(0); process.stdout.write(JSON.stringify(__receipt, null, 2) + '\\n');");
};
const injectBeforePublish = source => {
  const lf = source.replace(/\r\n/g, '\n');
  const needle = '      record = value;\n      try {\n        saveJournal(args[3], current.next);';
  assert.ok(lf.includes(needle), '缺少发布注入点');
  return lf.replace(needle,
    '      record = value;\n      try {\n        process.exit(0);\n        saveJournal(args[3], current.next);');
};

test('receipt crash then retry on another path reads the original publication, never writes a second target', (t) => {
  const { write, run, json, bytes, path } = inJournal(t);
  write('scenario', walkBase);
  const base = json('--save', 'scenario', 'v0');
  write('batch', batch);
  const dir = dirname(path('v0'));
  const crashCli = join(dir, 'crash-cli.mjs');
  writeFileSync(crashCli, copiedCli(injectAfterPublish));

  // 真实子进程：发布完成、回执之前退出。
  const crashed = spawnSync(process.execPath,
    [crashCli, '--correct', path('v0'), path('batch'), path('v1')], { encoding: 'utf8' });
  assert.equal(crashed.status, 0, crashed.stderr);
  assert.equal(crashed.stdout.trim(), '');
  assert.ok(existsSync(path('v1')), '崩溃前原目标必须已发布');
  assert.deepEqual(json('--read', 'v0'), base, '旧版仍可读且未变');
  const original = json('--read', 'v1');
  assert.equal(original.version, 1);
  assert.equal(original.samples.at(-1).water.drunkMl, 120, '新版账本含迟到饮水');
  const v1Bytes = bytes('v1');
  const records = readdirSync(join(dir, '.body-corrections'));
  assert.equal(records.length, 1, '源快照同目录只留一份发布记录');

  // 换目标路径重试：只读原发布，不写第二份。
  const readOnlyCli = join(dir, 'read-only-retry.mjs');
  writeFileSync(readOnlyCli, copiedCli(source => source.replace('const build = (checkpoint) => {',
    'const build = (checkpoint) => { throw new Error("retry unexpectedly recalculated");')));
  const retried = spawnSync(process.execPath,
    [readOnlyCli, '--correct', path('v0'), path('batch'), path('v1-alt')], { encoding: 'utf8' });
  assert.equal(retried.status, 0, retried.stderr);
  const retry = JSON.parse(retried.stdout);
  assert.equal(retry.replay.status, 'published');
  assert.equal(retry.alreadyPublished, true);
  assert.equal(retry.publishedPath, path('v1'));
  assert.equal(existsSync(path('v1-alt')), false, '重试路径不得生成新目标');
  assert.equal(bytes('v1'), v1Bytes, '原发布字节不变');
  assert.equal(retry.version, original.version);
  assert.deepEqual(retry.samples, original.samples);
  assert.deepEqual(retry.replay.previousSamples, base.samples);
  assert.deepEqual(json('--read', 'v1').samples, retry.samples, '新旧两版仍可读');
  assert.deepEqual(json('--read', 'v0'), base);

  // 重复、乱序重投：同摘要、同落盘顺序，仍只读原发布。
  write('shuffled', { checkpointMinute: 5, lateFacts: [lateDrink, lateWalk, lateStop, lateDrink, lateStop] });
  const shuffled = json('--correct', 'v0', 'shuffled', 'v1-shuffled');
  assert.equal(shuffled.replay.status, 'published');
  assert.equal(shuffled.alreadyPublished, true);
  assert.equal(shuffled.publishedPath, path('v1'));
  assert.equal(existsSync(path('v1-shuffled')), false);
  assert.deepEqual(shuffled.samples, original.samples);
  assert.deepEqual(shuffled.replay.changedSampleMinutes, retry.replay.changedSampleMinutes);
  assert.equal(bytes('v1'), v1Bytes);

  // 无关文件不得被占作目标。
  write('unrelated', { checkpointMinute: 0, lateFacts: [] });
  write('v0-bytes', base);
  const blocked = run('--correct', 'v0', 'unrelated', 'v0');
  assert.notEqual(blocked.status, 0);
  assert.equal(bytes('v1'), v1Bytes);
});

test('record crash before publication replays the original path even when retry chooses another target', (t) => {
  const { write, json, bytes, path } = inJournal(t);
  write('scenario', walkBase);
  const base = json('--save', 'scenario', 'v0');
  write('batch', batch);
  const dir = dirname(path('v0'));
  const crashCli = join(dir, 'crash-cli.mjs');
  writeFileSync(crashCli, copiedCli(injectBeforePublish));

  const crashed = spawnSync(process.execPath,
    [crashCli, '--correct', path('v0'), path('batch'), path('v1')], { encoding: 'utf8' });
  assert.equal(crashed.status, 0, crashed.stderr);
  assert.equal(existsSync(path('v1')), false, '发布前退出不得留下目标');
  assert.deepEqual(json('--read', 'v0'), base);
  assert.equal(readdirSync(join(dir, '.body-corrections')).length, 1, '记录已先落盘');

  const resumed = json('--correct', 'v0', 'batch', 'v1-recover');
  assert.equal(resumed.replay.status, 'published');
  assert.equal(resumed.publishedPath, path('v1'));
  assert.equal(existsSync(path('v1-recover')), false, '恢复必须沿用原路径');
  assert.ok(existsSync(path('v1')));
  const published = json('--read', 'v1');
  assert.equal(published.version, 1);
  assert.equal(published.samples.at(-1).water.drunkMl, 120);
  assert.deepEqual(resumed.samples, published.samples);
  assert.deepEqual(json('--read', 'v0'), base);
});

test('damaged record or mismatched original publication is refused without a second target', (t) => {
  const { write, run, json, bytes, path } = inJournal(t);
  write('scenario', walkBase);
  json('--save', 'scenario', 'v0');
  write('batch', batch);
  const first = json('--correct', 'v0', 'batch', 'v1');
  assert.equal(first.replay.status, 'published');
  const v1Bytes = bytes('v1');
  const dir = join(dirname(path('v0')), '.body-corrections');
  const record = join(dir, readdirSync(dir)[0]);
  const recordBytes = readFileSync(record, 'utf8');

  writeFileSync(record, '{ not json');
  const badRecord = run('--correct', 'v0', 'batch', 'v1-broken');
  assert.notEqual(badRecord.status, 0);
  assert.equal(existsSync(path('v1-broken')), false);
  assert.equal(bytes('v1'), v1Bytes);

  writeFileSync(record, JSON.stringify({ format: 'body-scenario-correction/v1', key: 'x' }));
  const wrongRecord = run('--correct', 'v0', 'batch', 'v1-broken');
  assert.notEqual(wrongRecord.status, 0);
  assert.equal(existsSync(path('v1-broken')), false);

  // 原发布被篡改：记录完好也必须安全拒绝，不另起炉灶。
  writeFileSync(record, recordBytes);
  const tampered = JSON.parse(v1Bytes);
  tampered.state.version = 9;
  writeFileSync(path('v1'), JSON.stringify(tampered));
  const badTarget = run('--correct', 'v0', 'batch', 'v1-broken');
  assert.notEqual(badTarget.status, 0);
  assert.match(badTarget.stderr, /checksum|原始发布与记录不符|correction record/);
  assert.equal(existsSync(path('v1-broken')), false);
});

// ---------- 认领既有发布：发布记录功能加入前的 v1 ----------
// 独立子进程复刻旧版 CLI：按投递序追加事实、完全不写发布记录。
function preRecordCliText() {
  return copiedCli(source => {
    const lf = source.replace(/\r\n/g, '\n');
    const sortNeedle = 'const facts = normalizedIncoming(incoming);';
    assert.ok(lf.includes(sortNeedle), '缺少事实规范化注入点');
    let next = lf.replace(sortNeedle, 'const facts = [...incoming.values()];');
    const strip = /      mkdirSync\(correctionDir\(args\[1\]\), \{ recursive: true \}\);[\s\S]*?(?=      try \{\n        saveJournal\(args\[3\], current\.next\);)/;
    assert.match(next, strip, '缺少旧版记录剥离注入点');
    next = next.replace(strip, '');
    assert.notEqual(next, lf, '旧版 CLI 注入未命中');
    return next;
  });
}

test('--adopt claims a pre-record v1, leaves bytes untouched, and --correct only reads it', (t) => {
  const { write, run, json, bytes, path } = inJournal(t);
  const dir = dirname(path('v0'));
  const oldCli = join(dir, 'pre-record-cli.mjs');
  writeFileSync(oldCli, preRecordCliText());

  write('scenario', walkBase);
  const base = json('--save', 'scenario', 'v0');
  write('batch', batch);
  // 旧版进程发布 v1：按投递序追加，无发布记录。
  const old = spawnSync(process.execPath,
    [oldCli, '--correct', path('v0'), path('batch'), path('v1')], { encoding: 'utf8' });
  assert.equal(old.status, 0, old.stderr);
  assert.equal(existsSync(join(dir, '.body-corrections')), false, '旧版不得留下发布记录');
  const v1Bytes = bytes('v1');
  const v1State = JSON.parse(v1Bytes).state;
  assert.deepEqual(v1State.scenario.facts.map(f => f.id),
    ['walk-start', 'late-stop', 'late-walk', 'late-drink'], '旧追加顺序须保留');
  const allWalk = { ...walkBase, facts: [walkBase.facts[0], lateStop, lateWalk, lateDrink] };
  const expectedSamples = runBodyScenario(allWalk).samples;
  assert.deepEqual(v1State.samples, expectedSamples);

  // --adopt 只写记录，原文件逐字不变。
  const adopted = json('--adopt', 'v0', 'batch', 'v1');
  assert.equal(adopted.alreadyPublished, true);
  assert.equal(adopted.publishedPath, path('v1'));
  assert.equal(adopted.version, 1);
  assert.deepEqual(adopted.samples, expectedSamples);
  assert.equal(bytes('v1'), v1Bytes, '原发布字节不变');
  const recordDir = join(dir, '.body-corrections');
  const recordFiles = readdirSync(recordDir);
  assert.equal(recordFiles.length, 1);
  const record = JSON.parse(readFileSync(join(recordDir, recordFiles[0]), 'utf8'));
  assert.equal(record.adopted, true);
  assert.equal(record.originalPath, path('v1'));
  assert.equal(record.expectedStateDigest,
    createHash('sha256').update(JSON.stringify(v1State)).digest('hex'), '记录锚定旧落盘顺序的实际 state');

  // 换路径 --correct 只读原发布，不另起炉灶。
  const retried = json('--correct', 'v0', 'batch', 'v1-alt');
  assert.equal(retried.alreadyPublished, true);
  assert.equal(retried.publishedPath, path('v1'));
  assert.equal(existsSync(path('v1-alt')), false);
  assert.equal(bytes('v1'), v1Bytes);
  assert.equal(retried.version, 1);
  assert.deepEqual(retried.samples, expectedSamples);
  assert.deepEqual(retried.replay.previousSamples, base.samples);
  assert.deepEqual(retried.samples.map(s => s.water.drunkMl), [0, 120, 120, 120, 120, 120]);
  assert.deepEqual(retried.replay.changedSampleMinutes, adopted.replay.changedSampleMinutes);
  assert.deepEqual(json('--read', 'v0'), base);

  // 重复认领同一文件保持幂等。
  const again = json('--adopt', 'v0', 'batch', 'v1');
  assert.equal(again.alreadyPublished, true);
  assert.equal(again.publishedPath, path('v1'));
  assert.equal(bytes('v1'), v1Bytes);

  // 认领后历史文件移走：明确报错，不按新规则重造原件。
  rmSync(path('v1'));
  const missing = run('--correct', 'v0', 'batch', 'v1-rebuild');
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /已不存在/);
  assert.equal(existsSync(path('v1')), false, '不得补写历史原件');
  assert.equal(existsSync(path('v1-rebuild')), false);
});

test('--adopt refuses wrong facts, samples, checksum and rebinding without writing anything', (t) => {
  const { write, run, json, bytes, path } = inJournal(t);
  const dir = dirname(path('v0'));
  const oldCli = join(dir, 'pre-record-cli.mjs');
  writeFileSync(oldCli, preRecordCliText());
  write('scenario', walkBase);
  const base = json('--save', 'scenario', 'v0');
  write('batch', batch);
  const old = spawnSync(process.execPath,
    [oldCli, '--correct', path('v0'), path('batch'), path('v1')], { encoding: 'utf8' });
  assert.equal(old.status, 0, old.stderr);
  const v1Bytes = bytes('v1');
  const recordDir = join(dir, '.body-corrections');

  // 没提供原文件：直接拒绝。
  const noFile = run('--adopt', 'v0', 'batch', 'never-published');
  assert.notEqual(noFile.status, 0);
  assert.match(noFile.stderr, /ENOENT/);
  assert.equal(existsSync(recordDir), false);

  // 错事实：饮水量不符。
  write('wrong-fact', { checkpointMinute: 1,
    lateFacts: [lateStop, lateWalk, { ...lateDrink, water: 90 }] });
  const wrongFact = run('--adopt', 'v0', 'wrong-fact', 'v1');
  assert.notEqual(wrongFact.status, 0);
  assert.match(wrongFact.stderr, /候选事实全集不符/);
  assert.equal(bytes('v1'), v1Bytes);
  assert.equal(existsSync(recordDir), false, '拒绝时不得写记录');

  // 坏 checksum。
  const tampered = JSON.parse(v1Bytes);
  tampered.state.version = 9;
  write('bad-checksum', tampered);
  const badChecksum = run('--adopt', 'v0', 'batch', 'bad-checksum');
  assert.notEqual(badChecksum.status, 0);
  assert.match(badChecksum.stderr, /checksum/);
  assert.equal(existsSync(recordDir), false);

  // 采样不符但校验和正确。
  const wrongSamples = JSON.parse(v1Bytes);
  wrongSamples.state.samples[0].water.drunkMl = 999;
  wrongSamples.checksum = createHash('sha256').update(JSON.stringify(wrongSamples.state)).digest('hex');
  write('wrong-samples', wrongSamples);
  const badSamples = run('--adopt', 'v0', 'batch', 'wrong-samples');
  assert.notEqual(badSamples.status, 0);
  assert.match(badSamples.stderr, /候选采样与当前模拟不符/);
  assert.equal(existsSync(recordDir), false);

  // 成功认领后不能改绑另一份副本。
  json('--adopt', 'v0', 'batch', 'v1');
  writeFileSync(path('v1-copy'), v1Bytes);
  const rebound = run('--adopt', 'v0', 'batch', 'v1-copy');
  assert.notEqual(rebound.status, 0);
  assert.match(rebound.stderr, /不能改绑/);
  assert.equal(bytes('v1'), v1Bytes);
  assert.equal(readdirSync(recordDir).length, 1);
});

test('--adopt tolerates only the exact historical dysmenorrhea projection', (t) => {
  const { write, run, json, path } = inJournal(t);
  const scenario = { mode: 'synthetic', untilMinute: 1920,
    sampleMinutes: [120, 1439, 1440, 1500, 1920], facts: [] };
  write('old', legacyJournal(scenario));
  const late = { id: 'late-water', kind: '饮水', at: 150, second: 0, water: 120 };
  write('correction', { checkpointMinute: 2, lateFacts: [late] });
  const replayed = runBodyScenario({ ...scenario, replay: { checkpointMinute: 2, lateFacts: [late] } });
  assert.equal(replayed.replay.status, 'published');
  const historical = state => ({ format: 'body-scenario-synthetic/v1', state,
    checksum: createHash('sha256').update(JSON.stringify(state)).digest('hex') });
  const oldPainSamples = replayed.samples.map(row => ({ ...row,
    systems: { ...row.systems, 生殖: { ...row.systems['生殖'], pain: legacyPainAt(row.minute) } } }));
  write('old-v1', historical({ scenario: { ...scenario, facts: [late] },
    samples: oldPainSamples, version: 1, pending: [] }));
  const adopted = json('--adopt', 'old', 'correction', 'old-v1');
  assert.equal(adopted.alreadyPublished, true);
  assert.deepEqual(adopted.samples.map(s => s.systems['生殖'].pain), [0, 0, 100, 100, 100]);
  assert.deepEqual(adopted.replay.changedSampleMinutes, [1439, 1440, 1500, 1920]);

  // 任意数值不再兼容。
  const arbitrarySamples = JSON.parse(JSON.stringify(oldPainSamples));
  arbitrarySamples[2].systems['生殖'].pain = 42;
  write('arbitrary', historical({ scenario: { ...scenario, facts: [late] },
    samples: arbitrarySamples, version: 1, pending: [] }));
  const bad = run('--adopt', 'old', 'correction', 'arbitrary');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /候选采样与当前模拟不符/);
});

// ---------- 跨进程批次锁：adopt 校验与 correct 抢占互斥 ----------
// 只在临时复制的 CLI 里注入暂停/打点，生产文件不含任何测试 hook。
const RACE_HEADER = `
import { writeFileSync as __raceWrite, existsSync as __raceExists } from 'node:fs';
import { join as __raceJoin } from 'node:path';
const __raceDir = process.env.BODY_RACE_COORD;
const __raceWaits = new Set((process.env.BODY_RACE_WAITS || '').split(',').filter(Boolean));
const __raceSleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const __mark = name => { if (__raceDir) __raceWrite(__raceJoin(__raceDir, name), '1'); };
const __wait = (name, ms = 20000) => {
  if (!__raceWaits.has(name)) return;
  const deadline = Date.now() + ms;
  while (!__raceExists(__raceJoin(__raceDir, name))) {
    if (Date.now() > deadline) throw new Error('race coord timeout: ' + name);
    __raceSleep(10);
  }
};
`;

function raceCli(source) {
  let next = RACE_HEADER + source.replace(/\r\n/g, '\n');
  // adopt：锁内校验开始前打点并按需暂停。旧代码没有锁时同样停在校验前，
  // 于是 correct 能抢先落记录，构成被修复的竞态反例。
  const adoptLocked = "    return withCorrectionLock(args[1], key, () => {\n      const candidate = loadJournal(args[3]);";
  const adoptOld = "    assert.ok(key, '没有新事实可认领');\n    const candidate = loadJournal(args[3]);";
  if (next.includes(adoptLocked)) {
    next = next.replace(adoptLocked,
      "    return withCorrectionLock(args[1], key, () => {\n      __mark('adopt-locked'); __wait('release-adopt');\n      const candidate = loadJournal(args[3]);");
  } else if (next.includes(adoptOld)) {
    next = next.replace(adoptOld,
      "    assert.ok(key, '没有新事实可认领');\n    __mark('adopt-locked'); __wait('release-adopt');\n    const candidate = loadJournal(args[3]);");
  } else {
    assert.fail('adopt 校验注入点缺失');
  }
  const built = "    const current = build(checkpointMinute);\n    if (current.result.replay.status !== 'published') {";
  assert.ok(next.includes(built), 'correct 补算注入点缺失');
  next = next.replace(built,
    "    const current = build(checkpointMinute);\n    __mark('correct-built'); __wait('release-correct');\n    if (current.result.replay.status !== 'published') {");
  const prelock = "    assert.ok(existsSync(dirname(resolve(args[3]))), '输出目录不存在: ' + args[3]);\n\n    const value = {";
  assert.ok(next.includes(prelock), 'correct 发布锁注入点缺失');
  next = next.replace(prelock,
    "    assert.ok(existsSync(dirname(resolve(args[3]))), '输出目录不存在: ' + args[3]);\n    __mark('correct-prelock');\n\n    const value = {");
  return next;
}

const raceSleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function waitMarker(dir, name, ms = 20000) {
  const file = join(dir, name);
  const deadline = Date.now() + ms;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error('超时等待标记: ' + name);
    raceSleep(10);
  }
}
const setMarker = (dir, name) => writeFileSync(join(dir, name), '1');

function raceProcess(cli, args, coord, waits) {
  const child = spawn(process.execPath, [cli, ...args], {
    env: { ...process.env, BODY_RACE_COORD: coord, BODY_RACE_WAITS: waits },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', code => resolve({ code, stdout, stderr }));
  });
  return { child, done };
}

// 旧版克隆先发布一份无记录的 v1：饮水 120、两段走路、版本 1、旧版事实追加顺序。
function raceJournal(t) {
  const env = inJournal(t);
  const dir = dirname(env.path('v0'));
  const coord = join(dir, 'coord');
  mkdirSync(coord);
  const cli = join(dir, 'race-cli.mjs');
  writeFileSync(cli, copiedCli(raceCli));
  const oldCli = join(dir, 'pre-record-cli.mjs');
  writeFileSync(oldCli, preRecordCliText());
  env.write('scenario', walkBase);
  const base = env.json('--save', 'scenario', 'v0');
  env.write('batch', batch);
  const old = spawnSync(process.execPath,
    [oldCli, '--correct', env.path('v0'), env.path('batch'), env.path('v1')], { encoding: 'utf8' });
  assert.equal(old.status, 0, old.stderr);
  const v1Bytes = env.bytes('v1');
  const v1State = JSON.parse(v1Bytes).state;
  assert.deepEqual(v1State.scenario.facts.map(f => f.id),
    ['walk-start', 'late-stop', 'late-walk', 'late-drink'], '旧追加顺序须保留');
  assert.equal(v1State.version, 1);
  assert.equal(v1State.samples.at(-1).water.drunkMl, 120);
  const allWalk = { ...walkBase, facts: [walkBase.facts[0], lateStop, lateWalk, lateDrink] };
  const expectedSamples = runBodyScenario(allWalk).samples;
  return { ...env, dir, coord, cli, base, v1Bytes, expectedSamples };
}

function assertBothClaimOldV1(adopted, corrected, ctx) {
  for (const [name, out] of [['adopt', adopted], ['correct', corrected]]) {
    assert.equal(out.alreadyPublished, true, name + ' 应只读已认领发布');
    assert.equal(out.publishedPath, ctx.path('v1'), name + ' 应锚定同一旧 v1');
    assert.equal(out.version, 1, name + ' 版本须为 1');
    assert.deepEqual(out.samples, ctx.expectedSamples, name + ' 样本须逐字对照');
    assert.equal(out.samples.at(-1).water.drunkMl, 120, name + ' 饮水 120 须入账');
    assert.ok(out.samples.some(row => row.movementDose > 0), name + ' 两段走路须体现在样本');
    assert.deepEqual(out.replay.previousSamples, ctx.base.samples, name + ' 旧读数须保留');
  }
  assert.deepEqual(corrected.replay.changedSampleMinutes, adopted.replay.changedSampleMinutes);
  assert.equal(ctx.bytes('v1'), ctx.v1Bytes, '候选字节不得改变');
  assert.equal(existsSync(ctx.path('v1-alt')), false, 'correct 不得另写第二份目标');
  assert.equal(readdirSync(join(ctx.dir, '.body-corrections')).length, 1, '只留一份发布记录');
}

test('race A: adopt 校验持锁期间 correct 等待，释放后只认领同一份旧 v1', async (t) => {
  const ctx = raceJournal(t);
  const adopt = raceProcess(ctx.cli, ['--adopt', ctx.path('v0'), ctx.path('batch'), ctx.path('v1')], ctx.coord, 'release-adopt');
  waitMarker(ctx.coord, 'adopt-locked');
  const correct = raceProcess(ctx.cli, ['--correct', ctx.path('v0'), ctx.path('batch'), ctx.path('v1-alt')], ctx.coord, '');
  waitMarker(ctx.coord, 'correct-prelock');
  assert.equal(correct.child.exitCode, null, 'correct 必须在锁上等待');
  setMarker(ctx.coord, 'release-adopt');
  const [a, c] = await Promise.all([adopt.done, correct.done]);
  assert.equal(a.code, 0, 'adopt: ' + a.stderr);
  assert.equal(c.code, 0, 'correct: ' + c.stderr);
  assertBothClaimOldV1(JSON.parse(a.stdout), JSON.parse(c.stdout), ctx);
});

test('race B: correct 补算先行，adopt 抢到校验锁后 correct 只跟随旧 v1', async (t) => {
  const ctx = raceJournal(t);
  const correct = raceProcess(ctx.cli, ['--correct', ctx.path('v0'), ctx.path('batch'), ctx.path('v1-alt')], ctx.coord, 'release-correct');
  waitMarker(ctx.coord, 'correct-built');
  const adopt = raceProcess(ctx.cli, ['--adopt', ctx.path('v0'), ctx.path('batch'), ctx.path('v1')], ctx.coord, 'release-adopt');
  waitMarker(ctx.coord, 'adopt-locked');
  // correct 已进到发布锁之前，但尚未抢到锁；此时放开它，必须被 adopt 持有的锁挡住。
  setMarker(ctx.coord, 'release-correct');
  waitMarker(ctx.coord, 'correct-prelock');
  assert.equal(correct.child.exitCode, null, 'correct 必须在发布锁上等待');
  setMarker(ctx.coord, 'release-adopt');
  const [c, a] = await Promise.all([correct.done, adopt.done]);
  assert.equal(c.code, 0, 'correct: ' + c.stderr);
  assert.equal(a.code, 0, 'adopt: ' + a.stderr);
  assertBothClaimOldV1(JSON.parse(a.stdout), JSON.parse(c.stdout), ctx);
});

test('race: 认领校验进程崩溃后不残留锁，后续进程仍可正常认领', async (t) => {
  const ctx = raceJournal(t);
  const crashCli = join(ctx.dir, 'crash-adopt.mjs');
  writeFileSync(crashCli, copiedCli(source => {
    const next = raceCli(source);
    const found = next.match(/^(\s*)__mark\('adopt-locked'\); __wait\('release-adopt'\);$/m);
    assert.ok(found, '崩溃注入点缺失');
    return next.replace(found[0], `${found[1]}__mark('adopt-locked'); process.exit(0);`);
  }));
  const crashed = spawnSync(process.execPath,
    [crashCli, '--adopt', ctx.path('v0'), ctx.path('batch'), ctx.path('v1')],
    { encoding: 'utf8', env: { ...process.env, BODY_RACE_COORD: ctx.coord, BODY_RACE_WAITS: '' }, timeout: 5000 });
  assert.equal(crashed.status, 0, crashed.stderr);

  const normalCli = fileURLToPath(new URL('./sim-body-scenario.mjs', import.meta.url));
  const resumed = spawnSync(process.execPath,
    [normalCli, '--adopt', ctx.path('v0'), ctx.path('batch'), ctx.path('v1')],
    { encoding: 'utf8', timeout: 5000 });
  assert.equal(resumed.status, 0, '后续认领不得被残留锁阻塞: ' + resumed.stderr);
  const out = JSON.parse(resumed.stdout);
  assert.equal(out.alreadyPublished, true);
  assert.equal(out.publishedPath, ctx.path('v1'));
  assert.equal(ctx.bytes('v1'), ctx.v1Bytes);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runBodyScenario } from './sim-body-scenario.mjs';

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

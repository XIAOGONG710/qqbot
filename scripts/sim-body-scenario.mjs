import assert from 'node:assert/strict';
import { closeSync, fsyncSync, linkSync, mkdtempSync, openSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { replaySyntheticBody, sampleSyntheticBody } from './sim-body-day.mjs';
import { apply as applyLocal, initial as initialLocal, kind as local, onSleep, onWake }
  from './sim-body-local-signals.mjs';

const MAX_MINUTES = 1920;
const restStart = '确认清醒休息开始';
const restEnd = '确认清醒休息结束';
const kinds = new Set([restStart,restEnd,'确认入睡','确认醒来','消息','饮水','进餐','排便','排尿','姿势','活动','生病','确认崴脚','尝试请求']);
const observationFields = new Map([
  [local.touch, ['wetness','smoothness','drySmoothness','wetSmoothness','surfaceWater','wettedArea','referenceWaterPerArea']],
  [local.dry, []], [local.skinStimulus, ['strength','sensitivity','halfLifeMin']], [local.sneeze, []],
  [local.tension, ['value','load','restingLoad','fullScaleDelta']],
  [local.face, ['pressureMark','eyeBrightness','contactDose','fullScaleContactDose','relativeEyeOpening','relativeEyeHighlight']],
]);
const scoreFields = new Set(['wetness','smoothness','drySmoothness','wetSmoothness','strength','value','pressureMark','eyeBrightness']);
const unitFields = new Set(['relativeEyeOpening','relativeEyeHighlight']);
const strictlyPositive = new Set(['wettedArea','referenceWaterPerArea','halfLifeMin','fullScaleDelta','fullScaleContactDose']);
const identifier = s => typeof s === 'string' && s.trim().length > 0 && s.length <= 128;
const finiteRange = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;

function validateFact(f, until) {
  assert.ok(f && typeof f === 'object' && !Array.isArray(f), 'fact must be an object');
  assert.ok(typeof f.id === 'string' && f.id.length > 0 && f.id.length <= 128, 'fact id required');
  assert.ok(kinds.has(f.kind) || observationFields.has(f.kind), 'unsupported fact kind: ' + f.kind);
  assert.ok(Number.isInteger(f.at) && f.at >= (f.kind === '活动' ? 0 : 1) && f.at <= until, 'invalid at (minute)');
  assert.ok(f.second === undefined || (Number.isInteger(f.second) && finiteRange(f.second, 0, 59)), 'invalid second (0–59)');
  assert.ok(f.at + (f.second ?? 0) / 60 <= until, 'fact after untilMinute');
  assert.ok(f.confirmed === undefined || f.confirmed === true ||
    (f.confirmed === false && (f.kind === '尝试请求' || f.kind === '消息')), 'unconfirmed state-changing fact');
  const result = { id: f.id, kind: f.kind, at: f.at, second: f.second ?? 0 };
  if (f.sourceOrder !== undefined) {
    assert.ok(Number.isSafeInteger(f.sourceOrder) && f.sourceOrder >= 0, 'invalid sourceOrder');
    result.sourceOrder = f.sourceOrder;
  }
  if (f.kind === restStart || f.kind === restEnd) {
    assert.ok(identifier(f.source), 'invalid rest source');
    result.source = f.source;
    if (f.kind === restEnd) {
      assert.ok(identifier(f.startId) && f.startId !== f.id, 'invalid rest startId');
      result.startId = f.startId;
    }
  }
  if (f.kind === '饮水' || f.kind === '进餐') {
    assert.ok(finiteRange(f.water, 0, 2000), 'invalid water (mL)');
    result.water = f.water;
  }
  if (f.kind === '进餐') {
    for (const key of ['carb','fat','protein','res','salt']) {
      assert.ok(finiteRange(f[key], 0, 2000), 'invalid meal field: ' + key);
      result[key] = f[key];
    }
  }
  if (f.kind === '生病') {
    assert.ok(finiteRange(f.onset, 0, 1), 'invalid illness onset');
    result.onset = f.onset;
  }
  if (f.kind === '排尿') {
    assert.ok(finiteRange(f.fraction, 0, 1), 'invalid void fraction');
    result.fraction = f.fraction;
  }
  if (f.kind === '活动') {
    assert.ok(['走路','爬楼'].includes(f.action) && ['开始','停止'].includes(f.phase), 'invalid activity');
    result.action = f.action;
    result.phase = f.phase;
    if (f.phase === '开始') {
      assert.ok(finiteRange(f.intensity, 0, 2) && f.intensity > 0, 'invalid intensity');
      result.intensity = f.intensity;
    }
  }
  if (f.kind === '尝试请求') {
    assert.ok(['走路','爬楼'].includes(f.action) && finiteRange(f.intensity, 0, 2), 'invalid attempt');
    result.action = f.action;
    result.intensity = f.intensity;
    result.context = {};
    const canWait = f.canWait ?? f.context?.canWait;
    if (canWait !== undefined) {
      assert.equal(typeof canWait, 'boolean', 'invalid canWait');
      result.context.canWait = canWait;
    }
  }
  if (f.kind === '姿势') {
    assert.ok(['起身','坐下','躺下'].includes(f.phase), 'invalid pose');
    result.phase = f.phase;
    result.posture = { 起身: '站', 坐下: '静坐', 躺下: '躺' }[f.phase];
  }
  if (observationFields.has(f.kind)) {
    if ([local.touch,local.dry,local.skinStimulus,local.sneeze].includes(f.kind)) {
      assert.ok(identifier(f.region) && !['__proto__','constructor','prototype'].includes(f.region), 'invalid region');
      result.region = f.region;
    }
    if (f.kind === local.face || (f.kind === local.touch && f.sneezeId !== undefined)) {
      const key = f.kind === local.face ? 'wakeId' : 'sneezeId';
      assert.ok(identifier(f[key]), 'invalid ' + key);
      result[key] = f[key];
    }
    for (const key of observationFields.get(f.kind)) {
      if (f[key] === undefined) continue;
      const upper = scoreFields.has(key) ? 100 : unitFields.has(key) ? 1 : Infinity;
      assert.ok(finiteRange(f[key], 0, upper) && (!strictlyPositive.has(key) || f[key] > 0), 'invalid ' + key);
      result[key] = f[key];
    }
  }
  return result;
}

const sleepKinds = new Set(['确认入睡', '确认醒来']);
const singleStateKinds = new Set(['姿势', '活动', '生病', '确认崴脚', '尝试请求']);
const timingKey = ({ at, second }) => at * 60 + second;
function exclusiveSlot(f) {
  if (sleepKinds.has(f.kind)) return ['sleep'];
  if (singleStateKinds.has(f.kind)) return [f.kind];
  if (f.kind === local.touch || f.kind === local.dry) return ['surface', f.region];
  if (f.kind === local.skinStimulus) return ['redness', f.region];
  if (f.kind === local.face) return ['face', f.wakeId];
  if (f.kind === local.sneeze || f.kind === local.tension) return [f.kind];
  return null;
}

function wakesAt(facts) {
  let state = initialLocal();
  const byTime = new Map();
  const events = facts.filter((f) => sleepKinds.has(f.kind)).sort((a, b) =>
    timingKey(a) - timingKey(b) || (a.sourceOrder ?? Infinity) - (b.sourceOrder ?? Infinity));
  for (const f of events) {
    const key = timingKey(f);
    const at = f.at + f.second / 60;
    state = f.kind === '确认入睡' ? onSleep(state, at) : onWake(state, at, f.id);
    if (state.wake?.at === at) byTime.set(key, state.wake);
    else byTime.delete(key);
  }
  return byTime;
}

function needsOrder(a, b, wake) {
  if (observationFields.has(a.kind)) {
    // A surface overwrite/dry only reads its own earlier surface. For face
    // samples use the accepted waking anchor; unmatched samples do not write.
    const initial = a.kind === local.face ? { ...initialLocal(), wake } : initialLocal();
    const at = a.at + a.second / 60;
    return !isDeepStrictEqual(
      applyLocal(applyLocal(initial, { ...a, at }), { ...b, at }),
      applyLocal(applyLocal(initial, { ...b, at }), { ...a, at }),
    );
  }
  // These transitions compete for single state or per-request completion.
  if (a.kind === '确认崴脚') return true;
  if (a.kind === '尝试请求') return a.intensity > 0 && b.intensity > 0;
  return a.kind !== b.kind || a.phase !== b.phase || a.action !== b.action ||
    a.intensity !== b.intensity || a.onset !== b.onset;
}

// Only pairs that can change state when swapped require a source sequence.
function checkTransitionOrder(facts) {
  const unique = new Map();
  for (const f of facts) {
    if (unique.has(f.id)) assert.deepEqual(unique.get(f.id), f, '事实同 ID 冲突：' + f.id);
    else unique.set(f.id, f);
  }
  const events = [...unique.values()];
  for (const event of events) {
    if (event.kind !== restEnd) continue;
    const start = unique.get(event.startId);
    // A missing start can be reported late. Until then the end adds no time.
    if (start) assert.ok(start.kind === restStart && timingKey(start) <= timingKey(event),
      'rest end must link to a start at or before its occurrence');
  }
  const faces = events.filter((f) => f.kind === local.face);
  const boundWakeIds = new Set();
  for (const f of faces) {
    // An empty sample leaves the same public unknowns regardless of wake ID.
    const observation = applyLocal({ ...initialLocal(), wake: { id: f.wakeId, at: f.at } }, f).face;
    if (Object.values(observation).some((value) => value !== null)) {
      boundWakeIds.add(JSON.stringify([timingKey(f), f.wakeId]));
    }
  }
  const acceptedWakes = faces.length ? wakesAt(events) : new Map();
  const bySlot = new Map();
  for (const f of events) {
    const channel = exclusiveSlot(f);
    if (!channel) continue;
    const time = timingKey(f);
    const slot = JSON.stringify([time, ...channel]);
    const prior = bySlot.get(slot) ?? [];
    for (const other of prior) {
      const wake = acceptedWakes.get(time);
      const boundWakeOrder = f.kind === '确认醒来' && other.kind === f.kind &&
        (wake?.id === f.id || wake?.id === other.id) &&
        (boundWakeIds.has(JSON.stringify([time, f.id])) || boundWakeIds.has(JSON.stringify([time, other.id])));
      if (!boundWakeOrder && !needsOrder(f, other, wake)) continue;
      assert.ok(Number.isSafeInteger(f.sourceOrder) && Number.isSafeInteger(other.sourceOrder) &&
        f.sourceOrder !== other.sourceOrder, 'simultaneous conflicting transitions require distinct sourceOrder');
    }
    prior.push(f);
    bySlot.set(slot, prior);
  }
}

export function runBodyScenario(input) {
  assert.ok(input?.mode === 'synthetic', 'mode must be synthetic');
  const { untilMinute, facts, sampleMinutes = [untilMinute], replay } = input;
  assert.ok(Number.isInteger(untilMinute) && finiteRange(untilMinute, 1, MAX_MINUTES), 'invalid untilMinute');
  assert.ok(Array.isArray(facts) && facts.length <= 500, 'facts must be an array with at most 500 entries');
  assert.ok(Array.isArray(sampleMinutes) && sampleMinutes.length > 0
    && sampleMinutes.every(t => Number.isInteger(t) && finiteRange(t, 1, untilMinute)), 'invalid sampleMinutes');
  const normalized = facts.map(f => validateFact(f, untilMinute));
  const meta = { production: false, mode: 'synthetic' };
  if (replay === undefined) {
    checkTransitionOrder(normalized);
    return { ...meta, samples: sampleSyntheticBody(normalized, untilMinute, sampleMinutes) };
  }
  assert.ok(replay && typeof replay === 'object' && !Array.isArray(replay), 'invalid replay');
  const { checkpointMinute, lateFacts } = replay;
  assert.ok(Number.isInteger(checkpointMinute) && finiteRange(checkpointMinute, 0, untilMinute - 1), 'invalid checkpointMinute');
  assert.ok(Array.isArray(lateFacts) && lateFacts.length > 0 && lateFacts.length + facts.length <= 500, 'invalid lateFacts');
  checkTransitionOrder(normalized);
  const corrections = lateFacts.map(f => validateFact(f, untilMinute));
  checkTransitionOrder([...normalized, ...corrections]);
  return { ...meta, ...replaySyntheticBody(normalized, untilMinute, sampleMinutes, checkpointMinute, corrections) };
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

const journalFormat = 'body-scenario-synthetic/v1';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const publicView = state => ({
  production: false, mode: 'synthetic', version: state.version, samples: state.samples,
  pendingFactIds: state.pending.map(f => f.id),
});

function saveJournal(file, state) {
  // Publish only a complete file, never replace an existing publication.
  const temporary = mkdtempSync(join(dirname(resolve(file)), '.body-journal-'));
  const staging = join(temporary, 'state.json');
  try {
    const fd = openSync(staging, 'wx');
    try {
      writeFileSync(fd, JSON.stringify({ format: journalFormat, state, checksum: digest(state) }) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(staging, file);
  } finally {
    try { unlinkSync(staging); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    rmdirSync(temporary);
  }
}

function loadJournal(file) {
  const data = readJson(file);
  assert.ok(data?.format === journalFormat && data.state && data.checksum === digest(data.state),
    'invalid synthetic journal or checksum mismatch');
  assert.ok(data.state.scenario?.mode === 'synthetic' && Number.isSafeInteger(data.state.version)
    && data.state.version >= 0 && Array.isArray(data.state.pending) && Array.isArray(data.state.samples),
    'invalid synthetic journal state');
  return data.state;
}

function main(args) {
  if (args.length === 1 && !args[0].startsWith('--')) return runBodyScenario(readJson(args[0]));
  if (args.length === 3 && args[0] === '--save') {
    const input = readJson(args[1]);
    assert.ok(input?.replay === undefined, '--save expects the scenario before any correction');
    const { samples } = runBodyScenario(input);
    const { untilMinute, sampleMinutes = [untilMinute] } = input;
    const scenario = { mode: 'synthetic', untilMinute, sampleMinutes, facts: [...new Map(input.facts.map(raw => { const fact = validateFact(raw, untilMinute); return [fact.id, fact]; })).values()] };
    const state = { scenario, samples, version: 0, pending: [] };
    saveJournal(args[2], state);
    return publicView(state);
  }
  if (args.length === 2 && args[0] === '--read') return publicView(loadJournal(args[1]));
  if (args.length === 4 && args[0] === '--correct') {
    const state = loadJournal(args[1]);
    const correction = readJson(args[2]);
    assert.ok(correction && Array.isArray(correction.lateFacts) && correction.lateFacts.length <= 500, 'invalid lateFacts');
    const { scenario } = state;
    const lateFacts = [...state.pending, ...correction.lateFacts];
    // A retry may contain only a new checkpoint. Do not charge identical resends
    // against the pending-event limit, and never silently pick a conflicting ID.
    const known = new Map(scenario.facts.map(f => [f.id, f]));
    const incoming = new Map();
    for (const raw of lateFacts) {
      const fact = validateFact(raw, scenario.untilMinute);
      const previous = known.get(fact.id) ?? incoming.get(fact.id);
      if (previous) assert.deepEqual(fact, previous, '事实同 ID 冲突：' + fact.id);
      else incoming.set(fact.id, fact);
    }
    assert.ok(lateFacts.length > 0, 'no correction or pending facts');
    // The existing replay engine checks the real effective minute, not receipt time.
    const checkpointMinute = correction.checkpointMinute;
    assert.ok(Number.isInteger(checkpointMinute) && finiteRange(checkpointMinute, 0, scenario.untilMinute - 1), 'invalid checkpointMinute');
    let result;
    if (incoming.size) {
      result = runBodyScenario({ ...scenario, replay: { checkpointMinute, lateFacts: [...incoming.values()] } });
    } else {
      const current = runBodyScenario(scenario);
      result = { ...current, replay: { checkpointMinute, status: 'duplicate',
        previousSamples: current.samples, changedSampleMinutes: [], pendingFactIds: [] } };
    }
    assert.deepEqual(JSON.parse(JSON.stringify(result.replay.previousSamples)), state.samples, 'existing publication differs from the current simulator; not overwritten');
    const published = result.replay.status === 'published';
    const next = { scenario: published ? { ...scenario, facts: [...known.values(), ...incoming.values()] } : scenario,
      samples: result.samples, version: state.version + Number(published),
      pending: result.replay.status === 'needs_checkpoint' ? [...incoming.values()] : [] };
    saveJournal(args[3], next);
    return { ...publicView(next), replay: { ...result.replay, previousVersion: state.version, version: next.version } };
  }
  throw new Error('usage: sim-body-scenario.mjs <scenario.json> | --save <scenario.json> <new-state.json> | --read <state.json> | --correct <state.json> <correction.json> <new-state.json>');
}

if (import.meta.main) {
  try {
    process.stdout.write(JSON.stringify(main(process.argv.slice(2)), null, 2) + '\n');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}


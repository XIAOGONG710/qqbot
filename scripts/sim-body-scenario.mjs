import assert from 'node:assert/strict';
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { replaySyntheticBody, sampleSyntheticBody } from './sim-body-day.mjs';
import { apply as applyLocal, initial as initialLocal, kind as local, onSleep, onWake }
  from './sim-body-local-signals.mjs';
import { advance as reproductiveAdvance, initial as reproductiveInitial, P as reproductiveP }
  from './sim-body-reproductive.mjs';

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
    // Keep the existing 生病 fact and minute boundary. Only 'local' is a new
    // payload; a missing or explicit 'systemic' path is the old fact, so it is
    // normalized away and never stored. Anything else is rejected rather than
    // silently turning a local infection into a systemic one.
    if (f.path !== undefined) {
      assert.ok(f.path === 'local' || f.path === 'systemic', 'invalid illness path');
      if (f.path === 'local') result.path = 'local';
    }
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
  if (a.kind === '生病') {
    const aLocal = a.path === 'local';
    const bLocal = b.path === 'local';
    if (aLocal !== bLocal) {
      // runIllness writes course and localLoad into separate slots and, with no
      // antigen, both events reset the shared exposure clock identically. Two
      // positive slots commute, so byOccurrence may resolve them either way.
      // A zero onset leaves the derived path metadata order-dependent, which
      // needs an explicit sourceOrder instead of delivery order.
      return a.onset === 0 || b.onset === 0;
    }
    return a.onset !== b.onset;
  }
  return a.kind !== b.kind || a.phase !== b.phase || a.action !== b.action ||
    a.intensity !== b.intensity;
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
const recordFormat = 'body-scenario-correction/v1';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const publicView = state => ({
  production: false, mode: 'synthetic', version: state.version, samples: state.samples,
  pendingFactIds: state.pending.map(f => f.id),
});

// One exclusive, fsynced JSON publish. link() is the commit point: a reader
// never sees a partial file and an existing target is never replaced.
function writeExclusiveJson(file, value) {
  const target = resolve(file);
  const temporary = mkdtempSync(join(dirname(target), '.body-journal-'));
  const staging = join(temporary, 'state.json');
  try {
    const fd = openSync(staging, 'wx');
    try {
      writeFileSync(fd, JSON.stringify(value) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(staging, target);
  } finally {
    try { unlinkSync(staging); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    rmdirSync(temporary);
  }
}

function tryWriteExclusiveJson(file, value) {
  try {
    writeExclusiveJson(file, value);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}

function saveJournal(file, state) {
  writeExclusiveJson(file, { format: journalFormat, state, checksum: digest(state) });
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

// A publication record belongs to (source snapshot, effective new facts), never
// to an output path or a checkpoint. A source copied into another directory is
// a different local log; this round does not scan unrecorded older publications.
const correctionDir = sourcePath => join(dirname(resolve(sourcePath)), '.body-corrections');

// Short-lived, per-batch cross-process lock. An immediate SQLite write
// transaction is held only while claiming the publication record and
// publishing (or following an existing claim). The lock DB is a coordination
// file, never a publication record, and lives in its own hidden directory so a
// different key/batch in the same directory never blocks this one. A crashed or
// exiting process loses the OS-held lock, so no stale lock can survive it.
const correctionLockDir = sourcePath => join(dirname(resolve(sourcePath)), '.body-correction-locks');
function withCorrectionLock(sourcePath, key, fn) {
  assert.ok(key, 'correction lock requires a key');
  mkdirSync(correctionLockDir(sourcePath), { recursive: true });
  const db = new DatabaseSync(join(correctionLockDir(sourcePath), key + '.db'));
  try {
    db.exec('PRAGMA busy_timeout = 20000');
    db.exec('BEGIN IMMEDIATE');
    try {
      return fn();
    } finally {
      // Nothing is ever written to this DB; rollback releases the write lock.
      db.exec('ROLLBACK');
    }
  } finally {
    db.close();
  }
}
const normalizedIncoming = incoming => [...incoming.values()].sort((a, b) => a.id.localeCompare(b.id));

function correctionKey(state, incoming) {
  return digest({ source: digest(state), facts: normalizedIncoming(incoming) });
}

function correctionRecordPath(sourcePath, key) {
  return join(correctionDir(sourcePath), key + '.json');
}

function readCorrectionRecord(file) {
  const data = readJson(file);
  assert.ok(data?.format === recordFormat && typeof data.key === 'string' &&
    typeof data.sourceDigest === 'string' && typeof data.originalPath === 'string' &&
    typeof data.expectedStateDigest === 'string' && Number.isSafeInteger(data.checkpointMinute) &&
    data.receipt?.replay?.status === 'published' && Array.isArray(data.receipt.samples) &&
    (data.adopted === undefined || typeof data.adopted === 'boolean'),
    'invalid correction publication record');
  return data;
}

// Old snapshots predate the change that made missing genital blood flow an
// unknown dysmenorrhea readout. Reconstruct that old projection exactly: the
// old initial(0,-1) pain (0) before the first midnight, then one advance per
// midnight with an explicit 0 flow. Arbitrary numbers or a partial mix of old
// and new values are never treated as an old publication.
const MINUTES_PER_DAY = reproductiveP.DAY_MS / 60000;
function legacyProjection(minutes) {
  const sorted = [...minutes].sort((a, b) => a - b);
  const byMinute = new Map();
  let state = reproductiveInitial(0, -1);
  let pain = 0; // old initial(0,-1).dysmenorrheaPain before the first midnight
  let i = 0;
  for (let t = MINUTES_PER_DAY; i < sorted.length; t += MINUTES_PER_DAY) {
    while (i < sorted.length && sorted[i] < t) byMinute.set(sorted[i++], pain);
    if (i >= sorted.length) break;
    state = reproductiveAdvance(state, t * 60000, { genital_blood_flow: 0 });
    pain = state.dysmenorrheaPain;
  }
  return byMinute;
}

function compatiblePublication(current, publishedSamples) {
  const currentSamples = JSON.parse(JSON.stringify(current));
  if (isDeepStrictEqual(currentSamples, publishedSamples)) return true;
  if (currentSamples.length !== publishedSamples.length) return false;
  // Whole-version check: every field must stay identical to the current
  // simulator, with only the exact old pain projection substituted.
  const projection = legacyProjection(currentSamples.map(row => row.minute));
  const reconstructed = currentSamples.map(row => ({
    ...row,
    systems: { ...row.systems, '生殖': { ...row.systems['生殖'], pain: projection.get(row.minute) } },
  }));
  return isDeepStrictEqual(reconstructed, publishedSamples);
}

// Adoption tolerates only a different order in the appended (post-source)
// facts: the historical publisher stored them in delivery order. The prefix
// stays byte-identical and the suffix must be an exact permutation — no
// duplicates, dropped or altered fields.
function sameFactsIgnoringSuffixOrder(expected, candidate, prefixLength) {
  if (!Array.isArray(candidate) || candidate.length !== expected.length) return false;
  for (let i = 0; i < prefixLength; i++) {
    if (!isDeepStrictEqual(expected[i], candidate[i])) return false;
  }
  const remaining = new Map(expected.slice(prefixLength).map(fact => [fact.id, fact]));
  for (const fact of candidate.slice(prefixLength)) {
    if (!remaining.has(fact?.id) || !isDeepStrictEqual(remaining.get(fact.id), fact)) return false;
    remaining.delete(fact.id);
  }
  return remaining.size === 0;
}

// Shared by --correct and --adopt: identical normalization, fact/checkpoint
// validation and canonical build/replay. A retry may contain only a new
// checkpoint; do not charge identical resends against the pending-event limit.
function prepareCorrection(statePath, correctionPath) {
  const state = loadJournal(statePath);
  const correction = readJson(correctionPath);
  assert.ok(correction && Array.isArray(correction.lateFacts) && correction.lateFacts.length <= 500, 'invalid lateFacts');
  const { scenario } = state;
  const lateFacts = [...state.pending, ...correction.lateFacts];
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
  const build = (checkpoint) => {
    // Settle the same batch in a canonical order regardless of delivery order.
    // The replay engine still sorts by occurrence, so the fact settlement order
    // is unchanged; only the stored scenario.facts array is canonicalized.
    const facts = normalizedIncoming(incoming);
    let result;
    if (incoming.size) {
      result = runBodyScenario({ ...scenario, replay: { checkpointMinute: checkpoint, lateFacts: facts } });
      // Keep the whole-version comparison first; otherwise accept only the exact
      // old dysmenorrhea projection with every other field untouched.
      assert.ok(compatiblePublication(result.replay.previousSamples, state.samples),
        'existing publication differs from the current simulator; not overwritten');
      if (result.replay.status === 'published') {
        // All new-rule samples from the existing replay (including the part
        // before the checkpoint) become the new publication. Compare them
        // against the original publication so the pain migration is reported.
        const serializedSamples = JSON.parse(JSON.stringify(result.samples));
        result = { ...result, replay: { ...result.replay,
          previousSamples: state.samples,
          changedSampleMinutes: serializedSamples
            .filter((row, i) => !isDeepStrictEqual(row, state.samples[i]))
            .map(row => row.minute) } };
      } else {
        // No checkpoint: keep the old publication verbatim and defer the facts
        // under the original rules.
        result = { ...result, samples: state.samples,
          replay: { ...result.replay, previousSamples: state.samples, changedSampleMinutes: [] } };
      }
    } else {
      // Duplicate with no new facts: validate the publication and keep its version.
      assert.ok(compatiblePublication(runBodyScenario(scenario).samples, state.samples),
        'existing publication differs from the current simulator; not overwritten');
      result = { samples: state.samples, replay: { checkpointMinute: checkpoint, status: 'duplicate',
        previousSamples: state.samples, changedSampleMinutes: [], pendingFactIds: [] } };
    }
    const published = result.replay.status === 'published';
    const next = { scenario: published ? { ...scenario, facts: [...known.values(), ...facts] } : scenario,
      samples: result.samples, version: state.version + Number(published),
      pending: result.replay.status === 'needs_checkpoint' ? [...incoming.values()] : [] };
    return { result, next,
      receipt: { ...publicView(next), replay: { ...result.replay, previousVersion: state.version, version: next.version } } };
  };
  const key = incoming.size ? correctionKey(state, incoming) : null;
  return { state, scenario, known, incoming, checkpointMinute, build, key };
}

// A published record is the anchor. If the original file is gone, an adopted
// historical publication is never rebuilt under the new rules — report it.
function resumeFromRecord(existing, context) {
  const { state, key, build } = context;
  assert.equal(existing.key, key, 'correction record key mismatch');
  assert.equal(existing.sourceDigest, digest(state), 'correction record source mismatch');
  let publishedState;
  try {
    publishedState = loadJournal(existing.originalPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (existing.adopted) throw new Error('认领的既有发布文件已不存在: ' + existing.originalPath);
    // Record landed but the process died before publishing. Rebuild only in this case,
    // keeping the original path and checkpoint.
    const original = build(existing.checkpointMinute);
    assert.equal(original.result.replay.status, 'published', 'correction record is not a publication');
    assert.equal(digest(original.next), existing.expectedStateDigest, 'correction record state mismatch');
    try {
      saveJournal(existing.originalPath, original.next);
    } catch (publishError) {
      if (publishError.code !== 'EEXIST') throw publishError;
      publishedState = loadJournal(existing.originalPath);
    }
  }
  if (publishedState) {
    assert.equal(digest(publishedState), existing.expectedStateDigest, '原始发布与记录不符');
  }
  return { ...existing.receipt, ...(publishedState && publicView(publishedState)),
    publishedPath: existing.originalPath, ...(publishedState ? { alreadyPublished: true } : {}) };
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
    const { state, incoming, checkpointMinute, build, key } = prepareCorrection(args[1], args[2]);
    let record = null;
    if (key) {
      // Request fields and same-ID conflicts have already been validated above,
      // so a resend cannot masquerade as the recorded batch.
      try {
        record = readCorrectionRecord(correctionRecordPath(args[1], key));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }

    // An existing claim is only read; the lock also keeps a half-published
    // recovery from racing another claim, but the public result is unchanged.
    if (record) return withCorrectionLock(args[1], key, () => resumeFromRecord(record, { state, key, build }));

    const current = build(checkpointMinute);
    if (current.result.replay.status !== 'published') {
      // needs_checkpoint and duplicate keep the original semantics: no record.
      saveJournal(args[3], current.next);
      return current.receipt;
    }

    // Never let an unrelated pre-existing target be claimed by this batch.
    assert.ok(!existsSync(args[3]), '输出已存在，拒绝覆盖: ' + args[3]);
    assert.ok(existsSync(dirname(resolve(args[3]))), '输出目录不存在: ' + args[3]);

    const value = {
      format: recordFormat,
      key,
      sourceDigest: digest(state),
      originalPath: resolve(args[3]),
      expectedStateDigest: digest(current.next),
      checkpointMinute,
      receipt: current.receipt,
    };
    return withCorrectionLock(args[1], key, () => {
      // The early read above can be stale: --adopt may have claimed this batch
      // while we were recomputing. Re-read under the lock and follow that claim
      // instead of writing a competing record or a second target.
      try {
        const claimed = readCorrectionRecord(correctionRecordPath(args[1], key));
        return resumeFromRecord(claimed, { state, key, build });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      mkdirSync(correctionDir(args[1]), { recursive: true });
      const recordPath = correctionRecordPath(args[1], key);
      if (!tryWriteExclusiveJson(recordPath, value)) {
        // A competitor owns this batch: read its decision instead of choosing a path.
        return resumeFromRecord(readCorrectionRecord(recordPath), { state, key, build });
      }
      record = value;
      try {
        saveJournal(args[3], current.next);
      } catch (error) {
        if (error.code === 'EEXIST') {
          const publishedState = loadJournal(args[3]);
          assert.equal(digest(publishedState), record.expectedStateDigest, '目标已被无关文件占用');
          return { ...record.receipt, publishedPath: record.originalPath, alreadyPublished: true };
        }
        throw error;
      }
      return { ...current.receipt, publishedPath: resolve(args[3]) };
    });
  }
  if (args.length === 4 && args[0] === '--adopt') {
    // Only the publication the user explicitly names is considered; never scan
    // or invent an older snapshot. Source and candidate checksums are both
    // verified by loadJournal before anything is written.
    const { state, scenario, checkpointMinute, build, key } = prepareCorrection(args[1], args[2]);
    assert.ok(key, '没有新事实可认领');
    return withCorrectionLock(args[1], key, () => {
      const candidate = loadJournal(args[3]);
      const expected = build(checkpointMinute);
      assert.equal(expected.result.replay.status, 'published', '更正未发布新版本，不能认领');
      assert.equal(candidate.version, state.version + 1, '候选版本必须是源版本加一');
      assert.deepEqual(candidate.pending, [], '候选发布不得有待校正事实');
      assert.equal(candidate.scenario?.untilMinute, scenario.untilMinute, '候选直到时间不符');
      assert.deepEqual(candidate.scenario.sampleMinutes, expected.next.scenario.sampleMinutes, '候选采样时刻不符');
      assert.ok(sameFactsIgnoringSuffixOrder(expected.next.scenario.facts, candidate.scenario.facts, scenario.facts.length),
        '候选事实全集不符');
      // Only the exact historical whole-version pain projection may differ.
      assert.ok(compatiblePublication(expected.next.samples, candidate.samples), '候选采样与当前模拟不符');

      const recordPath = correctionRecordPath(args[1], key);
      let record = null;
      try {
        record = readCorrectionRecord(recordPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (record) {
        assert.equal(record.originalPath, resolve(args[3]), '已有同批记录锚定另一路径，不能改绑');
        return resumeFromRecord(record, { state, key, build });
      }

      const value = {
        format: recordFormat,
        key,
        sourceDigest: digest(state),
        originalPath: resolve(args[3]),
        // Anchor to the candidate's real state: an old append order must stay
        // recognizable on later read-only retries.
        expectedStateDigest: digest(candidate),
        checkpointMinute,
        adopted: true,
        receipt: { ...expected.receipt, ...publicView(candidate),
          replay: { ...expected.receipt.replay,
            changedSampleMinutes: candidate.samples
              .filter((row, i) => !isDeepStrictEqual(row, state.samples[i]))
              .map(row => row.minute) } },
      };
      mkdirSync(correctionDir(args[1]), { recursive: true });
      if (!tryWriteExclusiveJson(recordPath, value)) {
        const winner = readCorrectionRecord(recordPath);
        assert.equal(winner.originalPath, resolve(args[3]), '已有同批记录锚定另一路径，不能改绑');
        return resumeFromRecord(winner, { state, key, build });
      }
      return { ...value.receipt, publishedPath: resolve(args[3]), alreadyPublished: true };
    });
  }
  throw new Error('usage: sim-body-scenario.mjs <scenario.json> | --save <scenario.json> <new-state.json> | --read <state.json> | --correct <state.json> <correction.json> <new-state.json> | --adopt <state.json> <correction.json> <existing.json>');
}

if (import.meta.main) {
  try {
    process.stdout.write(JSON.stringify(main(process.argv.slice(2)), null, 2) + '\n');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}


import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBodyScenario } from './sim-body-scenario.mjs';
import { initial as renalInitial, applyEvent } from './sim-body-renal-ledger.mjs';
import { initial as neuralInitial, step as neuralStep } from './sim-body-neural.mjs';
import { simulate as breathe } from './sim-body-respiration.mjs';
import { P as glucoseModel } from './sim-body-glucose.mjs';

const fact = (id, kind, at, extra = {}) => ({ id, kind, at, ...extra });
const scenario = (facts, sampleMinutes, extra = {}) => runBodyScenario({
  mode: 'synthetic', facts, sampleMinutes, untilMinute: sampleMinutes.at(-1), ...extra,
});
const cup = fact('cup', '饮水', 2, { second: 30, water: 800 });

test('confirmed identifiers are payload keys including literal __proto__', () => {
  const drink = { ...cup, id: '__proto__' };
  assert.deepEqual(scenario([drink, drink], [3, 4]), scenario([drink], [3, 4]));
  assert.throws(() => scenario([drink, { ...drink, water: 2 }], [3]), /同 ID 冲突/);
});

test('renal transactions preserve previous receipts and accept _n as a literal ID', () => {
  const start = renalInitial();
  const drink = fact('_n', 'drink', 1, { water: 120 });
  const after = applyEvent(start, drink);
  const branched = applyEvent(start, { ...drink, id: 'other', water: 50 });
  assert.deepEqual(start.applied, []);
  assert.deepEqual(after.applied, ['_n']);
  assert.deepEqual(branched.applied, ['other']);
  assert.equal(applyEvent(after, drink), after);
  assert.throws(() => applyEvent(after, { ...drink, water: 130 }), /冲突/);
  assert.equal(after.external.drink.water, 120);
});

test('cardiopulmonary window only consumes water available at its opening boundary', () => {
  const { samples: wet } = scenario([cup], [2, 3, 4]);
  const { samples: dry } = scenario([], [2, 3, 4]);
  assert.equal(wet[1].water.drunkMl, 800);
  assert.deepEqual(wet[1].systems.循环, dry[1].systems.循环);
  assert.deepEqual(wet[1].systems.呼吸, dry[1].systems.呼吸);
  assert.notDeepEqual(wet[2].systems.循环, dry[2].systems.循环);
});

test('fractional worked effort reaches ventilation without rounding up to full work', () => {
  const row = activity => breathe({ duration: 1, activityOf: () => activity }).rows[0];
  assert.ok(row(0).o2Uptake < row(0.5).o2Uptake && row(0.5).o2Uptake < row(1).o2Uptake);
  assert.ok(row(0).tissueO2Use < row(0.5).tissueO2Use && row(0.5).tissueO2Use < row(1).tissueO2Use);
});

test('brain consumes confirmed sleep debt and advances on non-multiple-of-five minutes', () => {
  assert.equal(neuralStep(neuralInitial(), { sleepDebt: 0.8 }).sleepDebt, 0.8);
  const samples = scenario([fact('sleep', '确认入睡', 1), fact('wake', '确认醒来', 2, { second: 30 })], [1, 2, 3]).samples;
  assert.ok(samples.every(row => Number.isFinite(row.systems.神经.arousal)));
  assert.equal(samples[2].asleep, false);
  assert.ok(samples[2].sleepDebt < samples[1].sleepDebt);
});

test('published pancreas is the controller driving the glucose ledger', () => {
  const start = scenario([], [1]).samples[0].systems.内分泌;
  assert.equal(start.insulin, glucoseModel.INS_BASE);
  assert.equal(start.glucagon, glucoseModel.GLU_BASE);
});

test('accepted illness starts at its boundary, once, then changes appetite and actual effort', () => {
  const illness = fact('ill', '生病', 2, { second: 40, onset: 0.9 });
  const start = fact('walk', '活动', 3, { action: '走路', phase: '开始', intensity: 1 });
  const stop = fact('stop', '活动', 25, { action: '走路', phase: '停止' });
  const r = scenario([start, stop, cup, illness, illness], [2, 3, 4, 30]);
  const healthy = scenario([start, stop, cup], [2, 3, 4, 30]);
  assert.equal(r.samples[0].systems.免疫.course, 0);
  assert.equal(r.samples[1].systems.免疫.course, 0.9);
  assert.ok(r.samples[3].systems.免疫.course < 0.9);
  assert.ok(r.samples[3].systems.消化.hunger < healthy.samples[3].systems.消化.hunger);
  assert.ok(r.samples[3].movementDose < healthy.samples[3].movementDose);
  assert.deepEqual(r.samples[3].systems.生殖, healthy.samples[3].systems.生殖);
  assert.equal(r.samples[3].water.drunkMl, 800);
  const replay = scenario([start, stop, cup], [2, 3, 4, 30], { replay: { checkpointMinute: 2, lateFacts: [illness, illness] } });
  assert.equal(replay.replay.status, 'published');
  assert.deepEqual(replay.samples, r.samples);
});

test('a mid-minute injury cannot cap already completed activity', () => {
  const start = fact('stride', '活动', 1, { action: '走路', phase: '开始', intensity: 1 });
  const stop = fact('finish', '活动', 4, { action: '走路', phase: '停止' });
  const injury = fact('ankle', '确认崴脚', 2, { second: 30 });
  const healthy = scenario([start, stop], [2, 3, 4]).samples;
  const injured = scenario([start, stop, injury], [2, 3, 4]).samples;
  assert.equal(injured[0].movementDose, healthy[0].movementDose);
  assert.equal(injured[1].movementDose, healthy[1].movementDose);
  assert.ok(injured[2].movementDose < healthy[2].movementDose);
});

test('an attempt takes its first full execution window after receipt, and is bounded to it', () => {
  const request = fact('try-step', '尝试请求', 2, { second: 45, action: '走路', intensity: 1, canWait: false });
  const rows = scenario([request, request], [2, 3, 4, 5]).samples;
  assert.equal(rows[0].movementDose, 0);
  assert.equal(rows[1].movementDose, 0);
  assert.ok(rows[2].movementDose > 0);
  assert.equal(rows[3].movementDose, rows[2].movementDose);
});

test('a mid-minute confirmed sleep preserves the elapsed waking and sleeping portions of fatigue', () => {
  const start = fact('before-bed-motion', '活动', 1, { action: '走路', phase: '开始', intensity: 1 });
  const stop = fact('stop-before-sleep', '活动', 4, { action: '走路', phase: '停止' });
  const sleep = fact('bed', '确认入睡', 4, { second: 30 });
  const timed = scenario([start, stop, sleep], [4, 5, 6]).samples;
  const allAwake = scenario([start, stop], [4, 5, 6]).samples;
  const allAsleep = scenario([start, stop, { ...sleep, second: 0 }], [4, 5, 6]).samples;
  assert.ok(allAsleep[1].systems.运动.exertion < timed[1].systems.运动.exertion);
  assert.ok(timed[1].systems.运动.exertion < allAwake[1].systems.运动.exertion);
  assert.equal(timed[1].sleepDebt < allAwake[1].sleepDebt, true);
});

test('the synthetic boundary rejects an explicitly unconfirmed write', () => {
  assert.throws(() => scenario([{ ...cup, confirmed: false }], [3]), /unconfirmed/);
  assert.deepEqual(scenario([{ ...cup, confirmed: true }], [3]), scenario([cup], [3]));
});

test('ambiguous simultaneous transitions require a source order instead of delivery order', () => {
  const sleep = fact('same-second-sleep', '确认入睡', 2);
  const wake = fact('same-second-wake', '确认醒来', 2);
  assert.throws(() => scenario([wake, sleep], [2, 3]), /sourceOrder/);
  const ordered = [{ ...sleep, sourceOrder: 1 }, { ...wake, sourceOrder: 2 }];
  const natural = scenario(ordered, [2, 3]);
  assert.deepEqual(scenario(ordered.toReversed(), [2, 3]), natural);
  assert.equal(natural.samples[0].asleep, false);
  assert.throws(() => scenario([sleep], [2, 3], {
    replay: { checkpointMinute: 1, lateFacts: [wake] },
  }), /sourceOrder/);
});


test('a composite day restores pending observations in real child processes without altering the old publication', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'synthetic-body-contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = name => join(dir, name);
  const write = (name, value) => writeFileSync(path(name), JSON.stringify(value));
  const cli = fileURLToPath(new URL('./sim-body-scenario.mjs', import.meta.url));
  const invoke = (command, ...paths) => {
    const result = spawnSync(process.execPath, [cli, command, ...paths.map(path)], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const scenarioInput = { mode: 'synthetic', untilMinute: 80, sampleMinutes: [2, 8, 11, 14, 15, 17, 24, 40, 80],
    facts: [
      fact('bed', '确认入睡', 2), fact('late-message', '消息', 8),
      fact('breakfast', '进餐', 12, { water: 200, carb: 40, fat: 4, protein: 15, res: 20, salt: 4 }),
      fact('stand', '姿势', 14, { second: 20, phase: '起身' }),
      fact('start', '活动', 14, { second: 20, action: '走路', phase: '开始', intensity: 1 }),
      fact('stop', '活动', 17, { second: 30, action: '走路', phase: '停止' }),
      fact('cup', '饮水', 17, { second: 10, water: 120 }),
      fact('void', '排尿', 24, { fraction: 0.4 }),
      fact('attempt', '尝试请求', 40, { second: 30, action: '走路', intensity: 0.5, canWait: false }),
    ],
  };
  const lateFacts = [
    fact('ankle', '确认崴脚', 14, { second: 40 }),
    fact('ill', '生病', 13, { second: 20, onset: 0.7 }),
    fact('wake', '确认醒来', 10, { second: 10 }),
  ];
  write('in.json', scenarioInput);
  const first = invoke('--save', 'in.json', 'state-0.json');
  const original = readFileSync(path('state-0.json'), 'utf8');
  write('late.json', { checkpointMinute: 15, lateFacts: [...lateFacts, lateFacts[0]] });
  const deferred = invoke('--correct', 'state-0.json', 'late.json', 'pending.json');
  assert.equal(deferred.replay.status, 'needs_checkpoint');
  assert.deepEqual(deferred.samples, first.samples);
  assert.equal(deferred.pendingFactIds.length, 3);
  write('retry.json', { checkpointMinute: 9, lateFacts: [] });
  const corrected = invoke('--correct', 'pending.json', 'retry.json', 'state-1.json');
  assert.equal(corrected.version, 1);
  assert.deepEqual(corrected.pendingFactIds, []);
  assert.deepEqual(corrected.samples, runBodyScenario({ ...scenarioInput, facts: [...lateFacts, ...scenarioInput.facts] }).samples);
  assert.equal(corrected.samples[1].asleep, true, '消息不确认醒来');
  assert.equal(corrected.samples[2].asleep, false);
  assert.equal(corrected.samples.at(-1).water.drunkMl, 120);
  assert.equal(readFileSync(path('state-0.json'), 'utf8'), original);
  assert.deepEqual(invoke('--read', 'state-1.json').samples, corrected.samples);
  assert.ok(corrected.samples.at(-1).movementDose < first.samples.at(-1).movementDose);
  assert.ok(corrected.samples.at(-1).systems.免疫.course > 0);
  assert.deepEqual(corrected.samples.at(-1).systems.生殖, first.samples.at(-1).systems.生殖);
});

const touch = fact('water-hand', '确认局部水接触', 2, { second: 20, region: '左手', wetness: 50, smoothness: 42 });
const dryHand = fact('dry-hand', '确认局部擦干', 2, { second: 20, region: '左手' });

test('same-second surface writes require evidence of order, independent of delivery', () => {
  for (const facts of [[touch,dryHand], [dryHand,touch],
    [{...touch,sourceOrder:1},{...dryHand,sourceOrder:1}]]) {
    assert.throws(() => scenario(facts, [2,3]), /sourceOrder/);
  }
  const wetFirst = [{...touch,sourceOrder:1},{...dryHand,sourceOrder:2}];
  const dryFirst = [{...touch,sourceOrder:2},{...dryHand,sourceOrder:1}];
  const a = scenario(wetFirst, [2,3]);
  const b = scenario(dryFirst, [2,3]);
  assert.equal(a.samples[1].localSensation.handSmoothness.左手, null);
  assert.equal(b.samples[1].localSensation.handSmoothness.左手, 42);
  assert.deepEqual(scenario([...wetFirst.toReversed(), wetFirst[0]], [2,3]), a);
  assert.deepEqual(scenario(dryFirst.toReversed(), [2,3]), b);
});

test('independent regions, identical writes, and already-dry observations need no imposed order', () => {
  const rightDry = {...dryHand, region:'右手'};
  const equivalentWet = {...touch, id:'another-water-hand', drySmoothness:20};
  const alreadyDry = fact('dry-sample', touch.kind, 2, { second:20, region:'左手', wetness:0 });
  for (const pair of [[touch,rightDry],[touch,equivalentWet],[dryHand,alreadyDry]]) {
    assert.deepEqual(scenario(pair, [2,3]), scenario(pair.toReversed(), [2,3]));
  }
});

test('bound sneeze and waking samples survive reversed delivery at the same second', () => {
  const sleep = fact('sleep', '确认入睡', 1);
  const wake = fact('wake', '确认醒来', 2, {second:20});
  const face = fact('face', '醒转外观观测', 2, {second:20,wakeId:'wake',pressureMark:11});
  const sneeze = fact('sneeze', '确认喷嚏', 2, {second:20,region:'鼻'});
  const sample = {...touch, region:'鼻', sneezeId:'sneeze'};
  const unbound = {...face,id:'orphan-face',wakeId:'other',pressureMark:90};
  const all = [sleep, wake, face, sneeze, sample, unbound];
  const a = scenario(all, [2,3]);
  assert.deepEqual(scenario(all.toReversed(), [2,3]), a);
  assert.equal(a.samples[1].localSensation.sneezeWetness, 50);
  assert.equal(a.samples[1].appearance.wakeFace.pressureMark, 11);
  assert.throws(() => scenario([...all,{...face,id:'competing-face',pressureMark:25}], [2,3]), /sourceOrder/);
});

test('ambiguous local correction preserves a readable publication, ordered retry matches on-time', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'synthetic-local-order-'));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const path = name => join(dir,name);
  const write = (name,value) => writeFileSync(path(name), JSON.stringify(value));
  const cli = fileURLToPath(new URL('./sim-body-scenario.mjs', import.meta.url));
  const run = (command,...paths) => spawnSync(process.execPath,[cli,command,...paths.map(path)],{encoding:'utf8'});
  const read = (command,...paths) => {
    const r=run(command,...paths);
    assert.equal(r.status,0,r.stderr);
    return JSON.parse(r.stdout);
  };
  const orderedTouch = {...touch,sourceOrder:1};
  const orderedDry = {...dryHand,sourceOrder:2};
  write('scenario.json',{mode:'synthetic',untilMinute:5,sampleMinutes:[2,3,5],facts:[orderedTouch]});
  const saved=read('--save','scenario.json','state-0.json');
  const bytes=readFileSync(path('state-0.json'),'utf8');
  write('ambiguous.json',{checkpointMinute:2,lateFacts:[dryHand]});
  const failed=run('--correct','state-0.json','ambiguous.json','failed.json');
  assert.notEqual(failed.status,0);
  assert.match(failed.stderr,/sourceOrder/);
  assert.deepEqual(read('--read','state-0.json'),saved);
  write('ordered.json',{checkpointMinute:2,lateFacts:[orderedDry,orderedDry]});
  const corrected=read('--correct','state-0.json','ordered.json','state-1.json');
  assert.deepEqual(corrected.samples,scenario([orderedDry,orderedTouch],[2,3,5]).samples);
  assert.equal(corrected.version,1);
  assert.equal(readFileSync(path('state-0.json'),'utf8'),bytes);
});

test('commutative same-second voids and intake settle identically without sourceOrder', () => {
  const facts = [
    fact('first-part', '排尿', 200, { second:10, fraction:0.4 }),
    fact('second-part', '排尿', 200, { second:10, fraction:0.7 }),
    fact('cup-at-void', '饮水', 200, { second:10, water:120 }),
  ];
  const result = scenario(facts, [200,201,204]);
  assert.deepEqual(scenario(facts.toReversed(), [200,201,204]), result);
  assert.equal(result.samples[1].water.drunkMl, 120);
  assert.ok(result.samples[1].systems.泌尿.bladderMl < result.samples[0].systems.泌尿.bladderMl);
});

test('same-second waking identity matters only when a sample can attach', () => {
  const wakeA = fact('wake-a', '确认醒来', 2);
  const wakeB = fact('wake-b', '确认醒来', 2);
  const face = fact('wake-a-face', '醒转外观观测', 2, {wakeId:'wake-a',eyeBrightness:48});
  const alreadyAwake = [wakeA,wakeB,face,{...face,id:'another-orphan',eyeBrightness:5}];
  assert.deepEqual(scenario(alreadyAwake, [2,3]),scenario(alreadyAwake.toReversed(), [2,3]));
  const sleep = fact('earlier-sleep', '确认入睡', 1);
  const emptyFace = { ...face, eyeBrightness: undefined };
  const empty = [sleep,wakeA,wakeB,emptyFace];
  assert.deepEqual(scenario(empty,[2,3]), scenario(empty.toReversed(),[2,3]));
  assert.throws(() => scenario([sleep,wakeA,wakeB,face], [2,3]), /sourceOrder/);
  const ordered = scenario([sleep,{...wakeB,sourceOrder:2},face,{...wakeA,sourceOrder:1}], [2,3]);
  assert.equal(ordered.samples[0].appearance.wakeFace.eyeBrightness,48);
});

test('same-region redness compares effective writes while different places remain independent', () => {
  const stimulus = fact('stimulus', '确认局部皮肤刺激', 2, {region:'左手',strength:40,sensitivity:1,halfLifeMin:30});
  const equivalent = {...stimulus,id:'equal-stimulus',strength:20,sensitivity:2};
  const competing = {...equivalent,halfLifeMin:60};
  assert.deepEqual(scenario([stimulus,equivalent],[2,3]),scenario([equivalent,stimulus],[2,3]));
  assert.throws(() => scenario([stimulus,competing],[2,3]),/sourceOrder/);
  const otherRegion = {...competing,region:'右手'};
  assert.deepEqual(scenario([stimulus,otherRegion],[2,3]),scenario([otherRegion,stimulus],[2,3]));
});

const restStart = fact('rest-start', '确认清醒休息开始', 2, {second:10,source:'synthetic-observer'});
const restEnd = fact('rest-end', '确认清醒休息结束', 5, {second:40,source:'synthetic-observer',startId:restStart.id});
const interruptedRest = [
  fact('rest-walk', '活动', 2, {second:40,action:'走路',phase:'开始',intensity:1}),
  fact('rest-walk-stop', '活动', 3, {second:10,action:'走路',phase:'停止'}),
  fact('rest-sleep', '确认入睡', 3, {second:50}),
  fact('rest-message', '消息', 4),
  fact('rest-wake', '确认醒来', 4, {second:20}),
];

test('confirmed rest counts exact awake stationary seconds, excluding activity and sleep', () => {
  const facts = [restStart, restEnd, ...interruptedRest];
  const times = [2,3,4,5,6,7];
  const result = scenario(facts, times);
  assert.deepEqual(result.samples.map(s => s.awakeRest?.confirmedSeconds ?? null), [null,30,70,110,150,150]);
  assert.equal(result.samples[2].asleep, true);
  assert.equal(result.samples[5].awakeRest.recoveryRate, null);
  const baseline = scenario(interruptedRest, times);
  assert.deepEqual(result.samples.map(({awakeRest,...row}) => row), baseline.samples);
});

test('late rest bounds can arrive out of order and do not count twice on replay', () => {
  const times = [2,3,4,5,6,7];
  const original = scenario([...interruptedRest,restEnd],times);
  assert.ok(original.samples.every(s => s.awakeRest === undefined), 'a release alone does not establish rest');
  const direct = scenario([...interruptedRest,restStart,restEnd],times);
  const replay = scenario([...interruptedRest,restEnd],times,{
    replay:{checkpointMinute:2,lateFacts:[restEnd,restStart,restStart]},
  });
  assert.equal(replay.replay.status,'published');
  assert.deepEqual(replay.samples,direct.samples);
  assert.deepEqual(replay.replay.previousSamples,original.samples);
  assert.deepEqual(scenario([restEnd,restStart,...interruptedRest].reverse(),times),direct);
});

test('rest needs a source and an identified start; tied boundaries have zero duration', () => {
  assert.throws(() => scenario([{...restStart,source:''}],[3]), /source/);
  assert.throws(() => scenario([{...restEnd,startId:null}],[6]), /startId/);
  const tied = {...restEnd,at:restStart.at,second:restStart.second};
  const result = scenario([tied,restStart],[2,3,4]);
  assert.equal(result.samples.at(-1).awakeRest.confirmedSeconds,0);
  const seated = fact('only-sitting','姿势',2,{phase:'坐下'});
  assert.ok(scenario([seated],[3]).samples[0].awakeRest === undefined);
});

test('overlapping confirmed rest windows count their union without multiplying seconds', () => {
  const secondStart = {...restStart,id:'another-rest',at:3,second:20,source:'second-observer'};
  const secondEnd = {...restEnd,id:'another-end',at:6,second:0,startId:secondStart.id};
  const singleLong = {...restEnd,at:6,second:0};
  const times = [2,3,4,5,6,7];
  const union = scenario([restEnd,secondEnd,restStart,secondStart,...interruptedRest],times);
  const single = scenario([restStart,singleLong,...interruptedRest],times);
  assert.deepEqual(union.samples,single.samples);
  assert.equal(union.samples.at(-1).awakeRest.confirmedSeconds,170);
  assert.throws(() => scenario([restStart,{...restEnd,at:1}],[3]), /at or before/);
});

// ---- 局部感染入口：先写反例，旧实现（validateFact 剥掉 path）必须失败 ----
const illness = (id, onset, path) => fact(id, '生病', 1, { onset, ...(path && { path }) });

test('a local illness keeps course healthy but publishes lymph from the existing immune state', () => {
  const systemic = scenario([illness('sys', 0.9)], [2, 180]).samples;
  const explicit = scenario([illness('exp', 0.9, 'systemic')], [2, 180]).samples;
  const local = scenario([illness('loc', 0.9, 'local')], [2, 180]).samples;
  assert.deepEqual(explicit, systemic, 'explicit systemic normalizes to the old fact');
  assert.deepEqual(Object.keys(systemic.at(-1).systems.免疫), ['course'], 'old default snapshot is unchanged');
  assert.equal(local.at(-1).systems.免疫.course, 0, 'local illness must not drive systemic course');
  assert.deepEqual(Object.keys(local.at(-1).systems.免疫).sort(), ['course','lymphFlow','lymphNodeSwelling']);
  assert.ok(local.at(-1).systems.免疫.lymphFlow > 1, 'local lymph flow rises above rest');
  assert.ok(local.at(-1).systems.免疫.lymphNodeSwelling > 0, 'local node swelling rises above rest');
  assert.ok(systemic.at(-1).systems.免疫.course > 0.7, 'systemic illness still drives course');
  assert.ok(local.at(-1).systems.消化.hunger > systemic.at(-1).systems.消化.hunger,
    'local illness leaves appetite alone');
});

test('illness path validates locally, dedups by id and conflicts when the path changes', () => {
  const local = illness('same', 0.9, 'local');
  assert.deepEqual(scenario([local, local], [2, 180]), scenario([local], [2, 180]));
  assert.throws(() => scenario([illness('bad', 0.9, 'bogus')], [2]), /path/);
  assert.throws(() => scenario([fact('bad', '生病', 1, { onset: 0.9, path: null })], [2]), /path/);
  assert.throws(() => scenario([local, illness('same', 0.9)], [2]), /同 ID 冲突/);
  assert.deepEqual(scenario([illness('n', 0.9)], [2, 180]), scenario([illness('n', 0.9, 'systemic')], [2, 180]));
});

test('simultaneous illness facts order only when the same slot competes', () => {
  const localStrong = illness('l', 0.9, 'local');
  const systemicStrong = illness('s', 0.7);
  const bothPositive = scenario([localStrong, systemicStrong], [2, 3]);
  assert.deepEqual(scenario([systemicStrong, localStrong], [2, 3]), bothPositive,
    'two positive slots commute without an antigen');
  const localWeak = illness('l2', 0.4, 'local');
  assert.throws(() => scenario([localStrong, localWeak], [2, 3]), /sourceOrder/);
  const sameBranch = [{ ...localStrong, sourceOrder: 1 }, { ...localWeak, sourceOrder: 2 }];
  assert.deepEqual(scenario(sameBranch.toReversed(), [2, 3]), scenario(sameBranch, [2, 3]));
  const localZero = illness('l0', 0, 'local');
  assert.throws(() => scenario([localZero, systemicStrong], [2, 3]), /sourceOrder/);
  const crossBranch = [{ ...localZero, sourceOrder: 1 }, { ...systemicStrong, sourceOrder: 2 }];
  assert.deepEqual(scenario(crossBranch.toReversed(), [2, 3]), scenario(crossBranch, [2, 3]));
});

test('a local illness survives journal correction and duplicate resends in separate processes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'synthetic-local-illness-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = name => join(dir, name);
  const write = (name, value) => writeFileSync(path(name), JSON.stringify(value));
  const cli = fileURLToPath(new URL('./sim-body-scenario.mjs', import.meta.url));
  const run = (command, ...paths) => spawnSync(process.execPath, [cli, command, ...paths.map(path)], { encoding: 'utf8' });
  const read = (command, ...paths) => {
    const r = run(command, ...paths);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const localIll = fact('local-ill', '生病', 2, { second: 10, onset: 0.9, path: 'local' });
  const lateLocal = fact('late-local', '生病', 2, { second: 20, onset: 0.6, path: 'local' });
  const minutes = [2, 3, 5, 40];
  const expected = scenario([localIll, lateLocal], minutes).samples;
  assert.equal(expected.at(-1).systems.免疫.course, 0);
  assert.ok(expected.at(-1).systems.免疫.lymphFlow > 1);
  write('in.json', { mode:'synthetic', untilMinute:40, sampleMinutes:minutes, facts:[localIll, localIll] });
  const saved = read('--save', 'in.json', 'state-0.json');
  assert.deepEqual(saved.samples, scenario([localIll], minutes).samples, 'resending the same local id dedups');
  const bytes0 = readFileSync(path('state-0.json'), 'utf8');
  write('late.json', { checkpointMinute:5, lateFacts:[lateLocal, lateLocal] });
  const deferred = read('--correct', 'state-0.json', 'late.json', 'pending.json');
  assert.equal(deferred.replay.status, 'needs_checkpoint');
  assert.deepEqual(deferred.pendingFactIds, ['late-local']);
  assert.deepEqual(deferred.samples, saved.samples);
  write('retry.json', { checkpointMinute:0, lateFacts:[] });
  const corrected = read('--correct', 'pending.json', 'retry.json', 'state-1.json');
  assert.equal(corrected.replay.status, 'published');
  assert.equal(corrected.version, 1);
  assert.deepEqual(corrected.samples, expected, 'an earlier checkpoint matches the on-time sample');
  assert.equal(readFileSync(path('state-0.json'), 'utf8'), bytes0, 'old publication bytes are untouched');
  assert.deepEqual(read('--read', 'state-1.json').samples, corrected.samples);
  write('again.json', { checkpointMinute:0, lateFacts:[lateLocal] });
  const repeated = read('--correct', 'state-1.json', 'again.json', 'state-2.json');
  assert.equal(repeated.replay.status, 'duplicate');
  assert.equal(repeated.version, 1);
  assert.deepEqual(repeated.samples, corrected.samples, 'a repeated new version never changes samples');
});

test('local lymph swelling stays observable after the confirmed local load ends', () => {
  const start = fact('local-start', '生病', 2, { onset: 0.9, path: 'local' });
  const clear = fact('local-clear', '生病', 30, { onset: 0, path: 'local' });
  const [before, active, cleared, cooling] = scenario([start, clear], [1, 29, 31, 60]).samples
    .map(row => row.systems.免疫);
  assert.deepEqual(before, { course: 0 });
  assert.ok(active.lymphNodeSwelling > 0);
  assert.equal(cleared.lymphFlow, 1, 'without local load the modeled lymph flow returns to baseline');
  assert.ok(cleared.lymphNodeSwelling > 0, 'node swelling has its own recovery time');
  assert.ok(cooling.lymphNodeSwelling > 0 && cooling.lymphNodeSwelling < cleared.lymphNodeSwelling);
});

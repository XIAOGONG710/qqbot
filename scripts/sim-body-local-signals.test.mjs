import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, apply, read, onSleep, onWake, kind } from './sim-body-local-signals.mjs';
import { step, initial as neuralInitial } from './sim-body-neural.mjs';

const e = (kind, at, data = {}) => ({ kind, at, id: String(at), ...data });
test('B01: hand contact never comes from drinking; unknown is not dry', () => {
  const s = initial();
  assert.deepEqual(apply(s, e('饮水', 1, { water: 200 })), s);
  const wet = apply(s, e(kind.touch, 2, { region: '左手', wetness: 70, smoothness: 35 }));
  assert.deepEqual(read(wet, 2).handSmoothness, { 左手: 35, 右手: null });
  const unknown = apply(wet, e(kind.touch, 3, { region: '右手', wetness: 70 }));
  assert.equal(read(unknown, 3).handSmoothness.右手, null);
  const dried = apply(wet, e(kind.dry, 3, { region: '左手' }));
  assert.equal(read(dried, 3).handSmoothness.左手, null);
  assert.equal(read(wet, 2).handSmoothness.左手, 35);
});

test('B02: redness is local, depends on known sensitivity and decays after onset', () => {
  const fixture = e(kind.skinStimulus, 1, { region: '左前臂', strength: 30, sensitivity: 1, halfLifeMin: 10 });
  const ordinary = apply(initial(), fixture);
  const sensitive = apply(initial(), { ...fixture, sensitivity: 2 });
  assert.deepEqual(read(sensitive, 1).skinRedness, { 左前臂: 60 });
  assert.equal(read(ordinary, 1).skinRedness.左前臂, 30);
  assert.equal(read(sensitive, 11).skinRedness.左前臂, 30);
  assert.equal(read(apply(initial(), { ...fixture, sensitivity: undefined }), 1).skinRedness.左前臂, null);
  assert.deepEqual(read(initial(), 1).skinRedness, {});
});

test('B03: sneeze intention is not a sneeze; wetness requires localized evidence', () => {
  const s = initial();
  assert.equal(read(apply(s, e('想打喷嚏', 1)), 1).sneezeWetness, null);
  const sneeze = apply(s, e(kind.sneeze, 2, { region: '鼻周', id: 'a' }));
  assert.equal(read(sneeze, 2).sneezeAt, 2);
  assert.equal(read(sneeze, 2).sneezeWetness, null);
  const touch = e(kind.touch, 3, { region: '鼻周', wetness: 55, sneezeId: 'a' });
  assert.equal(read(apply(sneeze, { ...touch, sneezeId: 'other' }), 3).sneezeWetness, null);
  const prematurelyLinked = apply(initial(), { ...touch, at: 1 });
  assert.equal(read(apply(prematurelyLinked, e(kind.sneeze, 2, { region: '鼻周', id: 'a' })), 3).sneezeWetness, null);
  const wet = apply(sneeze, touch);
  assert.equal(read(wet, 3).sneezeWetness, 55);
  assert.equal(read(apply(wet, e(kind.dry, 4, { region: '鼻周' })), 4).sneezeWetness, 0);
  assert.equal(read(apply(wet, e(kind.sneeze, 4, { region: '鼻周' })), 4).sneezeWetness, null);
});

test('B04: strain is independent of pain and missing differs from zero', () => {
  const sample = e(kind.tension, 1, { value: 40 });
  assert.equal(read(initial(), 1, { phase: 'menstrual', dysmenorrheaPain: 90 }).menstrualTightness, null);
  assert.equal(read(apply(initial(), sample), 1, { phase: 'menstrual', dysmenorrheaPain: 0 }).menstrualTightness, 40);
  assert.equal(read(apply(initial(), sample), 1, { phase: 'menstrual', dysmenorrheaPain: 90 }).menstrualTightness, 40);
  assert.equal(read(apply(initial(), { ...sample, value: 0 }), 1, { phase: 'menstrual' }).menstrualTightness, 0);
  assert.equal(read(apply(initial(), sample), 2, { phase: 'menstrual' }).menstrualTightness, null);
  assert.equal(read(apply(initial(), sample), 1, { phase: 'follicular' }).menstrualTightness, null);
});

test('B05: confirmed sleep anchors dawn signals, without reseeding on repeated wakes', () => {
  const four = onWake(onSleep(initial(), 1), 241, 'w');
  const repeat = onWake(four, 242, 'b');
  const eight = onWake(onSleep(initial(), 1), 481, 'w');
  assert.equal(read(onWake(initial(), 1, 'orphan'), 1).eyePuffiness, null);
  assert.equal(read(apply(onSleep(initial(), 1), e('消息', 241)), 241).eyePuffiness, null);
  assert.equal(read(four, 241).eyePuffiness, 80);
  assert.equal(read(repeat, 361).eyePuffiness.toFixed(2), '7.26');
  assert.equal(read(eight, 481).eyePuffiness, 0);
  assert.equal(read(onSleep(four, 300), 301).eyePuffiness, null);
  const face = e(kind.face, 241, { wakeId: 'w', pressureMark: 20, eyeBrightness: 50 });
  assert.deepEqual(read(four, 241).wakeFace, { pressureMark: null, eyeBrightness: null });
  assert.deepEqual(read(apply(four, face), 241).wakeFace, { pressureMark: 20, eyeBrightness: 50 });
  assert.deepEqual(read(apply(four, face), 242).wakeFace, { pressureMark: null, eyeBrightness: null });
  assert.deepEqual(read(apply(four, { ...face, wakeId: 'other' }), 241).wakeFace, { pressureMark: null, eyeBrightness: null });
});

test('B06: neural feedback enters exactly once and independently of motor intent', () => {
  const s = neuralInitial();
  const a = step(s, { stress: 0.3, exertionFeedback: 0.5, motorCommand: 0.2 });
  const b = step(s, { stress: 0.5, motorCommand: 0.2 });
  const c = step(s, { stress: 0.3, exertionFeedback: 0, motorCommand: 0.2 });
  assert.equal(a.sym, b.sym);
  assert.equal(a.par, b.par);
  assert.ok(a.sym > c.sym);
  assert.equal(a.motorCommand, c.motorCommand);
  assert.equal(s.motorCommand, 0);
});

test('B01/B03: derive local outputs from separate physical inputs, never from drinking', () => {
  const hand = apply(initial(), e(kind.touch, 1, { region: '右手', wetness: 50, drySmoothness: 20, wetSmoothness: 60 }));
  assert.equal(read(hand, 1).handSmoothness.右手, 40);
  const noWetness = apply(initial(), e(kind.touch, 1, { region: '右手', drySmoothness: 20, wetSmoothness: 60 }));
  assert.equal(read(noWetness, 1).handSmoothness.右手, null);
  const sneeze = apply(initial(), e(kind.sneeze, 1, { id: 's', region: '鼻周' }));
  const patch = { region: '鼻周', sneezeId: 's', surfaceWater: 2, wettedArea: 4, referenceWaterPerArea: 1 };
  assert.equal(read(apply(sneeze, e(kind.touch, 2, patch)), 2).sneezeWetness, 50);
  assert.equal(read(apply(sneeze, e(kind.touch, 2, { ...patch, wettedArea: 0 })), 2).sneezeWetness, null);
});

test('B04/B05: tension, pressure marks and eye brightness have independent causal inputs', () => {
  const t = apply(initial(), e(kind.tension, 1, { load: 3, restingLoad: 1, fullScaleDelta: 4 }));
  assert.equal(read(t, 1, { phase: 'menstrual' }).menstrualTightness, 50);
  const waking = onWake(onSleep(initial(), 1), 241, 'w');
  const face = apply(waking, e(kind.face, 241, { wakeId: 'w', contactDose: 2, fullScaleContactDose: 5,
    relativeEyeOpening: 0.5, relativeEyeHighlight: 0.8 }));
  assert.deepEqual(read(face, 241).wakeFace, { pressureMark: 40, eyeBrightness: 40 });
  assert.equal(read(face, 241).eyePuffiness, read(waking, 241).eyePuffiness);
  assert.deepEqual(read(apply(waking, e(kind.face, 241, { wakeId: 'w', contactDose: 0, fullScaleContactDose: 5 })), 241).wakeFace,
    { pressureMark: 0, eyeBrightness: null });
});

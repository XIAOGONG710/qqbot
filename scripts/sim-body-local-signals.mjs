// Offline body boundary only. Local observations never create an intake, disease,
// behavior, or physiological quantity in another ledger. Identity/replay belongs
// to the day simulator's confirmed fact log, not a second event log here.
export const kind = Object.freeze({
  touch: '确认局部水接触', dry: '确认局部擦干', skinStimulus: '确认局部皮肤刺激',
  sneeze: '确认喷嚏', tension: '下腹张力观测', face: '醒转外观观测',
});
const score = (v) => Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
const nonnegative = (v) => Number.isFinite(v) && v >= 0;
const regionOf = (e) => typeof e.region === 'string' && e.region.length > 0 ? e.region : null;
const regionSet = (map, region, value) => ({ ...map, [region]: value });
const positive = (v) => Number.isFinite(v) && v > 0;
const unit = (v) => nonnegative(v) && v <= 1;
const normalized = (v, ref) => nonnegative(v) && positive(ref) ? 100 * Math.min(1, v / ref) : null;

// These are optional synthetic transfer functions, not default physiology.
// Each requires both the physical input and a local scale on the observation.
function wetnessFrom(e) {
  if (!positive(e.wettedArea)) return null;
  return normalized(nonnegative(e.surfaceWater) ? e.surfaceWater / e.wettedArea : null, e.referenceWaterPerArea);
}
function smoothnessFrom(e, wetness) {
  const dry = score(e.drySmoothness);
  const wet = score(e.wetSmoothness);
  return wetness === null || dry === null || wet === null ? null : dry + (wet - dry) * wetness / 100;
}
function tensionFrom(e) {
  return nonnegative(e.load) && nonnegative(e.restingLoad)
    ? normalized(Math.max(0, e.load - e.restingLoad), e.fullScaleDelta) : null;
}
function eyeBrightnessFrom(e) {
  return unit(e.relativeEyeOpening) && unit(e.relativeEyeHighlight)
    ? 100 * (e.relativeEyeOpening * e.relativeEyeHighlight) : null;
}

export function initial() {
  return { surface: {}, redness: {}, sneeze: null, tension: null,
    sleepAt: null, wake: null, face: null };
}

// Called only on the accepted sleep/wake transitions, or with a confirmed
// transition in the independent fixture. Other events cannot reset the peak.
export function onSleep(s, at, exact = true) {
  if (s.sleepAt !== null) return s;
  return { ...s, sleepAt: { at, exact }, wake: null, face: null };
}

export function onWake(s, at, id, exact = true) {
  if (!s.sleepAt || at < s.sleepAt.at) return s;
  const hours = exact && s.sleepAt.exact && at > s.sleepAt.at ? (at - s.sleepAt.at) / 60 : null;
  const peak = hours === null ? null : 100 * Math.min(1, Math.max(0, 0.8 * (8 - hours) / 4));
  return { ...s, sleepAt: null, wake: { at, id, peak }, face: null };
}

// Apply only already-confirmed synthetic facts. Absent values stay unknown.
export function apply(s, e) {
  const region = regionOf(e);
  switch (e.kind) {
    case kind.touch:
    case kind.dry: {
      if (!region) return s;
      const dried = e.kind === kind.dry;
      const previous = Object.hasOwn(s.surface, region) ? s.surface[region] : null;
      const wetness = dried ? 0 : score(e.wetness) ?? wetnessFrom(e);
      const sample = { at: dried ? previous?.at ?? null : e.at, wetness,
        smoothness: dried ? null : score(e.smoothness) ?? smoothnessFrom(e, wetness),
        sneezeId: dried ? previous?.sneezeId ?? null : e.sneezeId ?? null };
      return { ...s, surface: regionSet(s.surface, region, sample) };
    }
    case kind.skinStimulus: {
      if (!region) return s;
      const strength = score(e.strength);
      const valid = strength !== null && nonnegative(e.sensitivity) && Number.isFinite(e.halfLifeMin) && e.halfLifeMin > 0;
      const onset = valid ? Math.min(100, strength * e.sensitivity) : null;
      return { ...s, redness: regionSet(s.redness, region, { at: e.at, onset, halfLifeMin: valid ? e.halfLifeMin : null }) };
    }
    case kind.sneeze:
      return { ...s, sneeze: { at: e.at, id: e.id, region } };
    case kind.tension:
      return { ...s, tension: { at: e.at, value: score(e.value) ?? tensionFrom(e) } };
    case kind.face:
      if (!s.wake || e.wakeId !== s.wake.id || e.at !== s.wake.at) return s;
      return { ...s, face: {
        pressureMark: score(e.pressureMark) ?? normalized(e.contactDose, e.fullScaleContactDose),
        eyeBrightness: score(e.eyeBrightness) ?? eyeBrightnessFrom(e),
      } };
    default:
      return s;
  }
}

export function read(s, now, { phase } = {}) {
  // A point sample is visible on its first minute boundary, not before it.
  const current = (at) => at !== undefined && at > now - 1 && at <= now;
  const waking = s.wake && s.wake.at <= now ? s.wake : null;
  const sneeze = s.sneeze && s.sneeze.at <= now ? s.sneeze : null;
  const sample = sneeze && Object.hasOwn(s.surface, sneeze.region) ? s.surface[sneeze.region] : null;
  return {
    handSmoothness: { 左手: s.surface.左手?.smoothness ?? null, 右手: s.surface.右手?.smoothness ?? null },
    skinRedness: Object.fromEntries(Object.entries(s.redness).map(([region, v]) =>
      [region, v.onset === null || now < v.at ? null : v.onset * 2 ** (-(now - v.at) / v.halfLifeMin)])),
    sneezeAt: sneeze?.at ?? null,
    sneezeWetness: sample && sample.at >= sneeze.at && sample.sneezeId === sneeze.id ? sample.wetness : null,
    menstrualTightness: phase === 'menstrual' && current(s.tension?.at) ? s.tension.value : null,
    eyePuffiness: waking && waking.peak !== null ? waking.peak * Math.exp(-(now - waking.at) / 50) : null,
    wakeFace: current(waking?.at) && s.face ? { ...s.face } : { pressureMark: null, eyeBrightness: null },
  };
}

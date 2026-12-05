import assert from 'node:assert/strict';
import { simulate, TOL } from './sim-body-watersalt.mjs';

// Berry et al. (2020), doi:10.3390/nu12051502, Table 4 and Fig. 1.
// Pre-study urine is collected on arrival; the pre-drink blood sample follows a wait.
const drinkEnd = 100;
const bloodBefore = 70;
const times = [-30, 0, 30, 60, 120, 180, 240];
const serum = [291, 288, 287, 287, 291, 291, 292];
const urineOsm = [511, 308, null, 144, 113, 305, 465];
const clearance = [null, 3, null, 6, 4, 1, -1];
const options = {
  duration: 340,
  drinks: [{ t: 1, water: 500 }, ...[71, 79, 86, 94].map((t) => ({ t, water: 250 }))],
  meal: null,
  sweat: null,
  voids: [60, 100, 160, 220, 280, 340],
};
const original = simulate({ ...options, trace: true });
const { feedbackTrace, ...withoutTrace } = original;
assert.deepEqual(withoutTrace, simulate(options));

function serumInput(offset) {
  const samples = Array(options.duration + 1);
  for (let i = 1; i < times.length; i++) {
    const from = drinkEnd + times[i - 1];
    const to = drinkEnd + times[i];
    for (let minute = from; minute <= to; minute++) {
      samples[minute] = serum[i - 1] + (serum[i] - serum[i - 1]) * (minute - from) / (to - from) + offset;
    }
  }
  return samples;
}

const comparisons = {
  default: original,
  pool: simulate({ ...options, centralMode: 'pool', trace: true }),
  serumDelta: simulate({ ...options, feedbackOsmSeries: serumInput(original.rows[bloodBefore].osm - serum[0]), trace: true }),
  serumAbsolute: simulate({ ...options, feedbackOsmSeries: serumInput(0), trace: true }),
};
const preloadOnly = simulate({ ...options, drinks: options.drinks.slice(0, 1) });
const rounded = (n) => +n.toFixed(2);
console.table(times.map((rel, index) => {
  const minute = drinkEnd + rel;
  const row = original.rows[minute];
  const voidIndex = options.voids.indexOf(minute);
  const windowFlow = voidIndex > 0
    ? original.voidsLog[voidIndex].water / (minute - options.voids[voidIndex - 1])
    : null;
  return {
    minute: rel, serum: serum[index], modelOsm: rounded(row.osm),
    challengeAbsorbedMl: rounded((rel < 0 ? 0 : 1000) - row.giWater + preloadOnly.rows[minute].giWater),
    centralVsPrePct: rounded(100 * (row.centralWater / original.rows[bloodBefore].centralWater - 1)),
    adh: rounded(feedbackTrace[minute].adhNorm), urineOsm: urineOsm[index],
    clearance: clearance[index], modelClearanceUpperBound: windowFlow === null ? null : rounded(windowFlow),
  };
}));

const hourly = Object.entries(comparisons).map(([mode, run]) => {
  assert.ok(Math.max(run.maxErrWhole, run.maxErrPool, run.maxErrBladder) < TOL);
  assert.deepEqual(run.rows.map(({ giWater }) => giWater), original.rows.map(({ giWater }) => giWater));
  const [h1, h2, h3, h4] = run.voidsLog.slice(2).map(({ water }) => water);
  return { mode, hour1: rounded(h1), hour2: rounded(h2), hour3: rounded(h3), hour4: rounded(h4) };
});
console.table(hourly);
assert.ok(hourly[0].hour2 / 60 < clearance[times.indexOf(120)]);
assert.ok(hourly[2].hour2 / 60 > clearance[times.indexOf(120)]);
console.log('通过逐分钟水盐守恒与第二小时自由水清除上界检查。模型尿渗透压和实际自由水清除留空。');

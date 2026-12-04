// External benchmark only. Run with a local PineTime archive from the documented public source.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { simulate } from './sim-body-circulation.mjs';

const response = { gain: 25, riseSeconds: 40, fallSeconds: 60 };
const protocol = {
  dayMode: true, standAt: 301, until: 1500,
  activityOf: (second) => second > 300 && second <= 1200 ? 1 : 0,
  postureOf: (second) => second <= 300 ? '静坐' : second <= 1200 ? '走动' : '站',
};
const lagged = simulate({ ...protocol, exerciseResponse: response });
assert.ok(lagged.rows[1200].exerciseHr > lagged.rows[1299].exerciseHr,
  'exercise heart-rate contribution must persist and decay after the walk');
const checkpoint = simulate({ ...protocol, exerciseResponse: response, until: 1000 });
const resumed = simulate({ ...protocol, from: JSON.parse(JSON.stringify(checkpoint.state)) });
assert.deepEqual([...checkpoint.rows, ...resumed.rows], lagged.rows, 'exercise recovery survives a checkpoint');

const archive = process.argv[2];
if (archive) {
  const members = execFileSync('tar', ['-tf', archive], { encoding: 'utf8' }).split(/\r?\n/);
  // Dataset schedule uses Equivital's recorded clock. Only the first walk/break is scored.
  const starts = ['12:31:10', '09:58:53', '10:51:32', '13:20:00', '12:06:40', '09:58:51'];
  const cohorts = starts.map((start, index) => {
    const participant = `P${index + 1}`;
    const filename = members.find((member) => member.endsWith(`/data_merged/${participant}_0.json`));
    assert.ok(filename, `missing ${participant} session`);
    const raw = JSON.parse(execFileSync('tar', ['-xOf', archive, filename], {
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    }));
    const [h, m, s] = start.split(':').map(Number);
    const startSecond = h * 3600 + m * 60 + s;
    const rows = raw.flatMap((row) => {
      const second = Math.floor(row.equiv_ts / 1000) % 86400 - startSecond;
      return Number.isFinite(row.equiv_hr) && second > 0 && second <= 1500
        ? [[second, row.equiv_hr]] : [];
    });
    const rest = rows.filter(([second]) => second >= 60 && second < 300);
    const activity = rows.filter(([second]) => second > 300 && second <= 1200);
    const recovery = rows.filter(([second]) => second > 1200);
    assert.ok(rest.length >= 15 && activity.length >= 65 && recovery.length >= 15, `insufficient matched data: ${participant}`);
    const origin = rest.reduce((total, [, hr]) => total + hr, 0) / rest.length;
    return [activity, recovery].map((phase) => phase.map(([second, hr]) => [second, hr - origin]));
  });
  const train = [0, 1, 3, 5].map((offset) => cohorts[offset]);
  const heldOut = [2, 4].map((offset) => cohorts[offset]);

  function score(parameters, cohort) {
    const rows = simulate({ ...protocol, exerciseResponse: parameters }).rows;
    const origin = rows.slice(59, 299).reduce((sum, row) => sum + row.hr, 0) / 240;
    const phaseMse = [0, 1].map((phase) => cohort.reduce((total, person) => {
      const points = person[phase];
      const mse = points.reduce((sum, [second, observed]) => sum + (rows[second - 1].hr - origin - observed) ** 2, 0);
      return total + mse / points.length;
    }, 0) / cohort.length);
    return { total: Math.sqrt((phaseMse[0] + phaseMse[1]) / 2), recovery: Math.sqrt(phaseMse[1]) };
  }

  let best = null;
  for (const riseSeconds of [12, 25, 45, 70, 110, 160, 240]) {
    for (const fallSeconds of [12, 25, 45, 70, 110, 170, 240]) {
      for (let gain = 6; gain <= 50; gain += 2) {
        const parameters = { gain, riseSeconds, fallSeconds };
        const error = score(parameters, train).total;
        if (best === null || error < best.error) best = { parameters, error };
      }
    }
  }

  const baseline = score(null, heldOut);
  const fitted = score(best.parameters, heldOut);
  assert.ok(fitted.total < baseline.total, 'held-out error should improve');
  console.log(`PineTime first 5 km/h walk: 4 fit participants / 2 separate evaluation participants, relative to each resting baseline.`);
  console.log(`Fit parameters ${JSON.stringify(best.parameters)}; held-out RMSE ${baseline.total.toFixed(2)} → ${fitted.total.toFixed(2)} bpm; recovery ${baseline.recovery.toFixed(2)} → ${fitted.recovery.toFixed(2)} bpm.`);
} else {
  console.log('Exercise lag and checkpoint self-check passed. Supply the public dataset archive for empirical comparison.');
}

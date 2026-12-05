import assert from 'node:assert/strict';
import { simulate, TOL } from './sim-body-watersalt.mjs';

function protocol({ window, aliquots, preload = 0, hours }) {
  const end = preload + window;
  return {
    end,
    options: {
      duration: end + hours * 60,
      drinks: [
        ...(preload ? [{ t: 1, water: 500 }] : []),
        ...aliquots.map((t) => ({ t: preload + t, water: 250 })),
      ],
      meal: null,
      sweat: null,
      voids: [
        ...(preload ? [preload] : []),
        ...(end ? [end] : []),
        ...Array.from({ length: hours }, (_, i) => end + (i + 1) * 60),
      ],
    },
  };
}

function check(label, schema, observed = null, urineScale = 1) {
  const { end, options } = schema;
  const defaults = simulate({ ...options, urineScale });
  const withoutVoids = simulate({ ...options, urineScale, voids: [] });
  assert.deepEqual(defaults.producedPerMinute, withoutVoids.producedPerMinute);
  assert.deepEqual(defaults.rows.map((row) => row.availableWater),
    withoutVoids.rows.map((row) => row.availableWater));
  console.log(label, observed ? '观测每小时约 ' + observed.join(' / ') + ' g' : '');

  const runs = {};
  for (const centralMode of ['fixed', 'pool']) {
    const { feedbackTrace, ...run } = simulate({ ...options, urineScale, centralMode, trace: true });
    if (centralMode === 'fixed') assert.deepEqual(run, defaults);
    assert.equal(feedbackTrace.length, options.duration + 1);
    assert.ok(Math.max(run.maxErrWhole, run.maxErrPool, run.maxErrBladder) < TOL);
    assert.deepEqual(run.voidsLog.map(({ t }) => t), options.voids);
    let previous = 0;
    for (const { t, water, salt } of run.voidsLog) {
      const produced = run.producedPerMinute.slice(previous, t);
      assert.ok(Math.abs(produced.reduce((sum, row) => sum + row.water, 0) - water) < TOL);
      assert.ok(Math.abs(produced.reduce((sum, row) => sum + row.salt, 0) - salt) < TOL);
      previous = t;
    }
    runs[centralMode] = run.voidsLog.filter(({ t }) => t > end).map(({ water }) => water);
    console.table(run.voidsLog.map(({ t, water }) => {
      const state = run.rows[t];
      const feedback = feedbackTrace[t];
      return {
        mode: centralMode,
        minute: t - end,
        voidMl: +water.toFixed(1),
        availableMl: +state.availableWater.toFixed(1),
        centralMl: +state.centralWater.toFixed(1),
        centralSalt: +state.centralSalt.toFixed(2),
        totalSalt: +state.availableSalt.toFixed(2),
        osm: +state.osm.toFixed(2),
        adhTarget: +feedback.adhTarget.toFixed(3),
        adh: +feedback.adhNorm.toFixed(3),
      };
    }));
  }
  return runs;
}

// Observations are approximate chart differences, after subtracting collection at drink completion.
// Rodríguez-Sánchez thesis Ch. 4b, Figs. 4-6 and 4-7; Berry et al., 10.3390/nu12051502, Figs. 1–2.
const hourly60 = { window: 60, aliquots: [1, 16, 31, 46] };
check('办公室 60 分钟；饮后仅两小时', protocol({ ...hourly60, preload: 60, hours: 2 }), [430, 140]);
check('Berry 30 分钟；补水与 7.5 分钟间隔取分钟近似',
  protocol({ window: 30, aliquots: [1, 9, 16, 24], preload: 70, hours: 4 }), [480, 400, 170]);
const historical = protocol({ ...hourly60, hours: 3 });
check('历史协议，默认倍率', historical);
const { fixed, pool } = check('历史倍率 2.77 仅复现，未拟合', historical, null, 2.77);
assert.ok(fixed[2] > fixed[1] && pool[2] < pool[1], '只换中心目标应能消掉旧场景第三小时回升');
const fasting = check('无输入对照', protocol({ window: 0, aliquots: [], hours: 4 }));
assert.ok(fasting.fixed[3] > fasting.fixed[1] && fasting.pool[3] < fasting.pool[1]);
console.log('通过：默认路径等价、排尿时点不改变产尿、水盐三账守恒、两项反馈诊断复现。');

// 生活参数表（硬编码改造第六批「生活、兴趣、注意力（F、B）」）：默认值和改造前写死的逐个相同、严格解析、
// 裁判和选择器读同一组上下限、另开进程设 QQBOT_LIFE_PARAMS 真的改到裁判 / 早睡 / 先缓一缓。
// 只用合成角色卡和临时文件；不读真实角色资料、不连模型和网络。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EARLY_BED_MINUTES } from '../src/life/actions.ts';
import {
    flexibleMinutes, FLEXIBLE_KEYS, LIFE_PARAM_DEFAULTS, LIFE_PARAM_KEYS, LIFE_PARAM_SPECS, LIFE_PARAMS, LIFE_PARAMS_RESULT,
    lifeParamsLine, lifeParamsLogLine, loadLifeParams, resolveLifeParams, type LifeParamKey,
} from '../src/life/life-params.ts';
import { motivate } from '../src/world/life-selector.ts';
import { ENV_SETTINGS } from '../src/platform/features.ts';

const here = dirname(fileURLToPath(import.meta.url));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), 'qqbot-life-params-')); dirs.push(dir); return dir; };

/** 改造前写死在各处的数（逐个抄下来的，默认值必须和它们一模一样） */
const BEFORE: Record<LifeParamKey, number> = {
    studyMinutes: 60, studyMinMinutes: 25, studyMaxMinutes: 120,
    restMinutes: 30, restMinMinutes: 15, restMaxMinutes: 120,
    readBookMinutes: 30, readBookMinMinutes: 15, readBookMaxMinutes: 90,
    leisureMinutes: 60, leisureMinMinutes: 10, leisureMaxMinutes: 240,
    projectMinutes: 60, projectMinMinutes: 15, projectMaxMinutes: 240,
    npcChatMinutes: 15, npcChatMinMinutes: 5, npcChatMaxMinutes: 60,
    minFreeMinutes: 10, minMealMinutes: 15, mealOverlapMinutes: 30,
    earlyBedMinutes: 210,
    restEnergyAt: 25, projectStressAt: 75, restMotivationAt: 22, boredomAt: 78, boredomEnergyAbove: 40, boredomStressBelow: 70,
};

describe('生活参数表：默认值', () => {
    test('和改造前写死的逐个相同，没有多也没有少；没设变量时这个进程用的就是默认、不记日志', () => {
        assert.deepEqual({ ...LIFE_PARAM_DEFAULTS }, BEFORE);
        assert.deepEqual([...LIFE_PARAM_KEYS].sort(), Object.keys(BEFORE).sort());
        assert.equal(process.env.QQBOT_LIFE_PARAMS, undefined);
        assert.equal(LIFE_PARAMS_RESULT.issue, undefined);
        assert.deepEqual({ ...LIFE_PARAMS }, BEFORE);
        assert.equal(lifeParamsLine(), '');
        assert.equal(EARLY_BED_MINUTES, 210);
        for (const key of LIFE_PARAM_KEYS) {
            const spec = LIFE_PARAM_SPECS[key];
            assert.ok(spec.min <= spec.value && spec.value <= spec.max, `${key} 默认值在范围里`);
            assert.ok(spec.where && spec.note, `${key} 写了原来在哪、是什么`);
        }
    });

    test('每一类空闲行动的 默认 / 最短 / 最长 对得上原来裁判和选择器各抄的那一份', () => {
        assert.deepEqual(flexibleMinutes('study'), { defaultMinutes: 60, minMinutes: 25, maxMinutes: 120 });
        assert.deepEqual(flexibleMinutes('rest'), { defaultMinutes: 30, minMinutes: 15, maxMinutes: 120 });
        assert.deepEqual(flexibleMinutes('read_book'), { defaultMinutes: 30, minMinutes: 15, maxMinutes: 90 });
        assert.deepEqual(flexibleMinutes('leisure'), { defaultMinutes: 60, minMinutes: 10, maxMinutes: 240 });
        assert.deepEqual(flexibleMinutes('work_on_project'), { defaultMinutes: 60, minMinutes: 15, maxMinutes: 240 });
        assert.deepEqual(flexibleMinutes('interact_npc'), { defaultMinutes: 15, minMinutes: 5, maxMinutes: 60 });
    });

    test('源码里每一项都真的接上了，原来写死的数不再留在原处', () => {
        const actions = readFileSync(join(here, '..', 'src', 'life', 'actions.ts'), 'utf8');
        const selector = readFileSync(join(here, '..', 'src', 'world', 'life-selector.ts'), 'utf8');
        for (const kind of Object.keys(FLEXIBLE_KEYS)) assert.match(actions, new RegExp(`${kind}: flexibleMinutes\\('${kind}'\\)`), `裁判的 ${kind} 从表拿`);
        assert.match(actions, /EARLY_BED_MINUTES = LIFE_PARAMS\.earlyBedMinutes/);
        assert.doesNotMatch(actions, /defaultMinutes: \d/, '裁判里没有写死的时长');
        for (const key of ['mealOverlapMinutes', 'minFreeMinutes', 'minMealMinutes', 'npcChatMinutes']) {
            assert.match(selector, new RegExp(`LIFE_PARAMS\\.${key}`), `选择器读 ${key}`);
        }
        for (const key of ['restEnergyAt', 'projectStressAt', 'restMotivationAt', 'boredomAt', 'boredomEnergyAbove', 'boredomStressBelow']) {
            assert.match(selector, new RegExp(`p\\.${key}`), `motivate 读 ${key}`);
        }
        assert.doesNotMatch(selector, /study: \[25, 120\]/, '选择器不再另抄一份上下限');
        assert.doesNotMatch(selector, /durationMinutes: 15\b/);
        assert.doesNotMatch(selector, /needs\.energy <= 25|needs\.stress >= 75|motivation <= 22|boredom >= 78/);
    });

    test('QQBOT_LIFE_PARAMS 登记在环境变量清单里（不是开关，是覆盖文件路径）', () => {
        assert.ok(ENV_SETTINGS.includes('QQBOT_LIFE_PARAMS'));
    });
});

describe('生活参数表：严格解析', () => {
    test('只写要改的键，其余默认；日志写调过哪几个，不写路径', () => {
        const result = resolveLifeParams({ leisureMaxMinutes: 180, restEnergyAt: 30 });
        assert.equal(result.issue, undefined);
        assert.equal(result.values.leisureMaxMinutes, 180);
        assert.equal(result.values.restEnergyAt, 30);
        assert.equal(result.values.studyMinutes, 60);
        assert.equal(lifeParamsLogLine(result), '生活参数：调过 leisureMaxMinutes=180，restEnergyAt=30，其余默认');
        assert.equal(lifeParamsLogLine(resolveLifeParams({})), '');
    });

    const bad: [string, unknown, RegExp][] = [
        ['不是对象', [1, 2], /不是一个 JSON 对象/],
        ['null', null, /不是一个 JSON 对象/],
        ['字符串', 'x', /不是一个 JSON 对象/],
        ['不认识的键', { leisureMax: 100 }, /不认识的键/],
        ['原型上的键', JSON.parse('{"__proto__": 1}'), /不认识的键/],
        ['不是数', { studyMinutes: '60' }, /studyMinutes 不是数/],
        ['NaN 当不是数', { studyMinutes: Number.NaN }, /不是数/],
        ['小数', { studyMinutes: 60.5 }, /不是整数/],
        ['低于范围', { restEnergyAt: -1 }, /超出范围/],
        ['高于范围', { boredomAt: 101 }, /超出范围/],
        ['时长为零', { leisureMinMinutes: 0 }, /超出范围/],
        ['最短大于默认', { studyMinMinutes: 70 }, /study 的 最短 ≤ 默认 ≤ 最长 不成立/],
        ['默认大于最长', { readBookMinutes: 100 }, /read_book 的/],
    ];
    for (const [name, value, issue] of bad) {
        test(`${name}：整个不用，全部默认，写原因`, () => {
            const result = resolveLifeParams(value);
            assert.match(result.issue ?? '', issue);
            assert.equal(result.values, LIFE_PARAM_DEFAULTS);
            assert.match(lifeParamsLogLine(result), /^生活参数：QQBOT_LIFE_PARAMS 的文件没用上（.+），全部用默认值$/);
        });
    }

    test('读不了 / 不是 JSON：默认值加原因，不抛错，日志不带路径和内容', () => {
        const dir = tmp();
        const missing = loadLifeParams(join(dir, 'nope.json'));
        assert.equal(missing.issue, '文件读不了');
        const broken = join(dir, 'broken.json');
        writeFileSync(broken, '{"leisureMaxMinutes": 秘密');
        const parsed = loadLifeParams(broken);
        assert.equal(parsed.issue, '不是合法的 JSON');
        for (const result of [missing, parsed]) {
            assert.doesNotMatch(lifeParamsLogLine(result), /nope|broken|秘密|qqbot-life-params/);
        }
        assert.deepEqual(loadLifeParams(undefined), { values: LIFE_PARAM_DEFAULTS });
        assert.deepEqual(loadLifeParams(''), { values: LIFE_PARAM_DEFAULTS });
    });
});

describe('生活参数表：默认时先缓一缓的门槛逐字照旧', () => {
    const at = new Date().toISOString();
    const study = { kind: 'study' as const, subject: '作业' };
    const project = { kind: 'work_on_project' as const, subject: '修片子', target: 'photography_growth' };
    const rest = { kind: 'rest' as const, subject: '躺会儿' };
    test('精力 25 休息、26 照做；压力 75 项目缓、74 照做；动机 22 缓、23 照做；无聊 78 换休闲、77 不换', () => {
        assert.equal(motivate(study, { at, energy: 25, hunger: 30, stress: 20 }).action.kind, 'rest');
        assert.equal(motivate(study, { at, energy: 26, hunger: 30, stress: 20 }).action.kind, 'study');
        assert.equal(motivate(project, { at, energy: 60, hunger: 30, stress: 75 }).action.kind, 'rest');
        assert.equal(motivate(project, { at, energy: 60, hunger: 30, stress: 74 }).action.kind, 'work_on_project');
        const needs = { at, energy: 60, hunger: 30, stress: 30 };
        assert.equal(motivate(study, needs, '躺会儿', { motivation: 22, boredom: 20 }).action.kind, 'rest');
        assert.equal(motivate(study, needs, '躺会儿', { motivation: 23, boredom: 20 }).action.kind, 'study');
        assert.equal(motivate(rest, needs, '躺会儿', { motivation: 60, boredom: 78 }).action.kind, 'leisure');
        assert.equal(motivate(rest, needs, '躺会儿', { motivation: 60, boredom: 77 }).action.kind, 'rest');
        assert.equal(motivate(rest, { at, energy: 40, hunger: 30, stress: 30 }, '躺会儿', { motivation: 60, boredom: 90 }).action.kind, 'rest', '精力要高于 40');
        assert.equal(motivate(rest, { at, energy: 60, hunger: 30, stress: 70 }, '躺会儿', { motivation: 60, boredom: 90 }).action.kind, 'rest', '压力要低于 70');
    });
});

describe('生活参数表：另开进程设 QQBOT_LIFE_PARAMS', () => {
    const probe = (overrides: unknown) => {
        const dir = tmp();
        const file = join(dir, 'life.json');
        writeFileSync(file, JSON.stringify(overrides));
        const script = join(dir, 'probe.ts');
        const src = (path: string) => JSON.stringify(pathToFileURL(join(here, '..', 'src', ...path.split('/'))).href);
        const fixture = JSON.stringify(pathToFileURL(join(here, 'fixtures', 'card.ts')).href);
        writeFileSync(script, `
import { EARLY_BED_MINUTES, judgeAction } from ${src('life/actions.ts')};
import { LIFE_PARAMS, LIFE_PARAMS_RESULT, lifeParamsLine } from ${src('life/life-params.ts')};
import { motivate } from ${src('world/life-selector.ts')};
import { stateAt } from ${src('life/schedule.ts')};
import { loadCharacterCard } from ${src('st/card.ts')};
import { syntheticCardPath } from ${fixture};
const schedule = loadCharacterCard(syntheticCardPath('boyfriend')).schedule;
// 找一个空闲、往后四个钟头都还空闲的时刻（合成课表上），让裁判只看时长
let free;
for (let t = Date.parse('2026-10-14T00:00:00+08:00'); t < Date.parse('2026-10-21T00:00:00+08:00'); t += 30 * 60_000) {
    const ok = [0, 60, 120, 180, 240, 290].every(m => stateAt(schedule, new Date(t + m * 60_000)).activity.kind === 'free');
    if (ok) { free = new Date(t); break; }
}
const leisure = judgeAction({ id: 'probe:leisure', kind: 'leisure', startedAt: free, subject: '追剧', durationMinutes: 280 }, { schedule });
const study = { kind: 'study', subject: '作业' };
console.log(JSON.stringify({
    issue: LIFE_PARAMS_RESULT.issue ?? null, line: lifeParamsLine(), values: LIFE_PARAMS, earlyBed: EARLY_BED_MINUTES,
    leisure: leisure.ok ? 'ok' : leisure.reason,
    tired30: motivate(study, { at: free.toISOString(), energy: 30, hunger: 30, stress: 20 }).action.kind,
}));
`);
        const out = execFileSync(process.execPath, ['--import', pathToFileURL(join(here, 'time-zone-setup.ts')).href, script], {
            env: { ...process.env, QQBOT_LIFE_PARAMS: file },
            encoding: 'utf8',
        });
        return JSON.parse(out.trim().split('\n').at(-1)!) as {
            issue: string | null; line: string; values: Record<LifeParamKey, number>; earlyBed: number; leisure: string; tired30: string;
        };
    };

    test('调过：裁判按新的最长收、早睡按新的数、精力门槛按新的数先休息；日志写调过哪几个', () => {
        const run = probe({ leisureMaxMinutes: 300, earlyBedMinutes: 120, restEnergyAt: 35 });
        assert.equal(run.issue, null);
        assert.equal(run.values.leisureMaxMinutes, 300);
        assert.equal(run.earlyBed, 120);
        assert.equal(run.leisure, 'ok', '280 分钟在新的最长以内，空闲时段里排得下');
        assert.equal(run.tired30, 'rest', '精力 30 低于新门槛 35，先休息');
        assert.equal(run.line, '生活参数：调过 leisureMaxMinutes=300，earlyBedMinutes=120，restEnergyAt=35，其余默认');
    });

    test('键写错：整个不用，裁判和门槛都照默认', () => {
        const run = probe({ leisureMaxMinutes: 300, typo: 1 });
        assert.match(run.issue ?? '', /不认识的键/);
        assert.deepEqual(run.values, BEFORE);
        assert.equal(run.leisure, 'invalid_time', '默认最长 240，280 分钟被拒');
        assert.equal(run.tired30, 'study');
        assert.match(run.line, /没用上/);
        assert.doesNotMatch(run.line, /life\.json|qqbot-life-params/);
    });
});

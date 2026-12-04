import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    OPS_PARAM_DEFAULTS,
    OPS_PARAM_KEYS,
    OPS_PARAM_SPECS,
    loadOpsParams,
    napcatUrl,
    opsParamsLogLine,
    resolveOpsParams,
    spokenDuration,
} from './ops-params.mjs';
import { RETRY_DELAY_MS, backupHealth } from './backup-state.mjs';
import { createNetWatch } from './net-watch.mjs';
import { LOCAL_PORTS } from '../dsh-plugins/dsh-qqbot-services/local-status.js';
import { PROBE_PORTS } from '../dsh-plugins/dsh-qqbot-services/status-fallback.js';

const dir = mkdtempSync(join(tmpdir(), 'ops-params-'));
after(() => rmSync(dir, { recursive: true, force: true }));

describe('默认值就是原来写死的数', () => {
    test('逐项对照', () => {
        assert.deepEqual({ ...OPS_PARAM_DEFAULTS }, {
            napcatPort: 3001, koishiPort: 5140, controlPlanePort: 9999, hindsightDbPort: 5433, netHost: 'api.deepseek.com',
            backupHour: 3, backupKeepDays: 7, backupRetryMinutes: 30, backupStaleDays: 2,
            memoryAlertMinutes: 10, netWindow: 10, netBadMin: 7, netGoodRun: 5,
            checkEveryMs: 60_000, restartAfterChecks: 2, hindsightStuckChecks: 6, maxRestarts: 3, restartWindowMinutes: 10,
            koishiStaleMinutes: 3, controlPlaneRetryMinutes: 5,
        });
    });

    test('和库里留着的默认值一致（备份重试间隔、备份过期天数、外网窗口）', () => {
        assert.equal(RETRY_DELAY_MS, OPS_PARAM_DEFAULTS.backupRetryMinutes * 60_000);
        // backupHealth 不传 maxAgeDays 时：隔了 backupStaleDays - 1 天还健康、隔 backupStaleDays 天不健康
        const days = OPS_PARAM_DEFAULTS.backupStaleDays;
        const entry = name => [{ name, complete: true }];
        assert.equal(backupHealth(entry('2026-12-01'), `2026-12-0${1 + days - 1}`), undefined);
        assert.equal(backupHealth(entry('2026-12-01'), `2026-12-0${1 + days}`)?.reason, 'stale');
        // createNetWatch 不传参数时：和表里的窗口、门槛同样在第 netBadMin 次不通时报断
        const fresh = createNetWatch();
        const table = createNetWatch({ window: OPS_PARAM_DEFAULTS.netWindow, badMin: OPS_PARAM_DEFAULTS.netBadMin, goodRun: OPS_PARAM_DEFAULTS.netGoodRun });
        const pattern = [true, true, true, false, false, false, false, false, false, false, true, true, true, true, true, true, true, true];
        pattern.forEach((up, i) => assert.deepEqual(fresh.push(up, i * 60_000), table.push(up, i * 60_000)));
    });

    test('DSH 面板探测的端口、发消息的地址和守护读同一张表', () => {
        assert.equal(LOCAL_PORTS.napcat, OPS_PARAM_DEFAULTS.napcatPort);
        assert.equal(LOCAL_PORTS.koishi, OPS_PARAM_DEFAULTS.koishiPort);
        assert.equal(LOCAL_PORTS.hindsight, 8899);
        assert.deepEqual(PROBE_PORTS, { ...LOCAL_PORTS });
        assert.equal(napcatUrl(), 'ws://127.0.0.1:3001/');
        assert.equal(napcatUrl({ ...OPS_PARAM_DEFAULTS, napcatPort: 3101 }), 'ws://127.0.0.1:3101/');
    });

    test('每一项都写了原来在哪、是什么、谁读；整数项的默认值在范围里', () => {
        for (const key of OPS_PARAM_KEYS) {
            const spec = OPS_PARAM_SPECS[key];
            assert.ok(spec.where && spec.note && spec.readers.length, key);
            if (spec.type !== 'host') assert.ok(spec.value >= spec.min && spec.value <= spec.max, key);
        }
    });
});

describe('日志里的时长和原来一字不差', () => {
    test('默认的两分钟、六分钟', () => {
        assert.equal(spokenDuration(OPS_PARAM_DEFAULTS.restartAfterChecks * OPS_PARAM_DEFAULTS.checkEveryMs), '两分钟');
        assert.equal(spokenDuration(OPS_PARAM_DEFAULTS.hindsightStuckChecks * OPS_PARAM_DEFAULTS.checkEveryMs), '六分钟');
    });
    test('调过以后：十分钟以上写数字，不是整分钟写秒', () => {
        assert.equal(spokenDuration(10 * 60_000), '十分钟');
        assert.equal(spokenDuration(15 * 60_000), '15 分钟');
        assert.equal(spokenDuration(90_000), '90 秒');
        assert.equal(spokenDuration(2 * 30_000), '一分钟');
    });
});

describe('严格：有一样不对就整个文件不用', () => {
    test('合法的覆盖只改写了的键', () => {
        const { values, issue } = resolveOpsParams({ backupHour: 4, netHost: 'example.org', napcatPort: 3101 });
        assert.equal(issue, undefined);
        assert.equal(values.backupHour, 4);
        assert.equal(values.netHost, 'example.org');
        assert.equal(values.napcatPort, 3101);
        assert.equal(values.koishiPort, 5140);
        assert.ok(Object.isFrozen(values));
    });

    const rejected = [
        ['不是对象', null, '不是一个 JSON 对象'],
        ['数组', [], '不是一个 JSON 对象'],
        ['不认识的键', { backupHours: 4 }, '不认识的键'],
        ['不是整数', { backupHour: 3.5 }, 'backupHour 不是整数'],
        ['字符串数字', { maxRestarts: '3' }, 'maxRestarts 不是整数'],
        ['超出范围', { backupHour: 24 }, 'backupHour 超出范围'],
        ['守护间隔超过心跳能容忍的', { checkEveryMs: 10 * 60_000 }, 'checkEveryMs 超出范围'],
        ['端口太小', { napcatPort: 80 }, 'napcatPort 超出范围'],
        ['域名不对', { netHost: 'http://api.deepseek.com' }, 'netHost 不是域名'],
        ['域名不是字符串', { netHost: 1 }, 'netHost 不是域名'],
        ['只有一段的名字', { netHost: 'localhost' }, 'netHost 不是域名'],
        ['端口撞了', { koishiPort: 3001 }, '端口有重复'],
        ['断网门槛大于窗口', { netBadMin: 11 }, 'netBadMin 大于 netWindow'],
        ['恢复门槛大于窗口', { netWindow: 4 }, 'netBadMin 大于 netWindow'],
        ['恢复门槛大于窗口（单独）', { netGoodRun: 11 }, 'netGoodRun 大于 netWindow'],
        ['卡死判定不比拉起门槛长', { hindsightStuckChecks: 2 }, 'hindsightStuckChecks 不大于 restartAfterChecks'],
    ];
    for (const [name, overrides, reason] of rejected) {
        test(name, () => {
            const { values, issue } = resolveOpsParams(overrides);
            assert.equal(values, OPS_PARAM_DEFAULTS);
            assert.ok(issue?.includes(reason), `${issue} 应包含 ${reason}`);
        });
    }

    test('一个对、一个错：对的那个也不用', () => {
        const { values, issue } = resolveOpsParams({ backupHour: 4, maxRestarts: 0 });
        assert.equal(values.backupHour, 3);
        assert.ok(issue);
    });

    test('原因里不带值的内容（不认识的键名截断）', () => {
        const { issue } = resolveOpsParams({ ['x'.repeat(500)]: 1 });
        assert.ok(issue.length < 100);
    });
});

describe('读文件', () => {
    test('没给文件就是默认值、没有原因', () => {
        assert.deepEqual(loadOpsParams(undefined), { values: OPS_PARAM_DEFAULTS });
        assert.deepEqual(loadOpsParams(''), { values: OPS_PARAM_DEFAULTS });
    });
    test('读不了、不是 JSON：默认值加原因', () => {
        assert.equal(loadOpsParams(join(dir, 'missing.json')).issue, '文件读不了');
        assert.equal(loadOpsParams('x', () => '{not json').issue, '不是合法的 JSON');
    });
    test('读得了：按内容算', () => {
        assert.equal(loadOpsParams('x', () => '{"backupKeepDays": 14}').values.backupKeepDays, 14);
    });
});

describe('日志那一行', () => {
    test('全部默认 / 调过几个 / 文件没用上（不写路径）', () => {
        assert.equal(opsParamsLogLine({ values: OPS_PARAM_DEFAULTS }), '运维参数：全部默认');
        assert.equal(opsParamsLogLine(resolveOpsParams({ backupHour: 4, netHost: 'example.org' })), '运维参数：调过 netHost=example.org，backupHour=4，其余默认');
        const line = opsParamsLogLine(loadOpsParams(join(dir, 'secret-path.json')));
        assert.equal(line, '运维参数：QQBOT_OPS_PARAMS 的文件没用上（文件读不了），全部用默认值');
        assert.ok(!line.includes('secret-path'));
    });
});

describe('进程启动时从 QQBOT_OPS_PARAMS 读', () => {
    const module = fileURLToPath(new URL('./ops-params.mjs', import.meta.url));
    const read = env => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
        `const m = await import(${JSON.stringify('file:///' + module.replaceAll('\\', '/'))}); console.log(JSON.stringify({ values: m.OPS_PARAMS, issue: m.OPS_PARAMS_RESULT.issue ?? null }))`],
    { encoding: 'utf8', env: { ...process.env, ...env } }));

    test('指向合法的文件：用文件里的数', () => {
        const file = join(dir, 'good.json');
        writeFileSync(file, JSON.stringify({ backupHour: 5, maxRestarts: 4 }));
        const { values, issue } = read({ QQBOT_OPS_PARAMS: file });
        assert.equal(issue, null);
        assert.equal(values.backupHour, 5);
        assert.equal(values.maxRestarts, 4);
    });
    test('指向不合法的文件：全部默认', () => {
        const file = join(dir, 'bad.json');
        writeFileSync(file, JSON.stringify({ backupHour: 5, koishiPort: 3001 }));
        const { values, issue } = read({ QQBOT_OPS_PARAMS: file });
        assert.equal(issue, '端口有重复');
        assert.deepEqual(values, { ...OPS_PARAM_DEFAULTS });
    });
    test('没设：全部默认', () => {
        const { values, issue } = read({ QQBOT_OPS_PARAMS: '' });
        assert.equal(issue, null);
        assert.deepEqual(values, { ...OPS_PARAM_DEFAULTS });
    });
});

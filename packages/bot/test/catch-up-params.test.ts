// 补回预算表（硬编码改造第八批「DSH 桌面、QQ 桥接与手机」）：表本身、QQ 这边的接线。
// DSH 面板那边见 scripts/dsh-catch-up.test.mjs，手机桥那边见 packages/chat-bridge/test/catch-up.test.ts。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
    CATCH_UP_PARAM_DEFAULTS, CATCH_UP_PARAM_KEYS, CATCH_UP_PARAM_SPECS, catchUpParamsLogLine, loadCatchUpParams, resolveCatchUpParams,
} from '../../../dsh-plugins/dsh-qqbot-services/catch-up-params.mjs';
import { BACKFILL_COUNT, CATCH_UP_PARAMS, CATCH_UP_WINDOW_MS, catchUpParamsLine, findMissed, readReconnectHistory, type HistoryMessage } from '../src/memory/backfill.ts';
import { ENV_SETTINGS } from '../src/platform/features.ts';

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'catch-up-params-'));
after(() => rmSync(dir, { recursive: true, force: true }));

describe('默认值就是原来写死的数', () => {
    test('逐项对照', () => {
        assert.deepEqual({ ...CATCH_UP_PARAM_DEFAULTS }, {
            qqBackfillPageSize: 20, qqBackfillPages: 8, qqBackfillBudgetMs: 12_000, qqCatchUpReplyMs: 3 * 60 * 60 * 1000,
            deskHistoryPageSize: 60, deskHistoryPages: 8, appReplayMax: 1000,
        });
    });
    test('QQ 这边没设环境变量时用的就是默认值', () => {
        assert.equal(BACKFILL_COUNT, 20);
        assert.equal(CATCH_UP_WINDOW_MS, 3 * 60 * 60 * 1000);
        assert.deepEqual({ ...CATCH_UP_PARAMS }, { ...CATCH_UP_PARAM_DEFAULTS });
        assert.equal(catchUpParamsLine(), undefined, '全部默认时不记日志，和原来一样');
    });
    test('每一项都写了原来在哪、是什么、谁读；默认值在范围里', () => {
        for (const key of CATCH_UP_PARAM_KEYS) {
            const spec = CATCH_UP_PARAM_SPECS[key];
            assert.ok(spec.where && spec.note && spec.readers.length, key);
            assert.ok(spec.value >= spec.min && spec.value <= spec.max, key);
        }
    });
    test('环境变量登记了，原处不再留写死的数', () => {
        assert.ok(ENV_SETTINGS.includes('QQBOT_CATCH_UP_PARAMS'));
        const source = readFileSync(join(here, '..', 'src', 'memory', 'backfill.ts'), 'utf8');
        assert.doesNotMatch(source, /page < 8|12_000|= 20;|3 \* 60 \* 60 \* 1000/);
        const missed = readFileSync(join(here, '..', 'src', 'platform', 'missed-messages.ts'), 'utf8');
        assert.match(missed, /const paramsLine = catchUpParamsLine\(\);\s*if \(paramsLine\) log\(paramsLine\);/);
    });
});

describe('严格：有一样不对就整个文件不用', () => {
    test('合法的覆盖只改写了的键', () => {
        const { values, issue } = resolveCatchUpParams({ qqBackfillPages: 12, appReplayMax: 200 });
        assert.equal(issue, undefined);
        assert.equal(values.qqBackfillPages, 12);
        assert.equal(values.appReplayMax, 200);
        assert.equal(values.deskHistoryPages, 8);
        assert.ok(Object.isFrozen(values));
    });
    const rejected: [string, unknown, string][] = [
        ['不是对象', null, '不是一个 JSON 对象'],
        ['数组', [1], '不是一个 JSON 对象'],
        ['不认识的键', { replayMax: 10 }, '不认识的键'],
        ['原型键', JSON.parse('{"__proto__": {"appReplayMax": 5}}'), '不认识的键'],
        ['不是整数', { qqBackfillPages: 2.5 }, 'qqBackfillPages 不是整数'],
        ['字符串数字', { appReplayMax: '200' }, 'appReplayMax 不是整数'],
        ['太小', { qqBackfillPageSize: 1 }, 'qqBackfillPageSize 超出范围'],
        ['太大', { appReplayMax: 100_000 }, 'appReplayMax 超出范围'],
        ['面板一页比最多显示的 60 条还少', { deskHistoryPageSize: 30 }, 'deskHistoryPageSize 超出范围'],
    ];
    for (const [name, overrides, reason] of rejected) {
        test(name, () => {
            const { values, issue } = resolveCatchUpParams(overrides);
            assert.equal(values, CATCH_UP_PARAM_DEFAULTS);
            assert.ok(issue?.includes(reason), `${issue} 应包含 ${reason}`);
        });
    }
    test('一个对、一个错：对的那个也不用', () => {
        const { values, issue } = resolveCatchUpParams({ qqBackfillPages: 12, appReplayMax: 0 });
        assert.equal(values.qqBackfillPages, 8);
        assert.ok(issue);
    });
    test('读文件：没给、读不了、不是 JSON、合法', () => {
        assert.deepEqual(loadCatchUpParams(undefined), { values: CATCH_UP_PARAM_DEFAULTS });
        assert.deepEqual(loadCatchUpParams(''), { values: CATCH_UP_PARAM_DEFAULTS });
        assert.equal(loadCatchUpParams(join(dir, 'missing.json')).issue, '文件读不了');
        assert.equal(loadCatchUpParams('x', () => '{').issue, '不是合法的 JSON');
        assert.equal(loadCatchUpParams('x', () => '{"deskHistoryPages": 3}').values.deskHistoryPages, 3);
    });
    test('日志行：全部默认不记、调过写键和值、文件不对写原因（不写路径）', () => {
        assert.equal(catchUpParamsLogLine({ values: CATCH_UP_PARAM_DEFAULTS }), undefined);
        assert.equal(catchUpParamsLogLine(resolveCatchUpParams({ qqBackfillPages: 12, appReplayMax: 200 })), '补回预算：调过 qqBackfillPages=12，appReplayMax=200，其余默认');
        const line = catchUpParamsLogLine(loadCatchUpParams(join(dir, 'secret-name.json')));
        assert.equal(line, '补回预算：QQBOT_CATCH_UP_PARAMS 的文件没用上（文件读不了），全部用默认值');
        assert.ok(!line.includes('secret-name'));
    });
});

describe('QQ 重连补回按预算翻页', () => {
    const SELF = 1024;
    const rows = Array.from({ length: 55 }, (_, i): HistoryMessage => ({
        message_id: i + 1, time: 1795000000 + i, user_id: 2048, sender: { user_id: 2048 }, message: [{ type: 'text', data: { text: `合成 ${i + 1}` } }],
    }));
    const anchor = findMissed([], rows.slice(0, 1), SELF)[0];
    const run = async (budget: { qqBackfillPageSize: number; qqBackfillPages: number; qqBackfillBudgetMs: number }) => {
        const pages: (number | undefined)[] = [];
        const result = await readReconnectHistory(async (count, cursor) => {
            const end = cursor?.before ?? rows.length;
            pages.push(cursor?.before);
            return rows.slice(Math.max(0, end - count), end);
        }, anchor, SELF, () => false, budget);
        return { ...result, pages };
    };

    test('默认预算和原来一样：一页 20 条、三页找到', async () => {
        const result = await run(CATCH_UP_PARAMS);
        assert.deepEqual(result.pages, [undefined, 36, 17]);
        assert.equal(result.incomplete, false);
    });
    test('一页 5 条、最多 3 页：多页断线补回到不了上次那条，报缺口、保留读到的', async () => {
        const result = await run({ qqBackfillPageSize: 5, qqBackfillPages: 3, qqBackfillBudgetMs: 12_000 });
        assert.equal(result.incomplete, true);
        assert.equal(result.pages.length, 3);
        assert.deepEqual(result.rows.map(row => row.message_id), rows.slice(-13).map(row => row.message_id), '页边界重叠的那条只收一次');
    });
    test('一页 5 条、最多 30 页：翻到上次那条，漏掉的一条不少、不重复', async () => {
        const result = await run({ qqBackfillPageSize: 5, qqBackfillPages: 30, qqBackfillBudgetMs: 12_000 });
        assert.equal(result.incomplete, false);
        assert.deepEqual(findMissed([anchor!], result.rows, SELF).map(row => row.messageId), rows.slice(1).map(row => row.message_id));
    });
    test('翻页时间用完就停，报缺口', async () => {
        const slow = async (count: number, cursor?: { before: number }) => {
            if (cursor) await new Promise(resolve => setTimeout(resolve, 1500));
            const end = cursor?.before ?? rows.length;
            return rows.slice(Math.max(0, end - count), end);
        };
        const result = await readReconnectHistory(slow, anchor, SELF, () => false, { qqBackfillPageSize: 20, qqBackfillPages: 8, qqBackfillBudgetMs: 1000 });
        assert.equal(result.incomplete, true);
        assert.deepEqual(result.rows.map(row => row.message_id), rows.slice(-20).map(row => row.message_id));
    });
});

describe('另开进程设 QQBOT_CATCH_UP_PARAMS', () => {
    const backfill = pathToFileURL(join(here, '..', 'src', 'memory', 'backfill.ts')).href;
    const read = (file: string) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e',
        `const m = await import(${JSON.stringify(backfill)}); console.log(JSON.stringify({ count: m.BACKFILL_COUNT, window: m.CATCH_UP_WINDOW_MS, line: m.catchUpParamsLine() ?? null }))`],
    { encoding: 'utf8', env: { ...process.env, QQBOT_CATCH_UP_PARAMS: file } })) as { count: number; window: number; line: string | null };

    test('合法：QQ 按新数补回，并记一行', () => {
        const file = join(dir, 'good.json');
        writeFileSync(file, JSON.stringify({ qqBackfillPageSize: 40, qqCatchUpReplyMs: 3_600_000 }));
        assert.deepEqual(read(file), { count: 40, window: 3_600_000, line: '补回预算：调过 qqBackfillPageSize=40，qqCatchUpReplyMs=3600000，其余默认' });
    });
    test('写错一个键：全部默认，记原因', () => {
        const file = join(dir, 'bad.json');
        writeFileSync(file, JSON.stringify({ qqBackfillPageSize: 40, qqBackfillPage: 3 }));
        const result = read(file);
        assert.equal(result.count, 20);
        assert.equal(result.window, 3 * 60 * 60 * 1000);
        assert.match(result.line ?? '', /文件没用上（不认识的键 "qqBackfillPage"）/);
    });
});

// 对应 docs/reviews/2026-12-13-project-audit.md 第 6 项「查询能推动生活；两个入口没有稳定共同的读取版本」。
// 反例探针来自 docs/reviews/audit-2026-12-13/checks/status.mjs：同一合成卡和虚拟时钟，
// schedule / herDays / autonomousLife 打开，08:00→16:00 无聊天、无真实定时器，仅调用 app.status()。
// 一组末次查询新写 action-queue.json / actions.json / events.json 并改 state.json；另一组逐小时查询，
// 终点 events.json 虽逐字相同，state.json 却分别停在 16:00 / 15:00（东八区），能量 66.603 / 68.403、
// 余额 2291 / 2305 —— 查得越多，生活推进得越远。
// 现在实现不满足下面的目标行为，所以全部标 test.skip；修好「明确的时钟推进或可信入站才写，
// 给定相同输入、相同推进边界，零次/高频查询、重启前后得到相同的事实和同版投影，单独调用查询不得改文件、
// 排行动或发消息」后，去掉 skip 即可验证。断言写的是目标正确行为，不是当前错误输出。
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { startApp, type App, type Transport } from '../src/platform/app.ts';
import { parseAppConfig } from '../src/platform/config.ts';

const A = 10001;
const CARD = resolve(import.meta.dirname, 'fixtures/synthetic-character/st/synthetic-{tier}.json');
// 12:00（东八区）；探针从 08:00（now-4h）扫到 16:00（now+4h）。
const BASE = Date.parse('2026-12-08T12:00:00+08:00');

const roots: string[] = [], apps: App[] = [];
let originalFetch: typeof fetch; let networkCalls = 0;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
    originalFetch = globalThis.fetch; networkCalls = 0;
    savedEnv.clear();
    // 任务书要求还原 USERPROFILE / HOME / QQBOT_*。
    for (const key of ['USERPROFILE', 'HOME']) savedEnv.set(key, process.env[key]);
    for (const key of Object.keys(process.env)) {
        if (key.startsWith('QQBOT_')) { savedEnv.set(key, process.env[key]); delete process.env[key]; }
    }
    globalThis.fetch = async () => {
        networkCalls++;
        throw new Error('Unexpected network in synthetic audit fixture');
    };
});
afterEach(() => {
    for (const app of apps.splice(0)) app.stop();
    globalThis.fetch = originalFetch;
    for (const [key, value] of savedEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    savedEnv.clear();
    for (const root of roots.splice(0)) {
        assert.equal(dirname(resolve(root)), resolve(tmpdir()));
        assert.ok(basename(root).startsWith('qqbot-status-audit-'));
        rmSync(root, { recursive: true, force: true });
    }
    assert.equal(networkCalls, 0, '全部提供方均为假实现，不得尝试访问网络');
});

function fixture(dataDirName = 'data') {
    const root = mkdtempSync(join(tmpdir(), 'qqbot-status-audit-')); roots.push(root);
    process.env.USERPROFILE = root;
    process.env.HOME = root;
    const dataDir = join(root, dataDirName); mkdirSync(dataDir, { recursive: true });
    const config = parseAppConfig({
        llm: { baseUrl: 'http://synthetic.invalid', model: 'synthetic', timeoutMs: 1000 },
        characterCard: CARD, dataDir,
        contacts: [{ qq: A, tier: 'boyfriend', name: '合成联系人' }],
        selfDirectedMemory: true, recalls: true,
        schedule: true, herDays: true, autonomousLife: true,
        moody: false, speechCheck: false, realWorld: false, proactive: 'off', media: false, feedbackCommands: false,
    }, root, { QQBOT_LLM_API_KEY: 'synthetic-only-key' });
    return { root, dataDir, config };
}

function run(f: ReturnType<typeof fixture>, clock: () => number, blocked = false) {
    const prompts: unknown[] = [], sent: number[] = [], logs: string[] = [];
    const transport: Transport = {
        friendHistory: async () => [],
        sendPrivateText: async who => { sent.push(who); return 900; },
    };
    const app = startApp({
        repoRoot: f.root, config: f.config, transport,
        log: message => logs.push(message),
        sensitive: { on: () => false, describe: () => '' },
        pipeline: {
            now: clock,
            settle: { quietMs: 0, maxMs: 0 },
            generate: async messages => {
                prompts.push(messages);
                if (blocked) throw new Error('blocked');
                return '合成回复';
            },
        },
    });
    apps.push(app);
    return { app, prompts, sent, logs };
}

function readWorld(dataDir: string): Record<string, string> {
    const dir = join(dataDir, 'world');
    if (!existsSync(dir)) return {};
    return Object.fromEntries(readdirSync(dir)
        .filter(name => statSync(join(dir, name)).isFile())
        .map(name => [name, readFileSync(join(dir, name), 'utf8')]));
}

type LifeEvent = { id: string; kind: string; [key: string]: unknown };
function readEvents(dataDir: string): LifeEvent[] {
    const file = join(dataDir, 'world', 'events.json');
    if (!existsSync(file)) return [];
    return (JSON.parse(readFileSync(file, 'utf8')) as { events?: LifeEvent[] }).events ?? [];
}

type StateProjection = { at?: string; needs?: { at?: string; energy?: number }; money?: { balance?: number } };
function readState(dataDir: string): StateProjection {
    const file = join(dataDir, 'world', 'state.json');
    if (!existsSync(file)) return {};
    return JSON.parse(readFileSync(file, 'utf8')) as StateProjection;
}

// 照 checks/status.mjs 的 run(count)：在 08:00→16:00 的窗口里查 count 次，终点一律再查一次。
async function sweep(count: number): Promise<Record<string, string>> {
    const f = fixture(`day${count}`);
    let time = BASE - 4 * 36e5;
    const { app } = run(f, () => time, true);
    try {
        for (let i = 1; i <= count; i++) {
            time = BASE - 4 * 36e5 + Math.floor(i * 8 * 36e5 / count);
            app.status();
        }
        time = BASE + 4 * 36e5;
        app.status();
        return readWorld(f.dataDir);
    } finally { await app.stop(); }
}

test.skip('审查反例（待修）：报告 6 —— 同一时钟下连续查询是只读，world/ 下所有文件逐字节不变', () => {
    const f = fixture();
    let time = BASE; // 固定时钟，不推进
    const { app } = run(f, () => time);
    try {
        const before = readWorld(f.dataDir);
        for (let i = 0; i < 8; i++) app.status();
        const after = readWorld(f.dataDir);
        const changed = Object.keys({ ...before, ...after }).filter(name => before[name] !== after[name]);
        // 通过线：单独调用查询不得改文件、排行动或发消息。
        assert.deepEqual(changed, [],
            `固定时钟下 8 次 status 改动了 world/ 文件：${changed.join(', ')}（events.json / state.json / action-queue.json / actions.json 都应逐字节不变）`);
    } finally { app.stop(); }
});

test.skip('审查反例（待修）：报告 6 —— 零次与高频查询得到相同账本，查询次数不影响账本', async () => {
    const zero = await sweep(0);
    const eight = await sweep(8);
    const diff = Object.keys({ ...zero, ...eight }).filter(name => zero[name] !== eight[name]);
    // 通过线：给定相同输入、相同推进边界，零次/高频查询得到相同的事实和同版投影。
    assert.equal(eight['events.json'], zero['events.json'],
        `0 次与 8 次查询的 events.json 不同（若实现有随机/时钟副作用，差异文件为：${diff.join(', ') || '无'}）`);
    assert.deepEqual(diff, [],
        `0 次与 8 次查询的账本投影不同：${diff.join(', ')}（报告实测 state.json 停在 16:00 / 15:00，能量 66.603 / 68.403，余额 2291 / 2305）`);
});

test.skip('审查反例（待修）：报告 6 —— 反复查询不得新增生活事件（rest / eat / work_on_project 之类）', () => {
    const f = fixture();
    let time = BASE; // 固定时钟，不推进
    const { app } = run(f, () => time);
    const LIFE_KINDS = ['rest', 'eat', 'work_on_project', 'sleep', 'study', 'feed_cat'];
    try {
        const baseline = readEvents(f.dataDir);
        const known = new Set(baseline.map(event => event.id));
        for (let i = 0; i < 8; i++) app.status();
        const added = readEvents(f.dataDir).filter(event => !known.has(event.id));
        const addedLife = added.map(event => event.kind).filter(kind => LIFE_KINDS.includes(kind));
        // 通过线：只有明确的时钟推进或可信入站才写、才排行动。
        assert.deepEqual(added, [],
            `8 次 status 凭空新增了事件：${added.map(event => event.kind).join(', ')}（对比调用前基线，不得有查询引起的记录）`);
        assert.deepEqual(addedLife, [],
            `反复查询新增了生活事件：${addedLife.join(', ')}（rest / eat / work_on_project 之类只应由真实输入或时钟边界驱动）`);
    } finally { app.stop(); }
});

test.skip('审查反例（待修）：报告 6 —— 结算由输入驱动，仅反复 status 不得改 state.json 的 at / needs.energy / money.balance', () => {
    const f = fixture();
    let time = BASE; // 固定时钟，不推进；没有 app.receive，也没有跨过时钟边界
    const { app } = run(f, () => time);
    try {
        const before = readState(f.dataDir);
        for (let i = 0; i < 8; i++) app.status();
        const after = readState(f.dataDir);
        // 通过线：只有收到一条真实消息（app.receive）或时钟跨过边界才允许推进生活。
        assert.equal(after.at, before.at, `仅反复 status 改了 state.json 的 at：${before.at} → ${after.at}`);
        assert.equal(after.needs?.energy, before.needs?.energy,
            `仅反复 status 改了 needs.energy：${before.needs?.energy} → ${after.needs?.energy}`);
        assert.equal(after.money?.balance, before.money?.balance,
            `仅反复 status 改了 money.balance：${before.money?.balance} → ${after.money?.balance}`);
    } finally { app.stop(); }
});

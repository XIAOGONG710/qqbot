// 对应 docs/reviews/2026-12-13-project-audit.md 第 3 项「回复超时可能产生两次外部效果」。
// 反例探针来自 docs/reviews/audit-2026-12-13/checks/retry.mjs：假发送器先记下收到的文本，再让第一次调用抛 timeout，
// 仅把 retryAfterMs 缩到 20ms，一次输入产生两次生成和两次相同发送，本地却只有一个 assistant 记录。
// 现在实现不满足下面的目标行为，所以标 test.skip；修好「生成失败可按原政策重试，只有明确未派发才自动重试外发，
// 发送前存稳定意图与气泡序号」后，去掉 skip 即可验证，断言写的是目标正确行为而非当前错误输出。
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { startApp, type App, type Transport } from '../src/platform/app.ts';
import { parseAppConfig } from '../src/platform/config.ts';
import { OneBotNotDispatched } from '../src/platform/onebot.ts';

const A = 10001, SELF = 20000;
const roots: string[] = [], apps: App[] = [];
let originalFetch: typeof fetch; let networkCalls = 0;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
    originalFetch = globalThis.fetch; networkCalls = 0;
    savedEnv.clear();
    for (const key of Object.keys(process.env)) {
        if (key.startsWith('QQBOT_')) { savedEnv.set(key, process.env[key]); delete process.env[key]; }
    }
    globalThis.fetch = async input => {
        if (String(input).startsWith('http://127.0.0.1:7777/')) throw new Error('resident off in synthetic fixture');
        networkCalls++; throw new Error('Unexpected network in synthetic audit fixture');
    };
});
afterEach(() => {
    for (const app of apps.splice(0)) app.stop();
    globalThis.fetch = originalFetch;
    for (const [key, value] of savedEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    savedEnv.clear();
    for (const root of roots.splice(0)) {
        assert.equal(dirname(resolve(root)), resolve(tmpdir()));
        assert.ok(basename(root).startsWith('qqbot-audit-outbox-'));
        rmSync(root, { recursive: true, force: true });
    }
    assert.equal(networkCalls, 0, '全部提供方均为假实现，不得尝试访问网络');
});

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'qqbot-audit-outbox-')); roots.push(root);
    const dataDir = join(root, 'data'); mkdirSync(dataDir);
    for (const tier of ['boyfriend', 'boyfriend-open']) {
        writeFileSync(join(root, `synthetic-${tier}.json`), JSON.stringify({ spec: 'chara_card_v2', data: { name: '合成角色', description: '合成测试角色' } }));
    }
    const now = Date.parse('2026-12-08T12:00:00+08:00');
    const config = parseAppConfig({
        llm: { baseUrl: 'http://synthetic.invalid', model: 'synthetic', timeoutMs: 1000 },
        characterCard: join(root, 'synthetic-{tier}.json'), dataDir,
        contacts: [{ qq: A, tier: 'boyfriend', name: '合成联系人' }],
        recalls: true, selfDirectedMemory: true, media: false, schedule: false, herDays: false,
        moody: false, speechCheck: false, realWorld: false, proactive: 'off', feedbackCommands: false,
    }, root, { QQBOT_LLM_API_KEY: 'synthetic-only-key' });
    return { root, dataDir, now, config };
}

function run(f: ReturnType<typeof fixture>, options: {
    send: Transport['sendPrivateText'];
    generate?: () => Promise<string>;
} & { retryAfterMs?: number[] }) {
    const prompts: string[] = [], sent: string[] = [], logs: string[] = []; let nextId = 900;
    const transport: Transport = { friendHistory: async () => [], sendPrivateText: options.send };
    const app = startApp({
        config: f.config, transport, log: message => logs.push(message),
        sensitive: { on: () => false, describe: () => '' },
        pipeline: {
            now: () => f.now, settle: { quietMs: 0, maxMs: 0 }, retryAfterMs: options.retryAfterMs ?? [20],
            generate: async messages => {
                prompts.push(messages.map(message => message.content).join('\n'));
                if (options.generate) return options.generate();
                return '合成回复';
            },
        },
    });
    apps.push(app);
    return { app, prompts, sent, logs, nextId: () => nextId };
}

const ask = (app: App, f: ReturnType<typeof fixture>, id: number, text: string) => app.receive({
    post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: SELF, user_id: A,
    message_id: id, real_seq: String(90000 + id), time: f.now / 1000, raw_message: '',
    sender: { user_id: A }, message: [{ type: 'text', data: { text } }],
});
async function until(check: () => boolean) {
    const deadline = Date.now() + 3000;
    while (!check()) { if (Date.now() >= deadline) assert.fail('合成等待超时'); await new Promise(resolve => setTimeout(resolve, 10)); }
}
async function settled() { await new Promise(resolve => setTimeout(resolve, 400)); }

test.skip('审查反例（待修）：报告 3 —— 发送结果未知的超时不得自动重试外发（取通过线：sendPrivateText 只调用一次）', async () => {
    const f = fixture();
    // 探针：假发送器第一次抛 timeout，但已记下收到的文本；重试间隔缩到 20ms。
    const sends: string[] = [];
    const runWith = run(f, {
        send: async (_peer, text) => {
            sends.push(text);
            if (sends.length === 1) throw new Error('timeout after synthetic receipt');
            return 905;
        },
    });
    try {
        ask(runWith.app, f, 1, '你好呀');
        await until(() => sends.length >= 1);
        await settled(); // 覆盖 20ms 重试窗口：若会发生第二次外发，这里已经到了

        // 报告「通过线」二选一，这里取第一条：结果未知时只调用一次，不自动重发。
        assert.equal(sends.length, 1,
            `结果未知的超时触发了第二次外发（${sends.length} 次）（通过线：回执超时须先查证，未查明不得盲补）`);
        assert.equal(runWith.prompts.length, 1,
            '超时后整轮重生重发（通过线：只有明确未派发才自动重试外发，生成失败才按原政策重试）');
    } finally { await runWith.app.stop(); }
});

test.skip('审查反例（待修）：报告 3 —— 生成失败按原政策重试，只有明确未派发才自动重试外发', async () => {
    const f = fixture();

    // 对照一：生成抛错属于生成失败，应按原政策重试生成，绝不能因此产生外发。
    const genSends: string[] = [];
    const generation = run(f, {
        send: async (_peer, text) => { genSends.push(text); return 903; },
        generate: async () => { throw new Error('合成生成失败'); },
    });
    try {
        ask(generation.app, f, 1, '你好呀');
        await until(() => generation.prompts.length >= 2);
        assert.ok(generation.prompts.length >= 2,
            '生成失败没有按原政策重试（通过线：生成失败可按原政策重试）');
        assert.equal(genSends.length, 0, '生成失败不应产生任何外发（通过线：只有明确未派发才自动重试外发）');
    } finally { await generation.app.stop(); }

    // 对照二：派发明确未派发（OneBotNotDispatched）才自动重试外发。
    const dispatchSends: string[] = [];
    const dispatch = run(f, {
        send: async (_peer, text) => {
            dispatchSends.push(text);
            if (dispatchSends.length === 1) throw new OneBotNotDispatched('合成明确未派发');
            return 906;
        },
    });
    try {
        ask(dispatch.app, f, 2, '你好呀');
        await until(() => dispatchSends.length >= 2);
        assert.equal(dispatchSends.length, 2,
            '明确未派发没有自动重试外发（通过线：明确未派发才自动重试外发）');
    } finally { await dispatch.app.stop(); }
});

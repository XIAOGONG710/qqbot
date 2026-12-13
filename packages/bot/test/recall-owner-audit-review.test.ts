// 对应 docs/reviews/2026-12-13-project-audit.md 第 1 项「撤回生效后，派生记忆仍进提示词，且会跟随新所有者」。
// 反例探针来自 docs/reviews/audit-2026-12-13/checks/recall.mjs 与 correction.mjs：撤回后重启、换人，
// 最终模型请求里仍能取出唯一合成标记（traces / 本地纠正按共享文件、无归属读取）。
// 现在实现不满足下面的目标行为，所以全部标 test.skip；修好撤回/换人/纠正失效的读取资格后，
// 去掉 skip 即可验证，断言写的是目标正确行为而非当前错误输出。
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { startApp, type App, type Transport } from '../src/platform/app.ts';
import { parseAppConfig } from '../src/platform/config.ts';
import { ChatHistory } from '../src/memory/history.ts';
import type { MessageEvent } from '../src/platform/onebot.ts';

const MARKER = '紫星合成杯';
const A = 10001, B = 10002, SELF = 20000;
const roots: string[] = [], apps: App[] = [];
let originalFetch: typeof fetch; let networkCalls = 0;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
    originalFetch = globalThis.fetch; networkCalls = 0;
    savedEnv.clear();
    for (const key of Object.keys(process.env)) {
        if (key.startsWith('QQBOT_')) { savedEnv.set(key, process.env[key]); delete process.env[key]; }
    }
    // 常驻的她（127.0.0.1:7777/note）不是被测提供方，放行并抛错；其余网络请求计数后拒绝。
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
        assert.ok(basename(root).startsWith('qqbot-audit-recall-'));
        rmSync(root, { recursive: true, force: true });
    }
    assert.equal(networkCalls, 0, '全部提供方均为假实现，不得尝试访问网络');
});

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'qqbot-audit-recall-')); roots.push(root);
    const dataDir = join(root, 'data'); mkdirSync(dataDir);
    for (const tier of ['boyfriend', 'boyfriend-open']) {
        writeFileSync(join(root, `synthetic-${tier}.json`), JSON.stringify({ spec: 'chara_card_v2', data: { name: '合成角色', description: '合成测试角色' } }));
    }
    const now = Date.parse('2026-12-08T12:00:00+08:00');
    const config = (qq: number) => parseAppConfig({
        llm: { baseUrl: 'http://synthetic.invalid', model: 'synthetic', timeoutMs: 1000 },
        characterCard: join(root, 'synthetic-{tier}.json'), dataDir,
        contacts: [{ qq, tier: 'boyfriend', name: '合成联系人' }],
        recalls: true, selfDirectedMemory: true, media: false, schedule: false, herDays: false,
        moody: false, speechCheck: false, realWorld: false, proactive: 'off', feedbackCommands: false,
    }, root, { QQBOT_LLM_API_KEY: 'synthetic-only-key' });
    return { root, dataDir, now, config };
}

function run(f: ReturnType<typeof fixture>, qq: number, options: { settleMs?: number } = {}) {
    const prompts: string[] = [], sent: string[] = []; let nextId = 900;
    const transport: Transport = {
        friendHistory: async () => [],
        sendPrivateText: async (_peer, text) => { sent.push(text); return nextId++; },
    };
    const app = startApp({
        config: f.config(qq), transport, log() {},
        sensitive: { on: () => false, describe: () => '' },
        pipeline: {
            now: () => f.now,
            settle: { quietMs: options.settleMs ?? 0, maxMs: options.settleMs ?? 0 },
            generate: async messages => { prompts.push(messages.map(m => m.content).join('\n')); return '合成回复'; },
        },
    });
    apps.push(app);
    return { app, prompts, sent };
}

const ask = (app: App, f: ReturnType<typeof fixture>, qq: number, id: number, text: string) => app.receive({
    post_type: 'message', message_type: 'private', sub_type: 'friend', self_id: SELF, user_id: qq,
    message_id: id, real_seq: String(90000 + id), time: f.now / 1000, raw_message: '',
    sender: { user_id: qq }, message: [{ type: 'text', data: { text } }],
} satisfies MessageEvent);
const recall = (app: App, f: ReturnType<typeof fixture>, qq: number, id: number) => app.receiveRecall({
    post_type: 'notice', notice_type: 'friend_recall', self_id: SELF, user_id: qq, message_id: id, time: f.now / 1000 + 1,
});
async function until(check: () => boolean) {
    const deadline = Date.now() + 3000;
    while (!check()) { if (Date.now() >= deadline) assert.fail('合成等待超时'); await new Promise(resolve => setTimeout(resolve, 10)); }
    await new Promise(resolve => setTimeout(resolve, 20));
}

test.skip('审查反例（待修）：报告 1 —— 撤回后普通未答复消息不得再带旧标记，重启后仍然', async () => {
    const f = fixture();
    // 探针：A 发带唯一合成标记的消息，回复发出前撤回（settle 拉长确保这一轮不生成）。
    const first = run(f, A, { settleMs: 30000 });
    try {
        ask(first.app, f, A, 1, `我今天买了${MARKER}`);
        recall(first.app, f, A, 1);
    } finally { await first.app.stop(); }

    // 探针：同一 dataDir 重启，A 发普通问候，待生成后看最终模型请求的全部内容。
    const restarted = run(f, A);
    try {
        ask(restarted.app, f, A, 2, '你好呀');
        await until(() => restarted.prompts.length > 0);
        assert.ok(restarted.prompts.every(prompt => !prompt.includes(MARKER)),
            `撤回后普通未答复消息的模型输入仍带旧标记「${MARKER}」（通过线：撤回之后旧标记应为零）`);
    } finally { await restarted.app.stop(); }

    // 探针：再次以同一 dataDir 新建 app，重启后仍不得出现。
    const again = run(f, A);
    try {
        ask(again.app, f, A, 3, '你好呀');
        await until(() => again.prompts.length > 0);
        assert.ok(again.prompts.every(prompt => !prompt.includes(MARKER)),
            `重启后模型输入仍带已撤回标记「${MARKER}」（通过线：重启、切回都不得重新暴露旧派生物）`);
    } finally { await again.app.stop(); }
});

test.skip('审查反例（待修）：报告 1 —— 换唯一所有者 B 后，B 的模型输入不得出现 A 的标记', async () => {
    const f = fixture();
    // 探针：A 发带标记的消息并撤回，留下无归属的派生材料。
    const first = run(f, A, { settleMs: 30000 });
    try {
        ask(first.app, f, A, 1, `我今天买了${MARKER}`);
        recall(first.app, f, A, 1);
    } finally { await first.app.stop(); }

    // 探针：同一 dataDir 换成唯一所有者 B，B 发普通问候。
    const other = run(f, B);
    try {
        ask(other.app, f, B, 2, '你好呀');
        await until(() => other.prompts.length > 0);
        assert.ok(other.prompts.every(prompt => !prompt.includes(MARKER)),
            `B（唯一所有者）的模型输入出现了 A 的标记「${MARKER}」（通过线：未知归属只隔离，禁止推定归当前主人）`);
    } finally { await other.app.stop(); }
});

test.skip('审查反例（待修）：报告 1 —— 撤回纠正源消息后，重启后提问不得取出纠正原文（A、B 两侧）', async () => {
    const f = fixture();
    // 探针：预置「问—答」，再让 A 说「我说的是 X」并撤回这条纠正源消息。
    const history = new ChatHistory(f.dataDir);
    history.append(A, { role: 'user', content: '蓝色盒子在哪里', messageId: 111, time: new Date(f.now - 100000 + 11100).toISOString() });
    history.append(A, { role: 'assistant', content: '放在桌边了', messageId: 112, time: new Date(f.now - 100000 + 11200).toISOString() });
    const first = run(f, A, { settleMs: 30000 });
    try {
        ask(first.app, f, A, 1, `我说的是${MARKER}`);
        recall(first.app, f, A, 1);
    } finally { await first.app.stop(); }

    // 探针：重启后分别以 A、B 问原问题，纠正三段中的更正段已失效，不得取出纠正原文。
    for (const qq of [A, B]) {
        const again = run(f, qq);
        try {
            ask(again.app, f, qq, 2, '蓝色盒子在哪里');
            await until(() => again.prompts.length > 0);
            assert.ok(again.prompts.every(prompt => !prompt.includes(MARKER)),
                `所有者 ${qq} 重启后的模型输入仍取出被撤回的纠正原文「${MARKER}」（通过线：纠正任一必需段失效即不得继续使用）`);
        } finally { await again.app.stop(); }
    }
});

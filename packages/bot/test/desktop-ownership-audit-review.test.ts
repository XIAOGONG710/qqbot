// 对应 docs/reviews/2026-12-13-project-audit.md 第 2 项「桌面直读有过滤，入账副本失去身份」。
// 反例探针来自 docs/reviews/audit-2026-12-13/checks/desktop.mjs：recent 里 A、B 两行带 ownerBank 与承诺记号，
// desktopBlock 按 ownerBank 直读能只看到 B；ingestDesktopRecent 写进 desktop-log 时丢弃 ownerBank，
// readDesktopLog 读回的两行 ownerBank 均为 undefined，承诺视图失去归属。
// 现在实现不满足下面的目标行为，所以标 test.skip；修好「直读、入账、回顾、承诺用同一套授权读口且保留归属」后，
// 去掉 skip 即可验证，断言写的是目标正确行为而非当前错误输出。
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { desktopBlock } from '../src/memory/cross-recent.ts';
import { ingestDesktopRecent, readDesktopLog } from '../src/memory/desktop-log.ts';
import { desktopMessages, desktopPromiseTurns } from '../src/memory/owner-day-view.ts';

const roots: string[] = [];
let originalFetch: typeof fetch; let networkCalls = 0;
beforeEach(() => {
    originalFetch = globalThis.fetch; networkCalls = 0;
    // 这套用例只读写临时文件；仍按仓库约定禁网（常驻 /note 放行并抛错）。
    globalThis.fetch = async input => {
        if (String(input).startsWith('http://127.0.0.1:7777/')) throw new Error('resident off in synthetic fixture');
        networkCalls++; throw new Error('Unexpected network in synthetic audit fixture');
    };
});
afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const root of roots.splice(0)) {
        assert.equal(dirname(resolve(root)), resolve(tmpdir()));
        assert.ok(basename(root).startsWith('qqbot-audit-desktop-'));
        rmSync(root, { recursive: true, force: true });
    }
    assert.equal(networkCalls, 0, '全部数据来自临时文件，不得访问网络');
});

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'qqbot-audit-desktop-')); roots.push(root);
    const recentFile = join(root, 'recent'), logFile = join(root, 'log');
    const now = Date.parse('2026-12-08T08:00:00+08:00');
    writeFileSync(recentFile, ['A', 'B'].map((ownerBank, i) => JSON.stringify({
        at: now - 10000 + i * 4000,
        user: `synthetic-${ownerBank}`,
        assistant: `【我答应并记下：看书${ownerBank}】`,
        ownerBank,
    })).join('\n'));
    return { root, recentFile, logFile, now };
}

// 当前 DesktopLogTurn 类型还未带 ownerBank；用窄类型读目标字段，避免为了测试改 src。
const ownerOf = (row: object): string | undefined => (row as { ownerBank?: string }).ownerBank;

test.skip('审查反例（待修）：报告 2 —— 桌面入账副本必须保留归属，承诺视图不得合成 A、B 或丢归属', async () => {
    const f = fixture();
    // 探针：按 desktop.mjs 写两行带 ownerBank 的合成 recent，收进桌面账。
    ingestDesktopRecent({ recentFile: f.recentFile, logFile: f.logFile, now: f.now });
    const rows = readDesktopLog(f.logFile, f.now);
    assert.equal(rows.length, 2, '两行合成 recent 都应入账');

    // 通过线：入账副本保留每行的归属字段，而不是变成 undefined。
    assert.deepEqual(rows.map(ownerOf), ['A', 'B'],
        '入账副本丢失 ownerBank（通过线：直读、转入桌面账、承诺都使用同一套带归属的读口）');

    // 通过线：promise 视图保留归属；按 B 过滤后只应看到 B 的承诺，不混入 A。
    const turns = desktopPromiseTurns(rows);
    assert.deepEqual(turns.map(ownerOf), ['A', 'B'], '承诺抽取后仍须保留每行归属');
    const bTurns = turns.filter(turn => ownerOf(turn) === 'B');
    assert.equal(bTurns.length, 1, '按 B 归属应恰好取到 B 那一轮（通过线：不得丢归属）');
    const bText = desktopMessages(bTurns).map(message => message.content).join('\n');
    assert.ok(bText.includes('看书B') && !bText.includes('看书A'),
        `按 B 归属读取的承诺视图混入了 A：「${bText}」（通过线：A、B 同文不得合成一条）`);

    // 通过线：完整视图里 A、B 各占一条独立承诺，不能合成一条。
    const assistants = desktopMessages(turns).filter(message => message.role === 'assistant');
    assert.equal(assistants.filter(message => message.content.includes('看书A')).length, 1, 'A 的承诺应独立成一条');
    assert.equal(assistants.filter(message => message.content.includes('看书B')).length, 1, 'B 的承诺应独立成一条');
    assert.ok(assistants.every(message => !(message.content.includes('看书A') && message.content.includes('看书B'))),
        'A、B 的承诺被合成了一条（通过线：A/B 同时刻同文不能被合成一条）');
});

test.skip('审查反例（待修）：报告 2 —— 直读（cross-recent）与入账副本必须得出同一套可见集合', async () => {
    const f = fixture();
    // 探针：desktopBlock 直读按 ownerBank=B 过滤，应只见 B。
    const direct = desktopBlock(f.recentFile, f.now, { ownerBank: 'B' });
    assert.ok(direct, '直读应能读到 B 的桌面回合');
    assert.ok(direct.includes('synthetic-B') && direct.includes('看书B'), '直读 B 应只见 B 的原文与承诺记号');
    assert.ok(!direct.includes('synthetic-A') && !direct.includes('看书A'), '直读 B 不得混入 A（直读过滤本身是对的）');

    // 探针：同一批 recent 收进桌面账，按归属过滤入账副本。
    ingestDesktopRecent({ recentFile: f.recentFile, logFile: f.logFile, now: f.now });
    const bRows = readDesktopLog(f.logFile, f.now).filter(row => ownerOf(row) === 'B');
    assert.equal(bRows.length, 1, '入账副本必须保留 B 的归属，才能与直读得出同一套可见集合（通过线：统一授权读口）');
    const fromLog = desktopMessages(desktopPromiseTurns(bRows)).map(message => message.content).join('\n');
    assert.ok(fromLog.includes('看书B') && !fromLog.includes('看书A'),
        `入账副本按 B 过滤后的可见集合与直读不一致：「${fromLog}」（通过线：直读与入账副本必须同一套可见集合）`);
});

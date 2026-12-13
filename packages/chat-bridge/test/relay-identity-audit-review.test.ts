// 审查反例（待修）：对应 docs/reviews/2026-12-13-project-audit.md 第 4 项「消息身份在中继处被压扁」。
// 可复跑脚本：docs/reviews/audit-2026-12-13/checks/relay.mjs。
//
// 这些用例断言的是修复后的目标行为：外部原始身份（real_seq / 时间 / 正文 / 来源）与内部递增序号分离，
// 同一来源重投幂等返回旧结果，撞号异文拒绝并留下冲突证据，只有裸 message_id 且命中多来源时撤回不任意指向一条。
// 当前实现只按裸 message_id / clientId 去重和撤回，达不到上述目标，所以全部用 test.skip 跳过；
// 修好后去掉 skip 即应通过。断言写的是目标行为，不是当前错误输出。
// 只用内存账与假的 koishi / apps / upstream，不碰网络、不写真实数据目录。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createRelayCore, ok } from '../src/core.ts';
import { createLedger, memoryLedgerStorage } from '../src/ledger.ts';
import { createMediaStore } from '../src/media.ts';
import type { OneBotResponse, ServerFrame } from '../src/types.ts';
import { HER, OWNER, PNG, tempDir } from './helpers.ts';

const T0 = 1_800_000_000_000;
const text = (value: string) => [{ type: 'text', data: { text: value } }];

function setup(t: TestContext) {
    const storage = memoryLedgerStorage();
    const ledger = createLedger(storage);
    const media = createMediaStore({ dir: tempDir(t) });
    const pushed: Record<string, unknown>[] = [];
    const frames: ServerFrame[] = [];
    let respond = (action: string, _params: unknown): OneBotResponse =>
        action === 'send_private_msg' ? ok({ message_id: 500 }) : ok(null);
    const core = createRelayCore({
        config: { ownerId: OWNER, ownerName: '阿明', selfId: HER, selfName: '小瑶', delivery: 'both' },
        ledger, media,
        fetcher: async () => PNG,
        now: () => T0,
        upstream: { connected: () => true, call: async (action, params) => respond(action, params) },
        koishi: { connected: () => true, push: event => { pushed.push(event); } },
        apps: { broadcast: frame => { frames.push(frame); } },
        localMediaUrl: id => `http://127.0.0.1:1/media/${id}`,
        log: () => {},
    });
    return { core, ledger, storage, pushed, frames, setRespond(next: typeof respond) { respond = next; } };
}

const appSend = (clientId: string, value = 'same') =>
    ({ type: 'send', clientId, parts: [{ kind: 'text', text: value }] });

test.skip('审查反例（待修）：报告 4 —— 同一来源同一条消息重投两次只入账一条且幂等', async t => {
    const h = setup(t);
    const first = await h.core.appCommand(appSend('c1', '同一条'));
    const again = await h.core.appCommand(appSend('c1', '同一条'));
    // 目标：同一来源重投返回旧结果（幂等），不新增账目，也不重复交给 Koishi
    assert.deepEqual(again, first);
    assert.equal(h.ledger.seq, 1);
    assert.equal(h.pushed.length, 1);
});

test.skip('审查反例（待修）：报告 4 —— 同一 message_id 不同 real_seq/时间/正文应留两条独立记录', async t => {
    const h = setup(t);
    const base = { post_type: 'message', message_type: 'private', user_id: OWNER, message_id: 33 };
    h.core.handleUpstreamEvent({ ...base, real_seq: '1', time: 1_800_000_000, message: text('sample-1') });
    h.core.handleUpstreamEvent({ ...base, real_seq: '2', time: 1_800_000_100, message: text('sample-2') });
    await h.core.idle();
    // 目标：撞号异文不能被静默吞掉，recentMessages 里两条都要看得见
    const seen = h.ledger.recentMessages(10).flatMap(m => m.parts.flatMap(p => p.kind === 'text' ? [p.text] : []));
    assert.ok(seen.includes('sample-1') && seen.includes('sample-2'), `撞号异文应留两条: ${JSON.stringify(seen)}`);
});

test.skip('审查反例（待修）：报告 4 —— appCommand 同一 clientId 换正文不得返回旧 ACK，应给出冲突', async t => {
    const h = setup(t);
    const first = await h.core.appCommand(appSend('c1', 'first'));
    const again = await h.core.appCommand(appSend('c1', 'first'));
    // 同一正文重发：幂等，仍只推一次
    assert.deepEqual(again, first);
    assert.equal(h.pushed.length, 1);
    // 换正文：必须返回可判定的冲突，不能把旧 ACK 当成功返回
    const conflict = await h.core.appCommand(appSend('c1', 'other'));
    assert.ok(
        conflict.some(frame => frame.type === 'error' || (frame as Record<string, unknown>).conflict === true),
        `撞 clientId 异文应返回冲突，而不是旧 ACK: ${JSON.stringify(conflict)}`,
    );
});

test.skip('审查反例（待修）：报告 4 —— 裸 message_id 命中多条来源时撤回不得任意指向一条', async t => {
    const h = setup(t);
    // 同一个裸 id 来自两个来源：一条 QQ 上的他、一条 App 上的她
    h.ledger.appendMessage({ id: 33, from: 'me', via: 'qq', at: T0, parts: [{ kind: 'text', text: 'QQ 那条' }] });
    h.ledger.appendMessage({ id: 33, from: 'her', via: 'app', at: T0 + 1, parts: [{ kind: 'text', text: 'App 那条' }] });
    // 目标：裸 id 撞了多个来源，撤回必须明确失败（或留下冲突证据），不能静默只撤其中一条
    const reply = await h.core.handleAction('delete_msg', { message_id: 33 });
    assert.equal(reply.status, 'failed', `裸 id 撞多来源的撤回不该静默成功: ${JSON.stringify(reply)}`);
});

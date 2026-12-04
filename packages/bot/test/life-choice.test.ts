// 空闲时做什么她自己挑（硬编码改造第六批第二步，QQBOT_LIFE_CHOICE）。
// 只用合成角色卡、临时目录和按剧本回答的假模型；不读真实角色资料、不连模型和网络。

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import {
    judgeLifeChoice, LIFE_CHOICE_KEEP, LIFE_CHOICE_SYSTEM, lifeChoiceLedger, lifeChoiceMessages, parseLifeChoice, recordedPick,
    type FreeDecision, type LifeChoiceAsk, type LifeChoiceMessage, type LifeChoiceRecord,
} from '../src/life/life-choice.ts';
import { bodyAt } from '../src/life/body.ts';
import type { NeedsSnapshot } from '../src/life/needs.ts';
import { loadCharacterCard } from '../src/st/card.ts';
import { actionQueue, settlingWorld } from '../src/world/action-queue.ts';
import type { LifeEvent } from '../src/world/life-events.ts';
import { chooseAt, lifeChoiceFor, lifeExecutor, type LifeSources } from '../src/world/life-selector.ts';
import { worldAt, worldState } from '../src/world/world.ts';
import { syntheticCardPath } from './fixtures/card.ts';

const card = loadCharacterCard(syntheticCardPath('boyfriend'));
const schedule = card.schedule!;
const herWorld = card.herWorld!;
const at = (text: string) => new Date(`${text}+08:00`);
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), 'qqbot-life-choice-')); dirs.push(dir); return dir; };

// 合成卡 9 月上旬的两天（ADR 0045 的 14 天用例也从这里起）；精力起点压低，规则会更常把空闲改成躺着
const START = at('2026-09-07T08:00:00');
const END = at('2026-09-09T08:00:00');
const anchor: NeedsSnapshot = { at: START.toISOString(), energy: 30, hunger: 35, stress: 40 };
const plain: LifeSources = {
    schedule, plans: herWorld.plans, books: card.books, needsAnchor: anchor,
    worldAt: time => worldAt(herWorld, schedule, time), events: () => [],
    ...(herWorld.body ? { bodyAt: (time: Date) => bodyAt(herWorld.body!, schedule, time) } : {}),
};

/** 读交给模型的那几行可选项：「1. 学习（作业）（本来的打算）」 */
const optionLines = (messages: LifeChoiceMessage[]) => messages[1]!.content.split('\n').filter(line => /^\d+\. /.test(line));
/** 假模型：按剧本挑一件（返回 1 起的编号；undefined 就说拿不准） */
const scripted = (pick: (lines: string[]) => number | undefined, calls: LifeChoiceMessage[][] = []): LifeChoiceAsk => async messages => {
    calls.push(messages);
    const n = pick(optionLines(messages));
    return n === undefined ? '{"choice": 1, "why": "说不好", "sure": false}' : `好的。{"choice": ${n}, "why": "想歇会儿", "sure": true} 这样就行 }`;
};
const pickLabel = (label: string, otherwise?: number) => (lines: string[]) => {
    const found = lines.findIndex(line => line.replace(/^\d+\. /, '').startsWith(label));
    return found >= 0 ? found + 1 : otherwise;
};

/** 每 10 分钟一轮（和线上的 LIFE_TICK_MS 一样）：先结算（fill），再问下一件（prepare）。返回她自己的行动、日志、问了几次 */
async function live(dir: string, options: { ask?: LifeChoiceAsk; restartAt?: Date; end?: Date } = {}) {
    let clock = START.getTime();
    const logs: string[] = [];
    // 和 app.ts 一样接：执行器读不带结算的那一层世界（ledgerWorld.at），fill 挂在 settlingWorld 的排程上；定时任务先 events() 再 prepare
    const open = () => {
        const ledger = worldState(herWorld, schedule, message => logs.push(message), join(dir, 'world'), () => clock);
        const queue = actionQueue(join(dir, 'world', 'action-queue.json'), message => logs.push(message));
        const choice = options.ask ? lifeChoiceFor(dir, options.ask, message => logs.push(message), true) : {};
        const executor = lifeExecutor({ ...plain, worldAt: time => ledger.at(herWorld, schedule, time), events: () => ledger.events() }, queue,
            { since: START, log: message => logs.push(message), ...choice });
        const world = settlingWorld(ledger, queue, () => clock, now => executor.fill(now));
        return { world, executor };
    };
    let { world, executor } = open();
    for (; clock <= (options.end ?? END).getTime(); clock += 600_000) {
        if (options.restartAt && clock === options.restartAt.getTime()) ({ world, executor } = open());
        world.events();
        await executor.prepare(new Date(clock));
    }
    return { events: world.events().filter(event => event.id.startsWith('life:')), logs };
}
const shape = (events: readonly LifeEvent[]) => events.map(e => [e.id, e.endedAt, e.result, e.subject ?? '', e.target ?? ''].join('|'));
const records = (dir: string): LifeChoiceRecord[] => (readdirSync(join(dir, 'world')).includes('life-choices.json') ? JSON.parse(readFileSync(join(dir, 'world', 'life-choices.json'), 'utf8')).choices : []);

describe('她自己挑：没开时和原来一样', () => {
    test('没给 choice：prepare 什么都不做，选择器不算可选项（Choice 里没有 free），不建记录文件', async () => {
        const dir = tmp();
        const { logs } = await live(dir);
        assert.ok(!readdirSync(join(dir, 'world')).includes('life-choices.json'));
        assert.ok(!logs.some(line => line.includes('她挑空闲安排')));
        for (let t = START.getTime(); t < START.getTime() + 24 * 3_600_000; t += 30 * 60_000) {
            const choice = chooseAt(new Date(t), plain);
            assert.ok(!('free' in choice && choice.free), '没接 choiceAt 时不带 free');
        }
        assert.deepEqual(lifeChoiceFor(dir, scripted(() => 1), () => undefined, false), {});
    });
});

describe('她自己挑：接线和回退', () => {
    // 不能断言「和没开时逐条相同」：没开时规则会翻——22:10 按还没结算的账算出精力 24.8 先排了躺着，22:20 刚做完的看书结算进账、
    // 精力变成 25.2，复核时规则改判看书，把躺着换掉。她判过的那一刻有记录，复核还是同一个答案，不跟着翻。所以核对的是：
    // 每次她都挑判的那一刻规则会挑的那件，行动账照记录走，上课吃饭睡觉一件不动
    test('她每次都挑判的那一刻规则会挑的那件：行动账照记录走，不随结算前后来回翻；上课、吃饭、睡觉和没开时一样', async () => {
        const off = await live(tmp());
        const calls: LifeChoiceMessage[][] = [];
        const dir = tmp();
        const decisions: FreeDecision[] = [];
        // 规则会挑的是第几件：liveWith 在 prepare 问之前把同一刻的 free 放进 decisions
        const agree: LifeChoiceAsk = async (messages, limits) => {
            calls.push(messages);
            assert.deepEqual(limits, { maxTokens: 120, timeoutMs: 5_000 });
            return `{"choice": ${decisions.at(-1)!.byRules + 1}, "why": "按规矩", "sure": true}`;
        };
        const on = await liveWith(dir, agree, decisions);
        assert.ok(calls.length > 5, `两天里问过不少次（${calls.length}）`);
        const picked = on.logs.filter(line => line.startsWith('她挑空闲安排：') && line.includes('件里挑了'));
        assert.equal(picked.length, records(dir).length);
        assert.ok(picked.every(line => line.endsWith('（和规则会挑的一样）')), picked.join('\n'));
        let followed = 0;
        for (const record of records(dir)) {
            const event = on.events.find(e => e.startedAt === record.at);
            if (!event) continue; // 判完以后世界变了（可选项不一样），那一刻按规则排了别的
            const chosen = record.options[record.chosen]!;
            assert.deepEqual([event.kind, event.subject], [chosen.kind, chosen.subject], `${record.at} 照记录排`);
            followed++;
        }
        assert.ok(followed > 5, `行动账里照记录排的（${followed}）`);
        const hard = (events: readonly LifeEvent[]) => events.filter(e => ['attend_class', 'eat', 'meet', 'sleep'].includes(e.kind)).map(e => e.id);
        assert.deepEqual(hard(on.events), hard(off.events));
    });

    test('她想歇就挑躺会儿以外的轻松事：行动账跟着她挑的走；上课、吃饭、睡觉一件不动；重启后从记录接上，结果一样', async () => {
        const off = await live(tmp());
        const a = tmp();
        const b = tmp();
        const ask = scripted(pickLabel('找点轻松的事做', 1));
        const direct = await live(a, { ask });
        const restarted = await live(b, { ask, restartAt: at('2026-09-08T08:00:00') });
        assert.deepEqual(shape(restarted.events), shape(direct.events), '重启后按记录接上');
        const light = direct.events.filter(e => e.kind === 'leisure' && e.subject === '找点轻松的事做');
        const lightOff = off.events.filter(e => e.kind === 'leisure' && e.subject === '找点轻松的事做');
        assert.ok(light.length > lightOff.length, `她挑的轻松事真的排上了（${lightOff.length} → ${light.length}）`);
        const hard = (events: readonly LifeEvent[]) => events.filter(e => ['attend_class', 'eat', 'meet'].includes(e.kind)).map(e => `${e.id}|${e.endedAt}`);
        assert.deepEqual(hard(direct.events), hard(off.events), '上课、吃饭、见面不交给她');
        assert.deepEqual(direct.events.filter(e => e.kind === 'sleep').map(e => e.id), off.events.filter(e => e.kind === 'sleep').map(e => e.id));
        for (const record of records(a)) {
            assert.ok(record.options.length > 1);
            assert.ok(record.options.every(option => ['study', 'rest', 'read_book', 'leisure', 'work_on_project'].includes(option.kind)), '只在空闲的几件里挑');
        }
    });

    for (const [name, ask] of [
        ['拿不准', scripted(() => undefined)],
        ['出错', (async () => { throw new Error('网关挂了'); }) as LifeChoiceAsk],
        ['读不懂', (async () => '我想想……') as LifeChoiceAsk],
        ['编号不对', (async () => '{"choice": 99, "why": "x", "sure": true}') as LifeChoiceAsk],
    ] as const) {
        test(`${name}：不记、照旧按规则，两天行动账和没开时逐条相同；日志只写原因`, async () => {
            const off = await live(tmp());
            const dir = tmp();
            const on = await live(dir, { ask, end: at('2026-09-08T08:00:00') });
            const offDay = off.events.filter(e => Date.parse(e.endedAt) <= at('2026-09-08T08:00:00').getTime());
            const onDay = on.events.filter(e => Date.parse(e.endedAt) <= at('2026-09-08T08:00:00').getTime());
            assert.deepEqual(shape(onDay), shape(offDay));
            assert.deepEqual(records(dir).length, 0);
            const lines = on.logs.filter(line => line.includes('她挑空闲安排'));
            assert.ok(lines.some(line => /这次没用上（(unsure|error|unreadable|out_of_range)）/.test(line)));
            assert.ok(!lines.some(line => line.includes('网关挂了')), '不把出错原文写进日志');
        });
    }

    test('问的这几秒里那一刻已经排上了：扔掉结论，不改排好的', async () => {
        const dir = tmp();
        let clock = at('2026-09-07T11:00:00').getTime();
        const logs: string[] = [];
        const ledger = worldState(herWorld, schedule, message => logs.push(message), join(dir, 'world'), () => clock);
        const queue = actionQueue(join(dir, 'world', 'action-queue.json'), message => logs.push(message));
        // 假模型回话之前，时间过去了一大截、有人读了世界（聊天那边），执行器把后面都排上了
        const slow: LifeChoiceAsk = async () => {
            clock += 6 * 3_600_000;
            world.events();
            return '{"choice": 1, "why": "就它", "sure": true}';
        };
        const executor = lifeExecutor({ ...plain, worldAt: time => ledger.at(herWorld, schedule, time), events: () => ledger.events() }, queue,
            { since: START, log: message => logs.push(message), ...lifeChoiceFor(dir, slow, message => logs.push(message), true) });
        const world = settlingWorld(ledger, queue, () => clock, now => executor.fill(now));
        world.events();
        await executor.prepare(new Date(clock));
        assert.ok(logs.includes('她挑空闲安排：问完那一刻已经排上了，这次不用'), logs.filter(l => l.includes('她挑')).join('\n'));
        assert.ok(!readdirSync(join(dir, 'world')).includes('life-choices.json') || records(dir).length === 0);
    });

    test('问的时候抛错（比如约定来源读不了）：prepare 不往外抛，记一行', async () => {
        const dir = tmp();
        const logs: string[] = [];
        const queue = actionQueue(join(dir, 'world', 'action-queue.json'));
        const executor = lifeExecutor({ ...plain, appointmentsBetween: () => { throw new Error('约定状态读不了'); } }, queue,
            { since: at('2026-09-07T11:15:00'), log: message => logs.push(message), ...lifeChoiceFor(dir, scripted(() => 1), () => undefined, true) });
        await executor.prepare(at('2026-09-07T11:00:00'));
        assert.ok(logs.some(line => /她挑空闲安排：这一轮没问（Error），到点照旧按规则/.test(line)));
        assert.ok(!logs.some(line => line.includes('约定状态读不了')));
    });
});

describe('她自己挑：交给模型的和读回来的', () => {
    const decision: FreeDecision = {
        at: at('2026-09-09T15:20:00'), until: at('2026-09-09T17:30:00'),
        options: [{ kind: 'study', subject: '作业' }, { kind: 'rest', subject: '躺会儿' }, { kind: 'leisure', subject: '找点轻松的事做' }, { kind: 'read_book', subject: card.books[0]!.id }],
        planned: 0, byRules: 1,
        needs: { at: at('2026-09-09T15:20:00').toISOString(), energy: 24.6, hunger: 30, stress: 55 },
        humanValues: { motivation: 30, boredom: 60 },
    };
    test('消息只有时刻、她的状态和几件可选的事：编号从 1 起、本来的打算标出来，不带聊天和账号', () => {
        const messages = lifeChoiceMessages(decision, card.books);
        assert.equal(messages[0]!.content, LIFE_CHOICE_SYSTEM);
        const user = messages[1]!.content;
        assert.match(user, /^现在是周三 15:20，到 17:30 之前都空着。/);
        assert.match(user, /你这会儿：精力 25\/100（越高越有劲），饿 30\/100，压力 55\/100，想做正事的劲 30\/100，闷 60\/100。/);
        assert.deepEqual(optionLines(messages), ['1. 学习（作业）（本来的打算）', '2. 躺会儿', '3. 找点轻松的事做', `4. 看《${card.books[0]!.title}》`]);
        assert.doesNotMatch(user, /QQ|\d{6,}|他说|聊天/);
        assert.match(LIFE_CHOICE_SYSTEM, /上课、吃饭、约好的事、赶作业不在这里/);
    });

    test('读回复：按配对括号取第一个对象，尾巴里的 } 不碍事；编号、sure、why 都要对', () => {
        assert.deepEqual(parseLifeChoice('好。{"choice": 2, "why": "累 了\\n想躺", "sure": true} 格式是 {"x":1} 这样', 4), { chosen: 1, why: '累 了 想躺' });
        assert.deepEqual(parseLifeChoice('{"choice": 3, "sure": true}', 4), { chosen: 2, why: '' });
        assert.deepEqual(parseLifeChoice('{"choice": 3, "why": "x", "sure": false}', 4), { fallback: 'unsure' });
        assert.deepEqual(parseLifeChoice('{"choice": 3, "why": "x"}', 4), { fallback: 'unsure' });
        assert.deepEqual(parseLifeChoice('{"choice": 0, "sure": true}', 4), { fallback: 'out_of_range' });
        assert.deepEqual(parseLifeChoice('{"choice": 5, "sure": true}', 4), { fallback: 'out_of_range' });
        assert.deepEqual(parseLifeChoice('{"choice": 1.5, "sure": true}', 4), { fallback: 'unreadable' });
        assert.deepEqual(parseLifeChoice('{"choice": "2", "sure": true}', 4), { fallback: 'unreadable' });
        assert.deepEqual(parseLifeChoice('[1]', 4), { fallback: 'unreadable' });
        assert.deepEqual(parseLifeChoice('我选第二个', 4), { fallback: 'unreadable' });
        assert.deepEqual(parseLifeChoice('{"choice": 2, "sure": tru', 4), { fallback: 'unreadable' });
        assert.equal((parseLifeChoice(`{"choice": 1, "why": "${'很'.repeat(80)}", "sure": true}`, 4) as { why: string }).why.length, 30);
    });

    test('超时、出错都回 fallback，不抛', async () => {
        const never: LifeChoiceAsk = () => new Promise(() => undefined);
        assert.deepEqual(await judgeLifeChoice(decision, never, card.books, { maxTokens: 120, timeoutMs: 20 }), { fallback: 'timeout' });
        assert.deepEqual(await judgeLifeChoice(decision, () => { throw new Error('x'); }, card.books), { fallback: 'error' });
        assert.deepEqual(await judgeLifeChoice(decision, async () => '{"choice": 3, "why": "闷", "sure": true}', card.books), { chosen: 2, why: '闷' });
    });

    test('记录：可选项和现在一样才用；顺序、件数、哪件不同都不算', () => {
        const record: LifeChoiceRecord = { at: decision.at.toISOString(), options: [...decision.options], chosen: 2, why: '闷', decidedAt: decision.at.toISOString() };
        assert.deepEqual(recordedPick(record, decision.options), decision.options[2]);
        assert.equal(recordedPick(undefined, decision.options), undefined);
        assert.equal(recordedPick(record, decision.options.slice(0, 3)), undefined, '书读完了少一件');
        assert.equal(recordedPick(record, [decision.options[1]!, decision.options[0]!, ...decision.options.slice(2)]), undefined, '顺序变了');
        assert.equal(recordedPick(record, [{ kind: 'study', subject: '复习' }, ...decision.options.slice(1)]), undefined, '打算改了');
    });
});

describe('她自己挑：记录文件', () => {
    const record = (minute: number, chosen = 0): LifeChoiceRecord => ({
        at: new Date(Date.UTC(2026, 8, 7, 0, minute)).toISOString(), options: [{ kind: 'rest', subject: '躺会儿' }, { kind: 'leisure', subject: '追剧' }],
        chosen, why: '', decidedAt: new Date(Date.UTC(2026, 8, 7)).toISOString(),
    });
    test('同一时刻判过就不再改；重开读回来一样；只留最近 LIFE_CHOICE_KEEP 条', () => {
        const dir = tmp();
        const path = join(dir, 'world', 'life-choices.json');
        const ledger = lifeChoiceLedger(path);
        assert.equal(ledger.add(record(0, 1)), true);
        assert.equal(ledger.add(record(0, 0)), false, '同一时刻不改');
        assert.equal(lifeChoiceLedger(path).at(new Date(record(0).at))?.chosen, 1);
        for (let i = 1; i <= LIFE_CHOICE_KEEP + 5; i++) ledger.add(record(i));
        const kept = JSON.parse(readFileSync(path, 'utf8')).choices as LifeChoiceRecord[];
        assert.equal(kept.length, LIFE_CHOICE_KEEP);
        assert.equal(lifeChoiceLedger(path).at(new Date(record(0).at)), undefined, '最早的挤掉了');
        assert.equal(ledger.add({ ...record(999), chosen: 5 }), false, '下标越界的不收');
    });

    test('文件坏了：挪开、从头开始，不拦启动', () => {
        const dir = tmp();
        const path = join(dir, 'world', 'life-choices.json');
        lifeChoiceLedger(path);
        writeFileSync(path, '{"version": 1, "choices": [{"at": "坏的"}]}');
        const logs: string[] = [];
        const ledger = lifeChoiceLedger(path, message => logs.push(message));
        assert.equal(ledger.at(new Date(record(0).at)), undefined);
        assert.ok(logs.some(line => line.includes('她挑的空闲安排')));
        assert.equal(ledger.add(record(0)), true);
    });
});

/** 第一条用例要知道「规则会挑的是第几件」：包一层，在 prepare 问之前从选择器拿到同一份 free */
async function liveWith(dir: string, ask: LifeChoiceAsk, decisions: FreeDecision[]) {
    const wrapped: LifeChoiceAsk = (messages, limits) => {
        decisions.push(pendingDecision!);
        return ask(messages, limits);
    };
    let pendingDecision: FreeDecision | undefined;
    let clock = START.getTime();
    const logs: string[] = [];
    const ledgerState = worldState(herWorld, schedule, message => logs.push(message), join(dir, 'world'), () => clock);
    const queue = actionQueue(join(dir, 'world', 'action-queue.json'), message => logs.push(message));
    // 和 app.ts 一样接（见 live）
    const sources: LifeSources = { ...plain, worldAt: time => ledgerState.at(herWorld, schedule, time), events: () => ledgerState.events() };
    const choice = lifeChoiceFor(dir, wrapped, message => logs.push(message), true);
    const executor = lifeExecutor(sources, queue, { since: START, log: message => logs.push(message), ...choice });
    const world = settlingWorld(ledgerState, queue, () => clock, now => executor.fill(now));
    const probe: LifeSources = { ...sources, choiceAt: at => choice.choice!.ledger.at(at) };
    for (; clock <= END.getTime(); clock += 600_000) {
        world.events();
        // 找到 prepare 会问的那一刻（和 prepareChoice 一样从游标往后走），先把它的 free 放好
        pendingDecision = undefined;
        const pending = queue.pending().filter(item => item.id.startsWith('life:')).map(item => Date.parse(item.event.at));
        const settled = ledgerState.events().filter(e => e.id.startsWith('life:')).map(e => Date.parse(e.endedAt));
        let cursor = new Date(Math.max(START.getTime(), ...pending, ...settled));
        for (let guard = 0; cursor.getTime() <= clock + 20 * 60_000 && guard < 200; guard++) {
            const next = chooseAt(cursor, probe);
            if ('skipTo' in next) { cursor = next.skipTo > cursor ? next.skipTo : new Date(cursor.getTime() + 60_000); continue; }
            pendingDecision = next.free;
            break;
        }
        await executor.prepare(new Date(clock));
    }
    return { events: world.events().filter(event => event.id.startsWith('life:')), logs };
}

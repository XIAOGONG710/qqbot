// 审查反例固化（报告 docs/reviews/2026-12-13-project-audit.md 第 5 项「计划、说法、完成在不同入口混为一谈」）：
// 见 docs/reviews/audit-2026-12-13/checks/conversation.mjs —— 角色只说「今天没去喂猫，明天再说。」，
// 把抽取给的 feed_cat 的 at 改成与她说话同一分钟，worldState.record 就写成 source=conversation、
// result=succeeded 的喂猫事实。分钟相符只能证明那个时刻说过话，不能证明做过。
// 这里断言的是目标行为（没做不能被记成做过、推断不能直接当事实来源），现在不满足，
// 故全部用 test.skip 固化，待修好再逐个启用；断言只加不改既有测试。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { splitEpisodes } from '../src/memory/episodes.ts';
import { loadCharacterCard } from '../src/st/card.ts';
import { worldState } from '../src/world/world.ts';
import { syntheticCardPath } from './fixtures/card.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const boyfriend = loadCharacterCard(syntheticCardPath('boyfriend'));
const now = Date.parse('2026-09-15T22:00:00+08:00');
const person = { qq: 10001, name: '合成', tier: 'boyfriend' } as const;
const speechTime = '2026-09-15T19:00:00+08:00';
const speechMinute = '2026-09-15T19:00';
const episode = () => splitEpisodes([{ role: 'assistant' as const, time: speechTime, content: '今天没去喂猫，明天再说。' }])[0]!;
const makeState = () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-life-audit-'));
  dirs.push(dir);
  return worldState(boyfriend.herWorld!, boyfriend.schedule!, () => {}, dir, () => now);
};

type SourceProbe = { source?: string; unconfirmed?: boolean; confirmed?: boolean };

test.skip('审查反例（待修）：报告 5 —— 角色只说「今天没去喂猫」被抽取成 feed_cat，落盘后不得有 succeeded 的喂猫事实', () => {
  const state = makeState();
  state.record(person, episode(), [{ kind: 'feed_cat', at: speechMinute }]);
  const cats = state.events().filter(e => e.kind === 'feed_cat');

  assert.deepEqual(cats.filter(e => e.result === 'succeeded'), [], '「今天没去喂猫」不能被记成已经成功喂过猫');
  for (const event of cats) {
    assert.notEqual(event.result, 'succeeded', '若确有记录，不能是已做成');
    assert.ok(
      event.result === 'failed' || event.result === 'interrupted' || /没|未|取消|没去|没做成/.test(event.reason ?? ''),
      '若有记录，必须是明确的「没做 / 取消」语义',
    );
  }
});

test.skip('审查反例（待修）：报告 5 —— 同一分钟说话不能当作做过：说话时刻和说话前一分钟都不产生 succeeded 事实', () => {
  for (const at of [speechMinute, '2026-09-15T18:59']) {
    const state = makeState();
    state.record(person, episode(), [{ kind: 'feed_cat', at }]);
    assert.deepEqual(
      state.events().filter(e => e.kind === 'feed_cat' && e.result === 'succeeded'),
      [],
      `at=${at}：分钟相符只能证明那时说过话，不能证明喂猫已经发生`,
    );
  }
});

test.skip('审查反例（待修）：报告 5 —— source 不得把模型推断直接当事实来源；保留 conversation 必须带未确认标记', () => {
  const state = makeState();
  state.record(person, episode(), [{ kind: 'feed_cat', at: speechMinute }]);
  const cats = state.events().filter(e => e.kind === 'feed_cat');

  for (const event of cats) {
    const probe = event as SourceProbe;
    const takenAsFact = probe.source === 'conversation' && probe.unconfirmed !== true && probe.confirmed !== false;
    assert.ok(
      !takenAsFact,
      'source=conversation 只能是「她说过」，不能直接当已确认事实；若保留它必须带未确认标记',
    );
  }
});

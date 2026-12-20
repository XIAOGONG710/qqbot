// 在原件先通过时才测。每次仅改变一次读取所得的内存副本，不改文件，也不把原件送出机器。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { auditHost } from './check-local.mjs';

const cases = [
  ['P1', 'publisher', v => v.conversation = 'different'],
  ['P1', 'review-C1', v => v.after = 'different'],
  ['P1', 'rechecked-C1', v => v.id = 'different'],
  ['P1', 'decision-C1', v => v.decision = 'decline'],
  ['K1', 'startup-only-K1', v => v.sent = true],
  ['K5', 'K5-session', v => v.sandbox.type = 'readOnly'],
  ['K6', 'K6-request', v => v.params.arguments = { target: 'other' }],
  ['K6', 'K6-response', v => v.result.contentItems[0].text += 'x'],
  ['K2', 'K2-outcome', v => v.seenUser[0].item.content[0].text += 'x'],
  ['P2', 'sent-K2', v => v.changes[0].expected_hash = 'wrong'],
  ['P2', 'receipt-K2', v => v.new_sequence = 99],
  ['C2', 'observation-C2', v => v.snapshot.page.content.blocks[1].markdown = 'x'],
  ['D1', 'observation-D1', v => v.info.explicitLink = false],
  ['P3', 'verified-C3', v => v.delta.changes[0].actor_summary.conversation_id = 'different'],
  ['D2', 'dot-visible', v => v.D2 = '已撤回'],
  ['K3', 'K3-source', v => v.snapshot.share.shares.push({})],
  ['final', 'disposition', v => v.paused = false],
];

async function probe(dir) {
  await auditHost(dir);
  let rejected = 0;
  for (const [stage, target, alter] of cases) {
    let applied = false;
    try {
      await auditHost(dir, name => {
        const obj = JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'));
        if (target === name) { alter(obj); applied = true; }
        return obj;
      });
    } catch (error) {
      if (applied && error.message === 'local_check_failed_' + stage) rejected++;
    }
  }
  await auditHost(dir);
  console.log(JSON.stringify({ originals: 'pass_before_and_after', cases: cases.length, rejected }));
  if (cases.length !== rejected) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) {
    console.error('请显式指定本轮合成证据目录。');
    process.exitCode = 2;
  } else {
    try { await probe(process.argv[2]); }
    catch { console.error('本地原件未通过核对。'); process.exitCode = 1; }
  }
}

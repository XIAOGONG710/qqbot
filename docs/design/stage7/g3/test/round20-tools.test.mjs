import test from 'node:test';
import assert from 'node:assert/strict';
import { publishFromTools } from '../demo/round20/relay.mjs';
import { route } from '../demo/round20/gate.mjs';
import { laboratory } from './round20-fixture.mjs';

function attach(t) {
  const x = laboratory(t);
  const log = [];
  const rev = n => String(40 + n).repeat(20);
  const suite = ['tests 12', 'pass 12', 'fail 0', 'cancelled 0', 'todo 0', 'skipped 0'];
  const invoke = async n => {
    const source = {
      tip: () => ({ branch: 'stage7-g3-review-fixes', head: rev(n), remote: rev(n), parents: [rev(n - 1)],
        dirty: false, origin: 'git@github.com:XIAOGONG710/qqbot.git',
        changed: ['docs/design/stage7/g3/demo/round20/checkpoint.json'] }),
      load: () => JSON.stringify({ round: 20, revision: n, samples: [], instruction: 'unchanged' }),
      run: () => suite.map(s => 'ℹ ' + s).join('\n'),
    };
    const api = {
      async readPage(args) {
        assert.deepEqual(args, { page_id: x.bind.id, stream_kind: 'content' });
        log.push('read');
        return { structuredContent: (await x.io.observe()).page };
      },
      async getPageSharing(args) {
        assert.deepEqual(args, { page_id: x.bind.id });
        log.push('roster');
        return { structuredContent: structuredClone(x.snapshot.share) };
      },
      editPage: payload => save('append', payload),
      patchPage: payload => save('replace', payload),
    };
    async function save(type, payload) {
      log.push(type);
      return { structuredContent: await x.io.send(type, payload), isError: x.reject };
    }
    return publishFromTools({ bind: x.bind, commit: rev(n) }, api, request => {
      log.push(request.action);
      assert.deepEqual(Object.keys(request.key).sort(), ['hashes', 'ids', 'key', 'page', 'sequence']);
      assert.doesNotMatch(JSON.stringify(request), /第十九轮|第二十轮|markdown/);
      return route(x.file, request, source);
    });
  };
  return { invoke, log, x };
}

test('R20 宿主直连时只从受信本地端取得公开进度，先复查再追加，后续走单段补丁', async t => {
  const { invoke, log, x } = attach(t);
  for (const revision of [1, 2, 3]) {
    assert.equal((await invoke(revision)).action, 'verified');
    assert.equal(x.state().revision, revision);
    assert.deepEqual(log.splice(0), ['read', 'roster', 'claim', 'read', 'roster',
      revision === 1 ? 'append' : 'replace', 'read', 'roster', 'finish']);
    assert.equal((await invoke(revision)).action, 'unchanged');
    assert.deepEqual(log.splice(0), ['read', 'roster', 'claim']);
  }
});

test('R20 工具外层报告错误，即使内层有回执且回读相符也停在待查', async t => {
  const { invoke, log, x } = attach(t);
  x.reject = true;
  await assert.rejects(invoke(1), /missing_receipt/);
  assert.ok(x.state().pending);
  assert.deepEqual(log.slice(-3), ['append', 'read', 'roster']);
  await assert.rejects(invoke(1), /pending/);
  assert.equal(x.sends.length, 1);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { makeTempDir, startPair, disposeLab } from './helpers.mjs';
import { createClient } from '../demo/round8/client.mjs';

const messages = [{ role: 'system', content: 'JSON' }, { role: 'user', content: 'synthetic' }];

test('失败也消耗请求名额，重建客户端不清零，不跟随跳转，不打印请求和错误正文', async t => {
  const dir = makeTempDir('g3-r8-count-');
  t.after(() => disposeLab(dir));
  let count = 0;
  const transport = async (url, init) => {
    count++;
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body).messages, messages);
    assert.equal(init.body.includes('synthetic-credential'), false);
    if (count === 1) return new Response('should never print', { status: 429 });
    return Response.json({ choices: [{ message: { content: '{"status":"unknown"}' } }],
      usage: { total_tokens: 8 }, model: 'fixture' });
  };
  const client = () => createClient({ key: 'synthetic-credential', dir, transport });
  await assert.rejects(client()(messages), { message: 'model_http_429' });
  for (let i = 1; i < 12; i++) {
    const r = await client()(messages);
    assert.equal(r.tokens, 8);
    assert.equal(r.content, '{"status":"unknown"}');
  }
  await assert.rejects(client()(messages), { message: 'model_budget_exhausted' });
  assert.equal(count, 12);
});

test('不提供凭据或请求带上历史消息时，在联网前停止', async t => {
  const dir = makeTempDir('g3-r8-budget-');
  t.after(() => disposeLab(dir));
  const transport = () => assert.fail('不应联网');
  assert.throws(() => createClient({ dir, transport }), /model_key_missing/);
  const ask = createClient({ key: 'synthetic-credential', dir, transport });
  await assert.rejects(ask([...messages, { role: 'assistant', content: 'history' }]), /invalid_sample/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('合成演示结束清理自己创建的进程目录，保留外部目录', async () => {
  const p = await startPair('g3-r8-dispose-', { owner: 'idn_lab', disposable: true });
  assert.equal(fs.existsSync(p.base), true);
  await p.cleanup();
  assert.equal(fs.existsSync(p.base), false);
  assert.throws(() => disposeLab(p.base + '-unowned'), /not_lab_dir/);
});

// 跨机原型（模拟）验证：租约轮换、fencing 拒旧写、rev 冲突。
// 明确标注：这是同一进程里的模拟，不是真多机。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Coordinator, FencedWriter } from '../lib/remote-fence.mjs';

test('租约轮换后旧持有者的写被拒', async () => {
  const coord = new Coordinator();
  const a = new FencedWriter(coord, 'node-a');
  const b = new FencedWriter(coord, 'node-b');
  assert.equal(a.tryAcquire(20), true);
  assert.equal(a.write({ v: 1 }).ok, true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(b.tryAcquire(100), true);
  assert.equal(b.epoch, 2);
  const late = a.write({ v: 2 });
  assert.equal(late.ok, false);
  assert.equal(late.reason, 'fencing');
  assert.equal(coord.writes.length, 1);
});

test('同一 epoch 内 rev 冲突被拒', () => {
  const coord = new Coordinator();
  const a = new FencedWriter(coord, 'node-a');
  assert.equal(a.tryAcquire(1000), true);
  assert.equal(a.write({ v: 1 }).ok, true);
  const stale = coord.commit('node-a', a.epoch, 0, { v: 9 });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'rev-conflict');
});

test('续租成功后可以继续写', () => {
  const coord = new Coordinator();
  const a = new FencedWriter(coord, 'node-a');
  assert.equal(a.tryAcquire(1000), true);
  assert.equal(a.write({ v: 1 }).ok, true);
  assert.equal(coord.renew('node-a', a.epoch, 1000), true);
  assert.equal(a.write({ v: 2 }).ok, true);
  assert.equal(coord.rev, 2);
});

test('模拟边界：同一进程内，不覆盖网络分区与时钟漂移', () => {
  // 这条测试只把「模拟能力」钉住：协调器是内存对象，没有网络。
  const coord = new Coordinator();
  assert.equal(typeof coord.acquire, 'function');
  assert.equal(coord.lease, null);
});

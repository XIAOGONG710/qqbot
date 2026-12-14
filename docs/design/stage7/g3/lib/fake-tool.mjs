// G3 实验层：假外部工具（C10）
//
// 这是本地假工具，不发任何真实网络请求、不触达真实外部服务。
// 它有自己独立的状态文件（不和账本共用）：
//   - calls：每次 invoke 都被记一次（含幂等命中与失败）；
//   - effects：真正产生副作用的次数（同一 idempotency key 只 +1）；
//   - byKey：幂等键 → 结果缓存。
// 「假工具测试通过」≠「真实外部服务接入已验证」，报告里会分开写。
import path from 'node:path';
import { ensureDir, writeJsonSnapshot, readJsonSnapshot } from './durable.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class FakeTool {
  constructor({ dir }) {
    ensureDir(dir);
    this.file = path.join(dir, 'tool-state.json');
    const loaded = readJsonSnapshot(this.file);
    this.state = loaded.ok ? loaded.value : { calls: [], effects: 0, byKey: {} };
    if (!this.state.failOnceDone) this.state.failOnceDone = {};
  }

  save() {
    writeJsonSnapshot(this.file, this.state);
  }

  async invoke({ key, delayMs = 0, fail = false, failOnce = false }) {
    this.state.calls.push({ key, at: Date.now() });
    const hit = this.state.byKey[key];
    if (hit && hit.status === 'ok') {
      this.save();
      return { ok: true, result: hit.result, idempotent_hit: true };
    }
    this.save();
    if (delayMs > 0) await sleep(delayMs);
    if (fail || (failOnce && !this.state.failOnceDone[key])) {
      if (failOnce) this.state.failOnceDone[key] = true;
      this.state.byKey[key] = { status: 'failed', at: Date.now() };
      this.save();
      return { ok: false, error: 'fake-tool-failed' };
    }
    this.state.byKey[key] = { status: 'ok', result: `fake:${key}`, at: Date.now() };
    this.state.effects += 1;
    this.save();
    return { ok: true, result: `fake:${key}`, idempotent_hit: false };
  }

  readState() {
    const loaded = readJsonSnapshot(this.file);
    return loaded.ok ? loaded.value : this.state;
  }
}

// G3 测试辅助：启动/控制/终止真实 Node 子进程，收集其实际输出作为执行记录。
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const workerPath = path.resolve(here, '../lib/worker.mjs');

const ownedLabs = new Set();
const disposableName = /^g3-r(?:8|9|10|11|12|13)-/;
export function makeTempDir(prefix = 'g3-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (disposableName.test(prefix)) ownedLabs.add(dir);
  return dir;
}

// 只允许清理本进程创建且仍在临时目录下的独立实验夹具。
export function disposeLab(dir) {
  if (!ownedLabs.has(dir) || fs.lstatSync(dir).isSymbolicLink()) throw new Error('not_lab_dir');
  const actual = fs.realpathSync(dir);
  if (path.dirname(actual) !== fs.realpathSync(os.tmpdir()) || !disposableName.test(path.basename(actual))) {
    throw new Error('not_lab_dir');
  }
  fs.rmSync(actual, { recursive: true, maxRetries: 3 });
  ownedLabs.delete(dir);
}

export class WorkerProc {
  constructor({ role, dir, instance, owner, peerPort, extra = [] }) {
    this.role = role;
    this.dir = dir;
    this.nextId = 1;
    this.pending = new Map();
    this.readyResolve = null;
    this.ready = new Promise((res) => { this.readyResolve = res; });
    this.exited = false;
    this.exitInfo = null;
    this.stderr = '';
    const args = [workerPath, '--role', role, '--dir', dir];
    if (instance) args.push('--instance', instance);
    if (owner) args.push('--owner', owner);
    if (peerPort !== undefined) args.push('--peer-port', String(peerPort));
    args.push(...extra);
    // 子进程只需本机临时目录和基础系统路径，不传模型凭据与用户配置。
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => /^(SystemRoot|WINDIR|PATH|TMP|TEMP|TMPDIR|LANG|TZ)$/i.test(name)));
    this.child = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.pid = this.child.pid;
    const rl = readline.createInterface({ input: this.child.stdout });
    rl.on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.event === 'ready') { this.readyResolve(msg); return; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id); this.pending.delete(msg.id); p.resolve(msg);
      }
    });
    this.child.stderr.on('data', (d) => { this.stderr += d.toString('utf8'); });
    this.child.on('exit', (code, signal) => {
      this.exited = true;
      this.exitInfo = { code, signal };
      // 已收到 ready 时重复 resolve 无效。只等退出码的负例也不会产生未处理的拒绝。
      this.readyResolve(null);
      for (const [, p] of this.pending) p.resolve({ ok: false, exited: true, code, signal });
      this.pending.clear();
    });
  }

  send(cmd, { timeoutMs = 8000 } = {}) {
    if (this.exited) return Promise.resolve({ ok: false, exited: true });
    const id = this.nextId++;
    const payload = { ...cmd, cid: id };
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); resolve({ ok: false, timeout: true, cmd }); }
      }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); } });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  kill() {
    if (!this.exited) this.child.kill('SIGKILL');
  }

  waitExit(timeoutMs = 5000) {
    if (this.exited) return Promise.resolve(this.exitInfo);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve({ timeout: true }), timeoutMs);
      this.child.once('exit', (code, signal) => { clearTimeout(t); resolve({ code, signal }); });
    });
  }

  async stop() {
    if (this.exited) return;
    try { await this.send({ cmd: 'shutdown' }, { timeoutMs: 1500 }); } catch { /* ignore */ }
    if (!this.exited) this.kill();
    await this.waitExit(3000);
  }
}

export const anchors = new Map(); // port -> A 的带外信任锚（测试里模拟“配对时拿到的那一份”）

export async function startAuthority(dir, opts = {}) {
  const a = new WorkerProc({ role: 'authority', dir, instance: 'ins_A', owner: 'idn_owner_A', ...opts });
  const ready = await a.ready;
  if (!ready) throw new Error('authority_exited_before_ready');
  a.port = ready.port;
  a.pid = ready.pid;
  const t = await a.send({ cmd: 'trust_anchor' });
  if (!t.ok) throw new Error(`trust_anchor failed: ${JSON.stringify(t)}`);
  a.anchor = t.anchor;
  anchors.set(a.port, a.anchor);
  return a;
}

export async function startReplica(dir, port, opts = {}) {
  const anchor = opts.anchor ?? anchors.get(port);
  let extra = [...(opts.extra ?? [])];
  if (anchor) {
    fs.mkdirSync(dir, { recursive: true });
    const trustInput = path.join(dir, 'trust-input.json');
    fs.writeFileSync(trustInput, JSON.stringify(anchor));
    extra.push('--trust-file', trustInput);
  }
  const b = new WorkerProc({ role: 'replica', dir, peerPort: port, instance: 'ins_B', ...opts, extra });
  if (!await b.ready) throw new Error('replica_exited_before_ready');
  // 等识别完成（连接后 B 发 hello，A 回签名 identified）
  await new Promise((r) => setTimeout(r, 80));
  return b;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startPair(prefix = 'g3-', { owner, disposable = false } = {}) {
  const base = makeTempDir(prefix);
  const aDir = path.join(base, 'a');
  const bDir = path.join(base, 'b');
  const opts = owner ? { owner } : {};
  const a = await startAuthority(aDir, opts);
  const b = await startReplica(bDir, a.port, opts);
  // 带外配对：owner 把 B 的公钥登记进 A（B 的 hello 在配对前已经拿到 A 的签名设备表，但 A 还不接受 B 的写操作）
  const bKeys = JSON.parse(fs.readFileSync(path.join(bDir, 'keys.json'), 'utf8'));
  const paired = await a.send({ cmd: 'pair_peer', key_id: bKeys.sig.key_id, public_key: bKeys.sig.public_key, instance: 'ins_B' });
  if (!paired.ok) throw new Error(`pair_peer failed: ${JSON.stringify(paired)}`);
  b.paired = paired.peer;
  const pair = {
    base, aDir, bDir, a, b, port: a.port, trustAnchor: a.anchor,
    async cleanup() {
      await pair.b?.stop();
      await pair.a?.stop();
      if (disposable) {
        anchors.delete(pair.port);
        disposeLab(base);
      }
    },
  };
  return pair;
}

export async function commitRaw(a, id, text = 'hello') {
  const r = await a.send({
    cmd: 'commit',
    op: {
      op_id: `op-${id}`, kind: 'raw_event', id, op: 'create',
      payload: { content: { text }, actor: { kind: 'user', id: 'p_owner' }, event_time: '2026-12-14T10:00:00+08:00' },
    },
  });
  if (!r.ok) throw new Error(`commit failed: ${JSON.stringify(r)}`);
  return r.result;
}

export async function restartAuthority(aDir, port, opts = {}) {
  return startAuthority(aDir, { ...opts, extra: ['--port', String(port)] });
}

export async function restartReplica(bDir, port, opts = {}) {
  return startReplica(bDir, port, opts);
}

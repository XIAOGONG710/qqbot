// G3 实验层：子进程入口（真正独立的 Node 进程）
//
// 用法：
//   node worker.mjs --role authority --dir <数据目录> [--owner idn_owner_A] [--instance ins_A]
//   node worker.mjs --role replica   --dir <数据目录> --peer-port <A 端口> [--instance ins_B]
//
// 进程间通道：真实 TCP（127.0.0.1，换行分隔 JSON，每条消息 ed25519 签名）。
// 测试进程通过 stdin/stdout 的 NDJSON 指令控制子进程（不属于协议通道）。
// 故障注入：子进程在指定点用 process.kill(pid, 'SIGKILL') 真实终止自己，由测试进程重启它。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { Authority } from './authority.mjs';
import { Replica } from './replica.mjs';
import { FakeTool } from './fake-tool.mjs';
import { sealMessage } from './keys.mjs';
import { ensureDir } from './durable.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? (i += 1, argv[i]) : true;
  }
  return out;
}

const args = parseArgs(process.argv);
const role = args.role;
const dir = path.resolve(args.dir ?? '.');
const instance = args.instance ?? (role === 'authority' ? 'ins_A' : 'ins_B');
ensureDir(dir);

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const rl = readline.createInterface({ input: process.stdin });
const pending = new Map();

function reply(id, obj) {
  // 关联 id 放最后：结果对象里可能有业务上的 id 字段（如 external_action 的 id），不得覆盖 cid
  out({ ...obj, id });
}

if (role === 'authority') {
  const auth = new Authority({ dir, owner: args.owner ?? 'idn_owner_A', instance });
  const tool = new FakeTool({ dir: path.join(dir, '..', 'tool') });
  if (!auth.get('identity', auth.owner)) {
    auth.commit({
      op_id: 'init-identity', kind: 'identity', id: auth.owner, op: 'create',
      payload: { devices: auth.devices, auth_epoch: 0, display_name: 'owner (synthetic)' },
    });
  }
  const sockets = new Set();
  let peerSocket = null;
  let waitAck = null;

  const server = net.createServer((socket) => {
    sockets.add(socket);
    peerSocket = socket;
    auth.socket = socket;
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const resp = auth.handleInbound(msg);
        if (resp) socket.write(`${JSON.stringify(resp)}\n`);
        if (msg.type === 'ack' && waitAck && (msg.ack?.seq === waitAck.seq || auth.lastAck?.seq === waitAck.seq)) {
          const w = waitAck; waitAck = null; w.resolve({ ok: true, acked: true, ack: auth.lastAck });
        }
      }
    });
    socket.on('close', () => { sockets.delete(socket); if (peerSocket === socket) { peerSocket = null; auth.socket = null; } });
    socket.on('error', () => {});
    // 不再连接即发明文 identified：收到对端自签 hello 后，才回签名 identified（见 Authority.#onHello）
  });

  server.listen(Number(args.port ?? 0), '127.0.0.1', () => {
    out({ event: 'ready', role, instance, port: server.address().port, pid: process.pid });
  });

  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let cmd;
    try { cmd = JSON.parse(line); } catch { return; }
    const id = cmd.cid ?? cmd.id;
    try {
      if (cmd.cmd === 'commit') reply(id, { ok: true, result: auth.commit(cmd.op) });
      else if (cmd.cmd === 'sync') {
        const cp = auth.armedCrash; auth.armedCrash = null;
        const before = auth.lastAck;
        const r = auth.sendNext({ crashPoint: cp });
        if (!r.sent) { reply(id, { ok: false, ...r }); return; }
        const seq = r.seq;
        // 等 ack（或超时）
        const acked = await new Promise((resolve) => {
          const t = setTimeout(() => { if (waitAck) waitAck = null; resolve({ ok: false, timeout: true, seq }); }, Number(cmd.timeoutMs ?? 4000));
          waitAck = { seq, resolve: (v) => { clearTimeout(t); resolve(v); } };
          // 可能 ack 已经先到（极快），轮询一次当前状态
          if (auth.lastAck && auth.lastAck !== before) { clearTimeout(t); waitAck = null; resolve({ ok: true, acked: true, ack: auth.lastAck }); }
        });
        reply(id, { ok: true, sent: true, seq, resend: r.resend, ...acked });
      } else if (cmd.cmd === 'resend') {
        const before = auth.lastAck;
        const r = auth.resendSeq(cmd.seq);
        const acked = await new Promise((resolve) => {
          const t = setTimeout(() => { if (waitAck) waitAck = null; resolve({ ok: false, timeout: true, seq: cmd.seq }); }, Number(cmd.timeoutMs ?? 4000));
          waitAck = { seq: cmd.seq, resolve: (v) => { clearTimeout(t); resolve(v); } };
          if (auth.lastAck && auth.lastAck !== before) { clearTimeout(t); waitAck = null; resolve({ ok: true, acked: true, ack: auth.lastAck }); }
        });
        reply(id, { ok: true, sent: true, seq: cmd.seq, ...acked });
      } else if (cmd.cmd === 'build_next') {
        const b = auth.buildNextBatch({ ignorePending: true, perRecord: cmd.perRecord === true });
        reply(id, { ok: true, batch: b?.batch ?? null, seq: b?.seq ?? null });
      } else if (cmd.cmd === 'send_batch') {
        reply(id, { ok: true, ...auth.sendPreparedBatch(cmd.batch) });
      } else if (cmd.cmd === 'arm_crash') {
        auth.armedCrash = cmd.point;
        reply(id, { ok: true });
      } else if (cmd.cmd === 'status') {
        reply(id, { ok: true, status: auth.status() });
      } else if (cmd.cmd === 'get') {
        const rec = auth.get(cmd.kind, cmd.id);
        reply(id, { ok: true, record: rec ? structuredClone(rec) : null, readable: auth.readable(cmd.kind, cmd.id) });
      } else if (cmd.cmd === 'seal_record') {
        reply(id, { ok: true, ...auth.sealRecord(cmd.kind, cmd.id, cmd.text, { opId: cmd.opId }) });
      } else if (cmd.cmd === 'open_record') {
        reply(id, { ok: true, ...auth.openRecord(cmd.kind, cmd.id) });
      } else if (cmd.cmd === 'rotate_signing') {
        reply(id, { ok: true, ...auth.rotateSigningKey({ windowMs: cmd.windowMs }) });
      } else if (cmd.cmd === 'rotate_data') {
        reply(id, { ok: true, ...auth.rotateDataKey() });
      } else if (cmd.cmd === 'destroy_key') {
        reply(id, { ok: true, destroyed: auth.destroyDataKey(cmd.key_id) });
      } else if (cmd.cmd === 'sign_grant') {
        reply(id, { ok: true, result: auth.signGrant(cmd.grant_id, { opId: cmd.op_id }) });
      } else if (cmd.cmd === 'send_raw') {
        const sent = auth.socket ? (auth.socket.write(`${JSON.stringify(cmd.msg)}\n`), true) : false;
        reply(id, { ok: true, sent });
      } else if (cmd.cmd === 'send_with_key') {
        const sk = auth.signing.get(cmd.key_id);
        if (!sk) { reply(id, { ok: false, code: 'no-such-key' }); return; }
        const msg = sealMessage(cmd.obj, sk);
        const sent = auth.socket ? (auth.socket.write(`${JSON.stringify(msg)}\n`), true) : false;
        reply(id, { ok: true, sent, sig: msg.sig, key_id: msg.key_id });
      } else if (cmd.cmd === 'last_ack') {
        reply(id, { ok: true, lastAck: auth.lastAck ?? null, errors: auth.received.slice(-5) });
      } else if (cmd.cmd === 'verify_grant') {
        const g = auth.get('authorization', cmd.grant_id);
        reply(id, { ok: true, ...(g ? auth.verifyGrantSignature(g.payload) : { ok: false, code: 'no_grant' }) });
      } else if (cmd.cmd === 'commit_external') {
        const op = {
          op_id: cmd.op_id ?? `xa-create-${cmd.id}`, kind: 'external_action', id: cmd.id, op: 'create',
          payload: {
            action: cmd.action ?? 'send_message', args_hash: cmd.args_hash ?? `sha256:${'0'.repeat(64)}`,
            idempotency_key: cmd.idempotency_key ?? `key-${cmd.id}`, state: 'proposed',
            sent_at: null, completed_at: null, irreversible_reason: null,
          },
        };
        reply(id, { ok: true, result: auth.commit(op) });
      } else if (cmd.cmd === 'execute_external') {
        const r = await auth.executeExternal(cmd.id, {
          auth: cmd.auth ?? null, tool, timeoutMs: cmd.timeoutMs ?? 2000, delayMs: cmd.delayMs ?? 0, fail: cmd.fail ?? false, failOnce: cmd.failOnce ?? false,
        });
        reply(id, r);
      } else if (cmd.cmd === 'tool_state') {
        reply(id, { ok: true, tool: tool.readState() });
      } else if (cmd.cmd === 'trust_anchor') {
        reply(id, { ok: true, anchor: auth.trustAnchor() });
      } else if (cmd.cmd === 'pair_peer') {
        reply(id, { ok: true, peer: auth.approvePeer({ key_id: cmd.key_id, public_key: cmd.public_key, instance: cmd.instance ?? null }) });
      } else if (cmd.cmd === 'revoke_peer') {
        reply(id, { ok: true, peer: auth.revokePeer(cmd.key_id) });
      } else if (cmd.cmd === 'shutdown') {
        reply(id, { ok: true });
        server.close(); process.exit(0);
      } else {
        reply(id, { ok: false, code: 'unknown-command' });
      }
    } catch (e) {
      reply(id, { ok: false, code: e.code ?? 'error', error: String(e.message), detail: e.detail ?? null });
    }
  });
} else if (role === 'replica') {
  let trustAnchor = null;
  if (typeof args['trust-file'] === 'string') {
    try {
      trustAnchor = JSON.parse(fs.readFileSync(path.resolve(args['trust-file']), 'utf8'));
    } catch (e) {
      process.stderr.write(`trust_file_unreadable:${String(e.message)}\n`);
      process.exit(2);
    }
  }
  const rep = new Replica({ dir, instance, peerInstance: args['peer-instance'] ?? 'ins_A', trustAnchor });
  const host = args['peer-host'] ?? '127.0.0.1';
  const port = Number(args['peer-port']);
  let socket = null;
  let connectWaiter = null;
  let pullWaiter = null;
  let proposeWaiter = null;
  let recvBuffer = '';

  function handlePeerMessage(msg) {
    if (msg.type === 'identified') {
      const r = rep.handleMessage(msg);
      if (connectWaiter) {
        const w = connectWaiter; connectWaiter = null;
        if (r?.type === 'error') w.resolve({ ok: false, code: r.code ?? 'identified_rejected' });
        else w.resolve({ ok: true, devices: rep.peerDevices.length });
      }
      return r;
    }
    if (msg.type === 'key_update') {
      const r = rep.handleMessage(msg);
      if (r.type === 'key_update_ack') {
        // 拿到新公钥后，重新 pull，让 A 重发未确认的批
        setTimeout(() => sendPull(), 10);
      }
      return r;
    }
    if (msg.type === 'batch') {
      const r = rep.receiveBatchMessage(msg);
      if (r.type === 'error' && r.need_keys) {
        sendSigned({ type: 'fetch_keys' });
        return null;
      }
      if (r.type === 'ack') {
        if (socket && !socket.destroyed) {
          for (const m of (r.msgs ?? [r.msg])) if (m) socket.write(`${JSON.stringify(m)}\n`);
        }
        if (pullWaiter) { const w = pullWaiter; pullWaiter = null; w.resolve({ ok: true, seq: r.ack.seq, status: r.ack.status, applied: rep.receiver.lastAppliedSeq }); }
        return null;
      }
      if (pullWaiter) { const w = pullWaiter; pullWaiter = null; w.resolve({ ok: false, error: r }); }
      return r;
    }
    if (msg.type === 'propose_result') {
      const r = rep.handleMessage(msg);
      if (proposeWaiter) { const w = proposeWaiter; proposeWaiter = null; w.resolve(r?.notice ?? { ok: false }); }
      return null;
    }
    if (msg.type === 'noop') {
      if (pullWaiter) { const w = pullWaiter; pullWaiter = null; w.resolve({ ok: true, noop: true }); }
      return null;
    }
    if (msg.type === 'error') {
      if (connectWaiter) { const w = connectWaiter; connectWaiter = null; w.resolve({ ok: false, code: msg.code ?? 'peer_rejected' }); }
      if (pullWaiter) { const w = pullWaiter; pullWaiter = null; w.resolve({ ok: false, error: msg.code }); }
      if (proposeWaiter) { const w = proposeWaiter; proposeWaiter = null; w.resolve({ ok: false, code: msg.code }); }
      return null;
    }
    return null;
  }

  function sendSigned(obj) {
    if (!socket || socket.destroyed) return false;
    socket.write(`${JSON.stringify(sealMessage(obj, rep.sig))}\n`);
    return true;
  }

  function sendPull() {
    if (!sendSigned({ type: 'pull', after_seq: rep.receiver.lastAppliedSeq, auth_epoch: rep.receiver.authEpoch, sender: instance })) {
      return Promise.resolve({ ok: false, error: 'not-connected' });
    }
    return new Promise((resolve) => {
      const t = setTimeout(() => { if (pullWaiter) pullWaiter = null; resolve({ ok: false, timeout: true }); }, 5000);
      pullWaiter = { resolve: (v) => { clearTimeout(t); resolve(v); } };
    });
  }

  function connect() {
    return new Promise((resolve) => {
      socket = net.connect(port, host);
      socket.on('connect', () => {
        recvBuffer = '';
        // hello：首次把 B 的公钥交给 A（带签名）
        sendSigned({ type: 'hello', instance, key_id: rep.sig.key_id, public_key: rep.sig.public_key });
        connectWaiter = { resolve };
      });
      socket.on('data', (chunk) => {
        recvBuffer += chunk.toString('utf8');
        let idx;
        while ((idx = recvBuffer.indexOf('\n')) >= 0) {
          const line = recvBuffer.slice(0, idx);
          recvBuffer = recvBuffer.slice(idx + 1);
          if (!line.trim()) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          handlePeerMessage(msg);
        }
      });
      socket.on('close', () => { if (connectWaiter) { const w = connectWaiter; connectWaiter = null; w.resolve({ ok: false, closed: true }); } });
      socket.on('error', () => {});
    });
  }

  connect().then((r) => {
    out({ event: 'ready', role, instance, pid: process.pid, connected: !!r.ok });
  });

  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let cmd;
    try { cmd = JSON.parse(line); } catch { return; }
    const id = cmd.cid ?? cmd.id;
    try {
      if (cmd.cmd === 'status') reply(id, { ok: true, status: rep.status() });
      else if (cmd.cmd === 'read') reply(id, { ok: true, ...rep.read(cmd.kind, cmd.id) });
      else if (cmd.cmd === 'arm_fault') { rep.faultPoint = cmd.point; reply(id, { ok: true }); }
      else if (cmd.cmd === 'pull') { reply(id, await sendPull()); }
      else if (cmd.cmd === 'disconnect') { if (socket) socket.destroy(); reply(id, { ok: true }); }
      else if (cmd.cmd === 'reconnect') { const r = await connect(); reply(id, { ok: true, ...r }); }
      else if (cmd.cmd === 'propose') {
        const p = new Promise((resolve) => {
          const t = setTimeout(() => { if (proposeWaiter) proposeWaiter = null; resolve({ ok: false, timeout: true }); }, 5000);
          proposeWaiter = { resolve: (v) => { clearTimeout(t); resolve(v); } };
        });
        const sent = sendSigned({
          type: 'propose', sender: instance, op: cmd.op,
          grant_id: cmd.grant_id, grant_epoch: cmd.grant_epoch, auth_epoch: cmd.auth_epoch,
        });
        reply(id, sent ? await p : { ok: false, error: 'not-connected' });
      } else if (cmd.cmd === 'shutdown') { reply(id, { ok: true }); if (socket) socket.destroy(); process.exit(0); }
      else reply(id, { ok: false, code: 'unknown-command' });
    } catch (e) {
      reply(id, { ok: false, code: e.code ?? 'error', error: String(e.message) });
    }
  });
} else {
  out({ event: 'error', error: 'role required: authority|replica' });
  process.exit(2);
}

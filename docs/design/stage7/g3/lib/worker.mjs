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
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { Authority } from './authority.mjs';
import { Replica } from './replica.mjs';
import { FakeTool } from './fake-tool.mjs';
import { sealMessage } from './keys.mjs';
import { ensureDir } from './durable.mjs';
import { memoryView } from './memory.mjs';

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

  // 只认本批实际结果：lastAckResult 必须是这次等待开始之后、针对同一 seq 的
  // applied/duplicate；超时、held、旧 ack、gap/conflict 一律不算 acked。
  function waitAckResult(seq, timeoutMs) {
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = () => {
        const res = auth.lastAckResult;
        if (res && res.at >= started && res.seq === seq && (res.ok || (res.code && res.code !== 'held'))) {
          if (res.ok) resolve({ ok: true, acked: true, ack: { seq: res.seq, status: res.status } });
          else resolve({ ok: false, acked: false, code: res.code, seq });
          return;
        }
        if (Date.now() - started >= timeoutMs) { resolve({ ok: false, timeout: true, seq }); return; }
        setTimeout(tick, 10);
      };
      tick();
    });
  }

  const server = net.createServer((socket) => {
    sockets.add(socket);
    peerSocket = socket;
    auth.socket = socket;
    let buf = '';
    // TCP 分段可能落在一个 UTF-8 字符中间。两端都使用流式解码，避免改变已签正文。
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        const resp = auth.handleInbound(msg);
        if (resp) socket.write(`${JSON.stringify(resp)}\n`);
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
        const r = auth.sendNext({ crashPoint: cp });
        if (!r.sent) { reply(id, { ok: false, ...r }); return; }
        const seq = r.seq;
        const acked = await waitAckResult(seq, Number(cmd.timeoutMs ?? 4000));
        reply(id, { ok: true, sent: true, seq, resend: r.resend, ...acked });
      } else if (cmd.cmd === 'resend') {
        const r = auth.resendSeq(cmd.seq);
        if (!r.sent) { reply(id, { ok: false, ...r }); return; }
        const acked = await waitAckResult(cmd.seq, Number(cmd.timeoutMs ?? 4000));
        reply(id, { ok: true, sent: true, seq: cmd.seq, ...acked });
      } else if (cmd.cmd === 'trim_archive') {
        reply(id, { ok: true, archive: auth.trimArchive(cmd.keep ?? 0) });
      } else if (cmd.cmd === 'build_next') {
        const b = auth.buildNextBatch({ ignorePending: true, perRecord: cmd.perRecord === true });
        reply(id, { ok: true, batch: b?.batch ?? null, seq: b?.seq ?? null });
      } else if (cmd.cmd === 'send_batch') {
        reply(id, { ok: true, ...auth.sendPreparedBatch(cmd.batch) });
      } else if (cmd.cmd === 'arm_crash') {
        auth.armedCrash = cmd.point;
        reply(id, { ok: true });
      } else if (cmd.cmd === 'hold_ack') {
        auth.holdAck = !!cmd.value;
        reply(id, { ok: true, holdAck: auth.holdAck });
      } else if (cmd.cmd === 'status') {
        reply(id, { ok: true, status: auth.status() });
      } else if (cmd.cmd === 'memory') {
        reply(id, memoryView({
          records: auth.objects.values(), readable: (kind, id) => auth.readable(kind, id), localOwner: auth.owner,
        }, cmd));
      } else if (cmd.cmd === 'get') {
        const rec = auth.get(cmd.kind, cmd.id);
        reply(id, { ok: true, record: rec ? structuredClone(rec) : null, readable: auth.readable(cmd.kind, cmd.id) });
      } else if (cmd.cmd === 'list') {
        // 演示/上下文组装用只读枚举：返回全部对象及其可读判定（不暴露密钥）
        const records = [];
        for (const rec of auth.objects.values()) {
          if (cmd.kind && rec.kind !== cmd.kind) continue;
          records.push({ ...structuredClone(rec), readable: auth.readable(rec.kind, rec.id) });
        }
        reply(id, { ok: true, records });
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
        reply(id, { ok: true, ...(g ? auth.verifyGrantSignature(g.payload, { grantId: g.id }) : { ok: false, code: 'no_grant' }) });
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
  // 不带 --owner 的旧 G3 进程只用于本地诊断，不能向模型提供上下文。
  const owner = args.owner ?? null;
  const rep = new Replica({ dir, instance, peerInstance: args['peer-instance'] ?? 'ins_A', trustAnchor, owner });
  const host = args['peer-host'] ?? '127.0.0.1';
  const port = Number(args['peer-port']);
  let socket = null;
  let connectWaiter = null;
  let pullWaiter = null;
  const proposals = new Map();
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
        setTimeout(() => { if (!pullWaiter) pullLoop().catch(() => {}); }, 10);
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
      const notice = r?.notice;
      if (notice) proposals.get(notice.request_id)?.(notice);
      return null;
    }
    if (msg.type === 'noop') {
      if (pullWaiter) {
        const w = pullWaiter; pullWaiter = null;
        const checked = rep.handleMessage(msg);
        if (checked?.type !== 'peer_notice') w.resolve({ ok: false, error: checked?.code ?? 'bad_notice' });
        else if (checked.notice.reason === 'caught-up' && checked.notice.request_id !== w.requestId) {
          w.resolve({ ok: false, error: 'pull_mismatch' });
        } else {
          const { reason, after_seq, built_seq } = checked.notice;
          w.resolve({ ok: true, noop: true, reason, after_seq, built_seq });
        }
      }
      return null;
    }
    if (msg.type === 'error') {
      if (connectWaiter) { const w = connectWaiter; connectWaiter = null; w.resolve({ ok: false, code: msg.code ?? 'peer_rejected' }); }
      if (pullWaiter) { const w = pullWaiter; pullWaiter = null; w.resolve({ ok: false, error: msg.code }); }
      return null;
    }
    return null;
  }

  function sendSigned(obj) {
    if (!socket || socket.destroyed) return false;
    socket.write(`${JSON.stringify(sealMessage(obj, rep.sig))}\n`);
    return true;
  }

  function sendPull(overrides = null) {
    const info = rep.lastBatchInfo();
    const stream = info.stream ?? `${rep.peerInstance}->${instance}`;
    const body = {
      type: 'pull', request_id: randomUUID(),
      after_seq: rep.receiver.lastAppliedSeq,
      auth_epoch: rep.receiver.authEpoch,
      sender: instance,
      stream,
      incarnation: info.incarnation ?? null,
      last_batch_hash: info.last_batch_hash ?? null,
      ...(overrides && typeof overrides === 'object' ? overrides : {}),
    };
    if (!sendSigned(body)) {
      return Promise.resolve({ ok: false, error: 'not-connected' });
    }
    return new Promise((resolve) => {
      const t = setTimeout(() => { if (pullWaiter) pullWaiter = null; resolve({ ok: false, timeout: true }); }, 5000);
      pullWaiter = { requestId: body.request_id, resolve: (v) => { clearTimeout(t); resolve(v); } };
    });
  }

  // 连续拉取到对方明确回 caught-up 为止；任何报错/不一致立即停下并阻塞读取与新动作，
  // 只有重新追平才解除。不看「对方发了个 noop」就当成追平。
  // 套接字只有一个 pullWaiter。每次检索排队后发起自己的追平，避免复用上次确认。
  let pullQueue = Promise.resolve();
  function enqueuePull(run) {
    const result = pullQueue.then(run);
    pullQueue = result.catch(() => {});
    return result;
  }

  function pullLoop(timeoutMs) {
    return enqueuePull(() => pullUntilCurrent(timeoutMs));
  }

  async function pullUntilCurrent(timeoutMs = 15000) {
    const started = Date.now();
    let last = null;
    for (let round = 0; round < 500; round++) {
      if (Date.now() - started > timeoutMs) {
        rep.markSyncBlocked('sync_timeout', String(round));
        return { ok: false, error: 'sync_timeout', rounds: round };
      }
      const r = await sendPull();
      last = r;
      if (!r.ok) {
        const err = r.error ?? 'peer_rejected';
        rep.markSyncBlocked(err, r);
        return r;
      }
      if (r.noop) {
        if (r.reason === 'caught-up') { rep.clearSyncBlocked({ after_seq: r.after_seq }); return { ok: true, caughtUp: true, after_seq: r.after_seq, built_seq: r.built_seq }; }
        const err = `sync_${r.reason ?? 'not_caught_up'}`;
        rep.markSyncBlocked(err, r);
        return { ok: false, error: err, reason: r.reason ?? null };
      }
      if (r.status === 'gap' || r.status === 'conflict') {
        const err = `sync_${r.status}`;
        rep.markSyncBlocked(err, r);
        return { ok: false, error: err, status: r.status, seq: r.seq };
      }
      // applied/duplicate：继续拉下一轮
    }
    rep.markSyncBlocked('sync_rounds_exceeded', String(last?.seq ?? ''));
    return { ok: false, error: 'sync_rounds_exceeded' };
  }

  function connect() {
    return new Promise((resolve) => {
      if (owner) rep.markSyncBlocked('needs_pull');
      socket = net.connect(port, host);
      socket.on('connect', () => {
        recvBuffer = '';
        // hello：首次把 B 的公钥交给 A（带签名）
        sendSigned({ type: 'hello', instance, key_id: rep.sig.key_id, public_key: rep.sig.public_key });
        connectWaiter = { resolve };
      });
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        recvBuffer += chunk;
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
      else if (cmd.cmd === 'memory') {
        if (!owner) { reply(id, { ok: false, code: 'memory_owner_required' }); return; }
        if (cmd.owner !== owner) { reply(id, { ok: false, code: 'invalid_memory_scope' }); return; }
        const sync = await pullLoop();
        if (!sync.caughtUp || rep.syncBlocked || !socket || socket.destroyed) {
          reply(id, { ok: false, code: 'sync_blocked' });
          return;
        }
        reply(id, {
          caughtUp: true, after_seq: sync.after_seq,
          ...memoryView({
            records: rep.receiver.records.values(), readable: (kind, id) => rep.receiver.readable(kind, id),
            devices: rep.peerDevices,
          }, cmd),
        });
      }
      else if (cmd.cmd === 'list') {
        if (rep.syncBlocked) { reply(id, { ok: false, code: 'sync_blocked', detail: rep.syncBlocked }); }
        else {
          const records = [];
          for (const w of rep.receiver.records.values()) {
            if (cmd.kind && w.kind !== cmd.kind) continue;
            records.push({ ...structuredClone(w), readable: rep.receiver.readable(w.kind, w.id) });
          }
          reply(id, { ok: true, records });
        }
      }
      else if (cmd.cmd === 'arm_fault') { rep.faultPoint = cmd.point; reply(id, { ok: true }); }
      else if (cmd.cmd === 'pull') { reply(id, await pullLoop(Number(cmd.timeoutMs ?? 15000))); }
      else if (cmd.cmd === 'pull_custom') {
        // 测试钩子：带覆盖字段发一次 pull（验证 A 侧校验与 B 侧追不平暂停），不循环
        const r = await enqueuePull(() => sendPull(cmd.overrides ?? {}));
        if (!r.ok) { rep.markSyncBlocked(r.error ?? 'peer_rejected', r); reply(id, r); }
        else if (r.noop && r.reason === 'caught-up') { rep.clearSyncBlocked({ after_seq: r.after_seq }); reply(id, r); }
        else if (r.noop) { rep.markSyncBlocked(`sync_${r.reason ?? 'not_caught_up'}`, r); reply(id, { ok: false, error: `sync_${r.reason ?? 'not_caught_up'}` }); }
        else reply(id, r);
      }
      else if (cmd.cmd === 'disconnect') { if (socket) socket.destroy(); reply(id, { ok: true }); }
      else if (cmd.cmd === 'reconnect') { const r = await connect(); reply(id, { ok: true, ...r }); }
      else if (cmd.cmd === 'propose') {
        // 第七轮 P0-2：同步历史对不上/未追平时暂停新动作，直到重新追平；
        // 未配对（unknown_key）等身份类拒绝不算「未追平」，仍交给 A 回 propose_result。
        const syncHistoryCodes = new Set(['history_mismatch', 'progress_ahead', 'progress_not_acked', 'incarnation_mismatch',
          'needs_pull', 'governance_mismatch', 'pull_mismatch',
          'stream_mismatch', 'gap', 'conflict', 'batch_hash_mismatch', 'record_hashes_mismatch', 'sync_timeout', 'sync_rounds_exceeded']);
        // 旧测试可显式提交历史版本。工作窗口从刚追平的 B 取实际版本，不补默认值。
        let grantEpoch = cmd.grant_epoch, authEpoch = cmd.auth_epoch;
        if (cmd.current_task === true) {
          if (!owner || cmd.op?.kind !== 'task' || !['create', 'update', 'state'].includes(cmd.op.op)) {
            reply(id, { ok: false, code: 'invalid_task' }); return;
          }
          const sync = await pullLoop();
          if (!sync.caughtUp || rep.syncBlocked) { reply(id, { ok: false, code: 'sync_blocked' }); return; }
          const g = rep.read('authorization', cmd.grant_id).record;
          if (g?.payload.purpose !== 'task:write') { reply(id, { ok: false, code: 'task_grant_required' }); return; }
          grantEpoch = g.payload.grant_epoch;
          authEpoch = rep.receiver.authEpoch;
        }
        if (rep.syncBlocked && (owner || syncHistoryCodes.has(rep.syncBlocked))) {
          reply(id, { ok: false, error: 'sync_blocked', detail: rep.syncBlocked }); return;
        }
        const requestId = randomUUID();
        const sent = sendSigned({
          type: 'propose', request_id: requestId, sender: instance, op: cmd.op,
          grant_id: cmd.grant_id, grant_epoch: grantEpoch, auth_epoch: authEpoch,
        });
        if (!sent) { reply(id, { ok: false, error: 'not-connected' }); return; }
        const result = await new Promise(resolve => {
          const finish = value => { clearTimeout(timer); proposals.delete(requestId); resolve(value); };
          const timer = setTimeout(() => finish({ ok: false, timeout: true }), 5000);
          proposals.set(requestId, finish);
        });
        reply(id, result);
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

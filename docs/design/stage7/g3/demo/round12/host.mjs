// 离线钩子宿主：本机回环 + 随机 token + 按报告 hash 信任账 + fail-closed + 脱敏审计。
// 绑定只由获准宿主调用，不自动扫会话、不装钩子、不发外部消息。
import net from 'node:net';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createTrustStore, validHash, validKey, atomicWriteJSON } from './trust.mjs';
import { pickInput } from './bridge.mjs';

const LINE_LIMIT = 16 * 1024;
const TIMEOUT_MS = 1500;

export async function createHookHost({
  lab, endpointFile, trustFile, hookKey, now = () => new Date().toISOString(),
}) {
  if (!lab || typeof lab.bindSubmit !== 'function') throw new Error('invalid_lab');
  if (typeof endpointFile !== 'string' || !endpointFile || endpointFile.length > 4096) throw new Error('invalid_endpoint');
  if (!validKey(hookKey)) throw new Error('invalid_hook_key');
  if (typeof now !== 'function') throw new Error('invalid_now');

  const trustStore = await createTrustStore(trustFile);
  const bindings = new Map();
  const sockets = new Set();
  const audit = [];
  let reported = null;
  let closed = false;
  function decision() {
    if (!reported) return { status: 'untrusted' };
    if (!reported.enabled) return { status: 'disabled' };
    return trustStore.decision(hookKey, reported.currentHash);
  }

  // 不放进返回对象，也不进审计。
  const token = crypto.randomBytes(24).toString('hex');
  const tokenBuf = Buffer.from(token, 'utf8');

  const hash8 = id => typeof id === 'string' && id.length <= 512
    ? crypto.createHash('sha256').update(id).digest('hex').slice(0, 8) : null;

  function record(reason, sessionId, nonEmpty) {
    audit.push(Object.freeze({
      at: now(),
      reason,
      session: hash8(sessionId),
      output: !!nonEmpty,
    }));
  }

  function respond(socket, output, reason, sessionId) {
    const served = !!(output && typeof output === 'object' && output.hookSpecificOutput);
    record(reason, sessionId, served);
    try { socket.end(JSON.stringify({ output }) + '\n'); } catch { /* ignore */ }
  }

  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.setTimeout(TIMEOUT_MS);
    let buf = Buffer.alloc(0);
    let handled = false;

    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => { sockets.delete(socket); });
    socket.on('timeout', () => {
      if (!handled) { handled = true; respond(socket, {}, 'bad_request', null); }
      try { socket.destroy(); } catch { /* ignore */ }
    });
    socket.on('data', async chunk => {
      if (handled) return;
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf(0x0a);
      if (nl === -1) {
        if (buf.length > LINE_LIMIT) { handled = true; respond(socket, {}, 'bad_request', null); }
        return;
      }
      if (nl > LINE_LIMIT) { handled = true; respond(socket, {}, 'bad_request', null); return; }
      handled = true; // 已取到一行；后面的字节不再处理。
      let msg;
      try { msg = JSON.parse(buf.subarray(0, nl).toString('utf8')); } catch {
        return respond(socket, {}, 'bad_request', null);
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        return respond(socket, {}, 'bad_request', null);
      }
      const got = typeof msg.token === 'string' ? Buffer.from(msg.token, 'utf8') : Buffer.alloc(0);
      if (got.length !== tokenBuf.length || !crypto.timingSafeEqual(got, tokenBuf)) {
        return respond(socket, {}, 'bad_token', null);
      }
      const input = pickInput(msg.input);
      if (!input) return respond(socket, {}, 'bad_request', null);

      const sessionId = input.session_id;
      const binding = bindings.get(sessionId);
      if (!binding || binding.cwd !== input.cwd) return respond(socket, {}, 'unbound', sessionId);

      const report = reported;
      const before = decision();
      if (before.status !== 'trusted') return respond(socket, {}, before.status, sessionId);

      let output;
      try { output = await binding.handler(input); }
      catch { return respond(socket, {}, 'error', sessionId); }
      if (closed || socket.destroyed) return;
      // 等待检索期间可能换过定义或经历过撤销再批准。旧轮不能借新授权返回数据。
      const after = decision();
      if (after.status !== 'trusted') return respond(socket, {}, after.status, sessionId);
      if (report !== reported || before.revision !== after.revision) {
        return respond(socket, {}, 'trust_changed', sessionId);
      }
      const hook = output?.hookSpecificOutput;
      if (hook?.hookEventName === 'UserPromptSubmit' && typeof hook.additionalContext === 'string'
          && hook.additionalContext.trim() && Buffer.byteLength(hook.additionalContext) <= 8192) {
        return respond(socket, { hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit', additionalContext: hook.additionalContext,
        } }, 'served', sessionId);
      }
      return respond(socket, {}, 'empty', sessionId);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await atomicWriteJSON(endpointFile, { port, token });

  return {
    bind({ session, cwd }) {
      if (bindings.has(session)) throw new Error('already_bound');
      const handler = lab.bindSubmit({ session, cwd }); // lab 的 invalid_window 原样抛。
      bindings.set(session, { cwd, handler });
    },
    reportHook(report) {
      reported = null;
      const { currentHash, enabled = true } = report ?? {};
      if (!validHash(currentHash)) throw new Error('invalid_hash');
      if (typeof enabled !== 'boolean') throw new Error('invalid_enabled');
      reported = { currentHash, enabled };
    },
    approve() {
      if (!reported || reported.enabled !== true) throw new Error('no_report');
      trustStore.approve(hookKey, reported.currentHash);
    },
    revoke() { trustStore.revoke(hookKey); },
    inspectAudit() { return Object.freeze(audit.map(e => Object.freeze({ ...e }))); },
    async close() {
      if (closed) return;
      closed = true;
      for (const s of sockets) { try { s.destroy(); } catch { /* ignore */ } }
      sockets.clear();
      if (server.listening) await new Promise(resolve => server.close(() => resolve()));
      try { fs.rmSync(endpointFile, { force: true }); } catch { /* ignore */ }
    },
  };
}

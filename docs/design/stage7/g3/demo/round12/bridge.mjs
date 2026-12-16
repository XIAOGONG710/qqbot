// 真实 Node 子进程当桥接：只读 stdin 的一行、只读 endpoint 文件、只连 127.0.0.1。
// 不执行 prompt，不读聊天/transcript_path，不打印任何错误或调试文本，永远退出 0。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const nonEmpty = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

// 逐字段显式取值，绝不展开/序列化 raw。transcript_path 即使带抛错的 getter 也不会被触碰。
export function pickInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { hook_event_name, session_id, turn_id, prompt, cwd, agent_id } = raw;
  if (hook_event_name !== 'UserPromptSubmit') return null;
  if (!nonEmpty(session_id, 512) || !nonEmpty(turn_id, 256) || !nonEmpty(cwd, 1024)) return null;
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4096) return null;
  if (agent_id != null) return null; // 子代理一律不接。
  return Object.freeze({ hook_event_name, session_id, turn_id, prompt, cwd, agent_id: null });
}

function out(value) {
  process.stdout.write(JSON.stringify(value) + '\n');
}

function readStdin(limitBytes) {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0;
    let over = false;
    process.stdin.on('data', c => {
      if (over) return;
      size += c.length;
      chunks.push(c);
      if (size > limitBytes) {
        over = true;
        try { process.stdin.destroy(); } catch { /* ignore */ }
        resolve(null);
      }
    });
    process.stdin.on('end', () => { if (!over) resolve(Buffer.concat(chunks).toString('utf8')); });
    process.stdin.on('error', () => { if (!over) resolve(null); });
  });
}

function talk(endpoint, input) {
  return new Promise(resolve => {
    let settled = false;
    let socket;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket?.destroy(); } catch { /* ignore */ }
      resolve(value || null);
    };
    socket = net.connect({ host: '127.0.0.1', port: endpoint.port });
    const timer = setTimeout(() => finish(null), 1500);
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      try { socket.write(JSON.stringify({ token: endpoint.token, input }) + '\n'); }
      catch { finish(null); }
    });
    socket.on('data', chunk => {
      if (settled) return;
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) {
        if (buf.length > 64 * 1024) finish(null);
        return;
      }
      finish(accept(buf.slice(0, nl)));
    });
    socket.on('error', () => finish(null));
    socket.on('close', () => finish(null));
    socket.on('timeout', () => finish(null));
  });
}

function accept(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return null; }
  const output = msg && typeof msg === 'object' && !Array.isArray(msg) ? msg.output : null;
  const hook = output && typeof output === 'object' ? output.hookSpecificOutput : null;
  if (hook && hook.hookEventName === 'UserPromptSubmit'
      && typeof hook.additionalContext === 'string' && hook.additionalContext.trim()) return output;
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--endpoint' || !args[1]) {
    out({});
    return;
  }
  try {
    const text = await readStdin(64 * 1024);
    if (text === null) { out({}); return; }
    const input = pickInput(JSON.parse(text));
    if (!input) { out({}); return; }
    const raw = fs.readFileSync(args[1], 'utf8');
    if (raw.length > 4096) { out({}); return; }
    const endpoint = JSON.parse(raw);
    const fields = endpoint && typeof endpoint === 'object' && !Array.isArray(endpoint)
      ? Object.keys(endpoint).sort().join(',') : '';
    if (fields !== 'port,token' || !Number.isInteger(endpoint.port) || endpoint.port < 1
        || endpoint.port > 65535 || typeof endpoint.token !== 'string' || !endpoint.token) {
      out({});
      return;
    }
    out(await talk(endpoint, input) ?? {});
  } catch {
    out({});
  }
}

const invoked = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) await main();

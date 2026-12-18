// 真实 Node 子进程当桥接：只读 stdin 的一行、只读 endpoint 文件、只连 127.0.0.1。
// 不执行 prompt，不读聊天/transcript_path，不打印任何错误或调试文本，永远退出 0。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const nonEmpty = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

// 逐字段显式取值，绝不展开/序列化 raw。transcript_path 即使带抛错的 getter 也不会被触碰。
function inputIssue(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'input_shape';
  if (raw.hook_event_name !== 'UserPromptSubmit') return 'event';
  if (!nonEmpty(raw.session_id, 512)) return 'session';
  if (!nonEmpty(raw.turn_id, 256)) return 'turn';
  if (!nonEmpty(raw.cwd, 1024)) return 'cwd';
  if (!nonEmpty(raw.prompt, 4096)) return 'prompt';
  if (raw.agent_id != null) return 'agent';
  return null;
}

export function pickInput(raw) {
  if (inputIssue(raw)) return null;
  const { hook_event_name, session_id, turn_id, prompt, cwd } = raw;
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
  if (output && !Array.isArray(output) && typeof output === 'object' && !Object.keys(output).length) return {};
  const hook = output?.hookSpecificOutput;
  if (hook?.hookEventName === 'UserPromptSubmit' && nonEmpty(hook.additionalContext, 8192)) {
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: hook.additionalContext } };
  }
  return null;
}

async function main() {
  const args = process.argv.slice(2);
  const diagnose = args.length === 3 && args[2] === '--diagnose';
  // 可选模式只在本地事件流中给出枚举值。禁用时沿用原有空输出，不回显错误或输入。
  const reject = code => out(diagnose ? { systemMessage: 'bridge:' + code } : {});
  if ((!diagnose && args.length !== 2) || args[0] !== '--endpoint' || !args[1]) return out({});
  let stage = 'input_json';
  try {
    const text = await readStdin(64 * 1024);
    if (text === null) return reject('input_size');
    const request = JSON.parse(text.replace(/^\uFEFF/u, ''));
    const input = pickInput(request);
    if (!input) return reject(inputIssue(request));
    stage = 'endpoint';
    const raw = fs.readFileSync(args[1], 'utf8');
    if (raw.length > 4096) return reject(stage);
    const endpoint = JSON.parse(raw);
    const fields = endpoint && typeof endpoint === 'object' && !Array.isArray(endpoint)
      ? Object.keys(endpoint).sort().join(',') : '';
    if (fields !== 'port,token' || !Number.isInteger(endpoint.port) || endpoint.port < 1
        || endpoint.port > 65535 || typeof endpoint.token !== 'string' || !endpoint.token) return reject(stage);
    stage = 'transport';
    const result = await talk(endpoint, input);
    if (!result) return reject(stage);
    out(result);
  } catch {
    reject(stage);
  }
}

const invoked = import.meta.main ?? (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (invoked) await main();

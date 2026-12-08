#!/usr/bin/env node
// 探测阿里云百炼(DashScope) key 当前是否还能用、免费额度是否已耗尽。
// key 从环境变量读，不落盘、不进仓库：DASHSCOPE_KEY=sk-ws-...
// 用法: node scripts/check-dashscope-key.mjs
// 输出一行 JSON: {"status":"alive|exhausted|invalid|error", ...}

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const KEY_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'runtime', 'dashscope-key.txt');

let key = process.env.DASHSCOPE_KEY;
if (!key && existsSync(KEY_FILE)) key = readFileSync(KEY_FILE, 'utf8').trim();
if (!key) {
  console.log(JSON.stringify({ status: 'error', reason: 'DASHSCOPE_KEY 未设置，runtime/dashscope-key.txt 也不存在' }));
  process.exit(2);
}

const MODEL = process.env.DASHSCOPE_PROBE_MODEL || 'qwen-flash';
const URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';

const EXHAUSTED_PATTERNS = [
  /free quota/i,
  /quota.*exhaust/i,
  /exhaust.*quota/i,
  /arrearage/i,
  /insufficient[_ ]?quota/i,
  /余额不足/,
  /额度/,
  /欠费/,
];

const INVALID_PATTERNS = [/invalid.?api.?key/i, /api key.*invalid/i, /unauthorized/i, /InvalidApiKey/i];

function classify(status, bodyText) {
  if (status >= 200 && status < 300) return 'alive';
  for (const p of EXHAUSTED_PATTERNS) if (p.test(bodyText)) return 'exhausted';
  for (const p of INVALID_PATTERNS) if (p.test(bodyText)) return 'invalid';
  if (status === 401 || status === 403) return 'invalid';
  if (status === 429) return 'exhausted';
  return 'error';
}

const started = Date.now();
try {
  const res = await fetch(URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 1,
      messages: [{ role: 'user', content: '1' }],
    }),
  });
  const text = await res.text();
  const status = classify(res.status, text);
  let usage = null;
  try {
    const j = JSON.parse(text);
    usage = j.usage ?? null;
  } catch {}
  console.log(
    JSON.stringify({
      status,
      http: res.status,
      model: MODEL,
      ms: Date.now() - started,
      usage,
      snippet: status === 'alive' ? undefined : text.slice(0, 300),
    }),
  );
  process.exit(status === 'alive' ? 0 : status === 'exhausted' || status === 'invalid' ? 1 : 3);
} catch (e) {
  console.log(JSON.stringify({ status: 'error', reason: String(e && e.message ? e.message : e) }));
  process.exit(3);
}

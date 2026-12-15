// 只有 run.mjs --live 会用实际传输。每次尝试先落空白计数文件，失败不重试。
import fs from 'node:fs';
import path from 'node:path';

function reserve(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (let n = 1; n <= 12; n++) {
    try {
      fs.writeFileSync(path.join(dir, 'attempt-' + n), '', { flag: 'wx' });
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  throw new Error('model_budget_exhausted');
}

export function createClient({ key, dir, transport = fetch }) {
  if (!key?.trim()) throw new Error('model_key_missing');
  return async messages => {
    if (!Array.isArray(messages) || messages.length !== 2 || messages[0].role !== 'system'
        || messages[1].role !== 'user' || Buffer.byteLength(JSON.stringify(messages)) > 4096) {
      throw new Error('invalid_sample');
    }
    const body = JSON.stringify({
      model: 'deepseek-flash', messages, max_tokens: 200, temperature: 0,
      thinking: { type: 'disabled' }, response_format: { type: 'json_object' },
    });
    reserve(dir);
    const response = await transport('https://api.deepseek.com/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(45000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body,
    });
    if (!response.ok) throw new Error('model_http_' + response.status);
    const result = await response.json();
    return {
      content: result.choices?.[0]?.message?.content,
      model: result.model, tokens: result.usage?.total_tokens,
    };
  };
}

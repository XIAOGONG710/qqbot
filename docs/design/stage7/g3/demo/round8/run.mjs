// 无参数只验证合成数据流，绝不隐式发起付费请求。
import path from 'node:path';
import os from 'node:os';
import { runLab } from './lab.mjs';
import { createClient } from './client.mjs';

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length && args[0] !== '--live')) throw new Error('unknown_option');
  const complete = args[0] === '--live' ? createClient({
    key: process.env.DEEPSEEK_API_KEY, dir: path.join(os.tmpdir(), 'g3-round8-attempts'),
  }) : undefined;
  delete process.env.DEEPSEEK_API_KEY;
  const report = await runLab({ complete, onCase: row => {
    const result = complete ? (row.match ? 'match' : 'mismatch') : 'offline';
    process.stderr.write(row.name + ' ' + result + '\n');
  } });
  console.log(JSON.stringify(report, null, 2));
  if (report.cases.some(c => c.match === false)) process.exitCode = 1;
}

main().catch(error => {
  // 不输出模型错误正文、请求头或路径。
  const safe = /^(model_http_\d{3}|model_key_missing|model_budget_exhausted|invalid_sample|unknown_option)$/;
  console.error(safe.test(error.message) ? error.message : 'round8_run_failed');
  process.exitCode = 1;
});

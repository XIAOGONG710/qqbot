// 无参数只复算公开观察。显式给出本轮本机日志时，再与 Git HEAD 的记录比对。
// 不联网，不读页面，不更改文件，不输出私有定位或回执。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { summarize } from './progress.mjs';
import { audit } from './queue.mjs';
import { repository } from './source.mjs';

try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--journal' || !args[1])) throw new Error();
  const data = JSON.parse(readFileSync(new URL('checkpoint.json', import.meta.url), 'utf8'));
  const evidence = { observations: summarize(data), confirmedByLocalJournal: null };
  if (args.length) {
    const repo = repository();
    const id = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.cwd, encoding: 'utf8',
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (!isDeepStrictEqual(JSON.parse(repo.load(id)), data)) throw new Error();
    evidence.confirmedByLocalJournal = audit(args[1], id, data);
  }
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  console.error(error.message === 'pending' ? 'pending' : 'unverified');
  process.exitCode = 1;
}

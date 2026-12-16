// 受控离线实验。新窗口只能按册名查询本次导出的合成视图。没有账号、网络或原生发信路径。
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../../../../../../.tmp/', import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');
const pathFor = key => join(root, 's7-r10-' + key + '.json');

function select(records, question) {
  if (typeof question !== 'string' || question.length > 256) throw new Error('invalid_query');
  const q = question.normalize('NFKC').replace(/\s+/gu, '');
  const matches = records.filter(r => q.includes(r.name));
  const mentions = new Set(q.match(/[东西南北中]册/gu));
  if (matches.length !== 1 || mentions.size !== 1) throw new Error('need_topic');
  return matches[0];
}

export async function withReader(records, run, { question } = {}) {
  if (records.length !== 2 || !['栖光北册', '栖光南册'].every(name => records.some(r => r.name === name))) {
    throw new Error('ambiguous_index');
  }
  // 同一批内容再次演练也使用不同编号。摘要只校验选择了哪一份内容，不证明调用者身份。
  // 实测使用双册查询。离线改进由宿主先选唯一记录，原问和另一册不落入临时文件。
  const recordsForWindow = question === undefined ? records : [select(records, question)];
  const bytes = JSON.stringify({ nonce: randomBytes(16).toString('hex'), expires: Date.now() + 600000,
    records: recordsForWindow });
  const key = hash(bytes);
  mkdirSync(root, { recursive: true });
  const file = pathFor(key);
  writeFileSync(file, bytes, { flag: 'wx', mode: 0o600, flush: true });
  try { return await run(key); }
  finally { unlinkSync(file); }
}

export function lookup(key, question) {
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) throw new Error('invalid_query');
  const bytes = readFileSync(pathFor(key));
  if (hash(bytes) !== key) throw new Error('snapshot_changed');
  const { records, expires } = JSON.parse(bytes);
  if (!Number.isSafeInteger(expires) || Date.now() >= expires) throw new Error('snapshot_expired');
  if (records.length === 1) {
    if (question !== undefined) throw new Error('bound_topic');
    return records[0];
  }
  return select(records, question);
}

if (import.meta.main) {
  try {
    if (![3, 4].includes(process.argv.length)) throw new Error('invalid_arguments');
    console.log(JSON.stringify(lookup(process.argv[2], process.argv[3])));
  } catch {
    console.error('无法确定唯一且有效的测试记录。');
    process.exitCode = 1;
  }
}

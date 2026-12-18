// 仅离线实验层：按 Codex 报告的 hash 记一本信任账，坏账本一律 fail-closed。
// 不读任何角色/会话文件，不打印 key、路径或 hash 之外的信息。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const HASH_RE = /^sha256:[0-9a-f]{64}$/u;

export const validHash = h => typeof h === 'string' && HASH_RE.test(h);
export const validKey = k => typeof k === 'string' && k.length > 0 && k.length <= 512
  && !/[\r\n\u0000]/u.test(k);

// 同目录临时文件写完再 rename 覆盖，避免半截账本被读到。
export function atomicWriteJSON(file, value) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, '.' + path.basename(file) + '.' + process.pid
    + '.' + randomBytes(4).toString('hex') + '.tmp');
  try {
    fs.writeFileSync(tmp, JSON.stringify(value), { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

// 同步读取即可；createTrustStore 仍是 async，host 里统一 await。
export async function createTrustStore(file) {
  if (typeof file !== 'string' || !file || file.length > 4096) throw new Error('invalid_trust_file');
  // 每次决策在同一份磁盘快照上完成。单写者只在 rename 成功后发布新一代批准。
  // 损坏时本实例保持拒绝，恢复需要重新核查并显式重开，不能用撤销覆盖坏文件。
  let existed = false, corrupt = false;
  function read() {
    if (corrupt) return null;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      existed = true;
      if (!data || data.version !== 1 || !data.entries || typeof data.entries !== 'object'
          || Array.isArray(data.entries) || Object.keys(data).some(k => k !== 'version' && k !== 'entries')) {
        throw new Error('bad_format');
      }
      for (const [k, v] of Object.entries(data.entries)) {
        if (!validKey(k) || !v || typeof v !== 'object' || Array.isArray(v)
            || !['approved', 'revoked'].includes(v.status)
            || ((v.status === 'approved' || v.hash != null) && !validHash(v.hash))
            || (v.approvedAt != null && typeof v.approvedAt !== 'string')
            || (v.revision != null && !/^[0-9a-f]{32}$/u.test(v.revision))) throw new Error('bad_entry');
      }
      return data;
    } catch (error) {
      if (error.code === 'ENOENT' && !existed) return { version: 1, entries: {} };
      corrupt = true;
      return null;
    }
  }
  read();
  function decision(key, currentHash) {
    const data = read();
    if (!data) return { status: 'corrupt' };
    if (!validKey(key) || !validHash(currentHash) || !Object.hasOwn(data.entries, key)) return { status: 'untrusted' };
    const entry = data.entries[key];
    if (entry.status === 'revoked') return { status: 'revoked' };
    if (entry.hash !== currentHash) return { status: 'modified' };
    return { status: 'trusted', revision: entry.revision ?? entry.approvedAt ?? null };
  }
  function save(key, hash, status) {
    const data = read();
    if (!data) throw new Error('corrupt_store');
    const old = Object.hasOwn(data.entries, key) ? data.entries[key] : null;
    data.entries = { ...data.entries, [key]: {
      status, hash: hash ?? old?.hash ?? null, revision: randomBytes(16).toString('hex'),
      approvedAt: status === 'approved' ? new Date().toISOString() : old?.approvedAt ?? null,
    } };
    try {
      atomicWriteJSON(file, data);
      existed = true;
    } catch (error) {
      corrupt = true;
      throw error;
    }
  }
  return {
    isCorrupt: () => !read(),
    decision,
    status: (key, hash) => decision(key, hash).status,
    approve(key, hash) {
      if (!validKey(key) || !validHash(hash)) throw new Error('invalid_approval');
      save(key, hash, 'approved');
    },
    revoke(key) {
      if (!validKey(key)) throw new Error('invalid_key');
      save(key, null, 'revoked');
    },
    snapshot: () => read(),
  };
}

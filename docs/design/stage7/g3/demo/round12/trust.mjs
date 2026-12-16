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
  let ledger = { version: 1, entries: {} };
  let corrupt = false;

  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const keys = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.keys(parsed) : [];
      if (!parsed || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object'
          || Array.isArray(parsed.entries) || keys.some(k => k !== 'version' && k !== 'entries')) {
        corrupt = true;
      } else {
        for (const [k, v] of Object.entries(parsed.entries)) {
          if (!validKey(k) || !v || typeof v !== 'object' || Array.isArray(v)
              || !['approved', 'revoked'].includes(v.status)
              || (v.hash != null && !validHash(v.hash))
              || (v.approvedAt != null && typeof v.approvedAt !== 'string')) {
            corrupt = true;
            break;
          }
          ledger.entries[k] = { hash: v.hash ?? null, status: v.status, approvedAt: v.approvedAt ?? null };
        }
      }
    } catch {
      corrupt = true;
    }
  }

  const save = () => atomicWriteJSON(file, ledger);

  return {
    isCorrupt: () => corrupt,
    status(key, currentHash) {
      if (corrupt) return 'corrupt';
      // 非法入参直接拒绝，绝不默认信任。
      if (!validKey(key) || !validHash(currentHash)) return 'untrusted';
      const entry = ledger.entries[key];
      if (!entry) return 'untrusted';
      if (entry.status === 'revoked') return 'revoked';
      return entry.hash === currentHash ? 'trusted' : 'modified';
    },
    approve(key, hash) {
      if (corrupt) throw new Error('corrupt_store');
      if (!validKey(key) || !validHash(hash)) throw new Error('invalid_approval');
      ledger.entries[key] = { hash, status: 'approved', approvedAt: new Date().toISOString() };
      save();
    },
    revoke(key) {
      if (!validKey(key)) throw new Error('invalid_key');
      const entry = ledger.entries[key];
      if (entry) entry.status = 'revoked';
      else ledger.entries[key] = { hash: null, status: 'revoked', approvedAt: null };
      corrupt = false;
      save();
    },
    snapshot: () => structuredClone(ledger),
  };
}

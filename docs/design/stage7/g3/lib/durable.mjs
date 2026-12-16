// G3 实验层：本地持久化原语（日志 + 链式校验 + 快照 + 损坏隔离）
//
// 诚实边界：
//   - 进程崩溃时：已 append 的行用 fsync 落盘，重启可读。
//   - 掉电持久性：没有断电设备，不声称验证过；Windows 上 fsync 语义也未保证。
//   - 日志尾部不完整/被截断：截到最后一条有效记录，损坏副本另存 .corrupt-<ts>，不静默吞掉。
//   - 快照损坏：备份为 .corrupt-<ts> 后由调用方从日志重放重建；不得把损坏当空状态。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalValue } from '../../protocol-tests/v4/hash.mjs';

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function fsyncFd(fd) {
  try {
    fs.fsyncSync(fd);
  } catch {
    /* 某些文件系统不支持 fsync 目录项；进程级崩溃测试不依赖它 */
  }
}

// 原子写整个文件：tmp → rename。rename 在 Windows 上目标被占时会抛 EPERM，重试几次。
export function writeFileAtomic(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, text, 0, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  for (let i = 0; i < 20; i += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (e.code !== 'EPERM' && e.code !== 'EBUSY' && e.code !== 'EACCES') throw e;
      const until = Date.now() + 25;
      while (Date.now() < until) { /* 短暂退避，重试 rename */ }
    }
  }
  fs.renameSync(tmp, file);
}

export function writeJsonAtomic(file, obj) {
  writeFileAtomic(file, JSON.stringify(obj));
}

// 读取快照；解析失败或校验和不符返回 { ok:false, backup }，文件被改名为损坏副本，绝不返回半截对象。
export function readJsonSnapshot(file, { checksumField = '_checksum', arrayRoot = false } = {}) {
  if (!fs.existsSync(file)) return { ok: false, missing: true };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { ok: false, error: String(e.message) };
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: `json:${e.message}`, backup: quarantine(file) };
  }
  if (arrayRoot && (!checksumField || typeof obj?.[checksumField] !== 'string')) {
    return { ok: false, error: 'array_checksum_missing', backup: quarantine(file) };
  }
  if (checksumField && obj && typeof obj === 'object') {
    const stored = obj[checksumField];
    if (typeof stored === 'string') {
      const { [checksumField]: _s, ...rest } = obj;
      // 归档写入时在数组上计算校验值，附加校验字段的对象展开会留下连续数字键。
      // 只在调用方明确要求数组时还原原类型。普通数字键对象仍按对象校验。
      if (arrayRoot && !Object.keys(rest).every((k, i) => k === String(i))) {
        return { ok: false, error: 'invalid_array_keys', backup: quarantine(file) };
      }
      const value = arrayRoot ? Object.values(rest) : rest;
      if (sha256Hex(canonicalValue(value)) !== stored) {
        return { ok: false, error: 'checksum_mismatch', backup: quarantine(file) };
      }
      return { ok: true, value };
    }
  }
  return { ok: true, value: obj };
}

// 写带校验和的快照。
export function writeJsonSnapshot(file, obj, { checksumField = '_checksum' } = {}) {
  const body = { ...obj, [checksumField]: sha256Hex(canonicalValue(obj)) };
  writeFileAtomic(file, JSON.stringify(body));
}

function quarantine(file) {
  const backup = `${file}.corrupt-${Date.now()}-${process.pid}`;
  try {
    fs.copyFileSync(file, backup);
  } catch { /* 损坏副本尽力而为 */ }
  return backup;
}

// 追加一行 JSON 到日志并 fsync。行内自带 seq/prev/hash，便于检测截断与篡改。
export function appendLog(file, entry, hashFn) {
  ensureDir(path.dirname(file));
  const line = `${JSON.stringify(entry)}\n`;
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, line, 0, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return hashFn ? hashFn(entry) : null;
}

// 读取链式日志：每行 {seq, prev, data, hash}，hash = sha256(canonical({seq,prev,data}))。
// 遇到第一处不完整/校验失败的行就停，把它和之后的内容另存 .corrupt-<ts>，日志截到最后一条有效记录。
// 返回 { entries, recovered }，recovered 记录被丢弃字节数与副本路径。
export function readChainLog(file, { dataField = 'data' } = {}) {
  const empty = { entries: [], recovered: null };
  if (!fs.existsSync(file)) return empty;
  const raw = fs.readFileSync(file, 'utf8');
  const lines = raw.split('\n');
  const entries = [];
  let offset = 0;
  let badAt = -1;
  let reason = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineLen = line.length + (i < lines.length - 1 ? 1 : 0); // 与 raw.slice 的 UTF-16 单位一致，不能用字节数
    if (line === '' && i === lines.length - 1) break; // 正常结尾换行
    if (line === '') { badAt = offset; reason = 'empty_line'; break; }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      badAt = offset;
      reason = 'bad_json';
      break;
    }
    const expectSeq = entries.length + 1;
    const prevHash = entries.length ? entries[entries.length - 1].hash : 'genesis';
    if (obj.seq !== expectSeq) { badAt = offset; reason = `seq:${obj.seq}`; break; }
    if (obj.prev !== prevHash) { badAt = offset; reason = 'prev_mismatch'; break; }
    const expectHash = sha256Hex(canonicalValue({ seq: obj.seq, prev: obj.prev, data: obj[dataField] }));
    if (obj.hash !== expectHash) { badAt = offset; reason = 'hash_mismatch'; break; }
    entries.push(obj);
    offset += lineLen;
  }
  if (badAt < 0) return empty.entries.length || entries.length ? { entries, recovered: null } : empty;
  const corruptRaw = raw.slice(badAt);
  const backup = `${file}.corrupt-${Date.now()}-${process.pid}`;
  fs.writeFileSync(backup, corruptRaw, 'utf8');
  const goodRaw = raw.slice(0, badAt);
  fs.writeFileSync(file, goodRaw, 'utf8');
  return {
    entries,
    recovered: { reason, droppedBytes: Buffer.byteLength(corruptRaw, 'utf8'), backup, kept: entries.length },
  };
}

export function appendChainLog(file, data) {
  // 调用方负责把 seq/prev/hash 放进 entry；见 makeLogEntry。
  return appendLog(file);
}

export function makeLogEntry(seq, prev, data) {
  const base = { seq, prev, data };
  return { ...base, hash: sha256Hex(canonicalValue(base)) };
}

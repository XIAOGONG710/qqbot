/** 账本：只追加，不修改。世界的全部状态都能从这里重放出来。 */
import { appendFile, mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { JournalRecord, Ms } from '../domain/types.ts';
import { localDateKey, parseDateKey } from '../domain/time.ts';
import type { WriterGate } from './writer-gate.ts';

export interface Journal {
  append(record: JournalRecord): Promise<void>;
  readAll(): Promise<JournalRecord[]>;
  /**
   * 只读这段时间之后的记录。业务（投递、断面）只看最近几十小时，
   * 一年账本三万五千行全量 parse 是白烧的算力。
   * 单文件模式下仍是先读后筛；开了按日落盘（`shards`）才真能跳过旧日期的文件，
   * 性能账与口径见 ADR 0356。
   */
  readRange(from: Ms): Promise<JournalRecord[]>;
}

export interface FileJournalOptions {
  /**
   * 按日落盘到 `<dir>/<本地日期>.jsonl`。默认关——关着就是原来的单文件行为，
   * 一字不变。开的时候把 `zone` 一起给：日期切错不丢数据（老文件和分片都会合回来），
   * 只是文件归错、`readRange` 少剪一刀。
   */
  shards?: boolean;
  /** 切日期用的时区，只在 `shards` 为真时用。不给就按 UTC 并提示一次。 */
  zone?: string;
  /** 分片目录，默认 `<账本文件所在目录>/days`。 */
  dir?: string;
  /**
   * 调试用：每次 readAll/readRange 真去读盘还是命中缓存。给测试和探针用，生产可以不传。
   * `cached: true` 表示这次没读文件内容（stat 不算读内容），`bytes` 给 0；
   * `file` 固定是账本路径，当个标签用。
   */
  onRead?: (info: { file: string; bytes: number; cached: boolean }) => void;
}

/**
 * 租约内的读缓存。建缓存时必须手上有租约；缓存的是 `readAll()` 那份合并后的记录数组，
 * 不是原始行，所以命中时省掉的是整本 readFile + JSON.parse。
 * 记录对象本身与调用方共享（现有调用方只读），只有外层数组每次都新给一份。
 */
interface ReadCache {
  records: JournalRecord[];
  token: string;
  epoch: number;
  /** 每个参与合并的文件的期望字节数；文件本来不存在也记 0 */
  sizes: Map<string, number>;
  /**
   * 分片模式下建缓存时看到的分片文件名（升序拼一串）。只比对各文件大小不够：
   * 换了一天时会**多出一个新文件**，那些文件一个都没变、大小也没变，光看 sizes 会误判成有效。
   */
  shardNames: string | null;
}

interface Parsed {
  records: JournalRecord[];
  bytes: number;
}

/** 只认这个形状的文件名，别的一律不当天账本读 */
const SHARD_NAME = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

/**
 * 形状对还不够：`2026-13-99.jsonl` 合正则却不是日历上的一天（孪生实测，见 ADR 0356 第 4 节）。
 * 「是不是真实存在的一天」只在 `parseDateKey` 里判一次（`src/domain/time.ts`），这里不另写一套。
 */
function isRealDayKey(key: string): boolean {
  try {
    parseDateKey(key);
    return true;
  } catch {
    return false;
  }
}
const warnedDirs = new Set<string>();
const warnedZone = new Set<string>();

async function parseLines(file: string): Promise<Parsed> {
  let buf: Buffer;
  try {
    buf = await readFile(file);
  } catch {
    return { records: [], bytes: 0 };
  }
  const text = buf.toString('utf8');
  const out: JournalRecord[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as JournalRecord);
    } catch {
      // 坏了的一行跳过，不让它拖垮整本账
    }
  }
  return { records: out, bytes: buf.length };
}

export function fileJournal(path: string, gate?: WriterGate, opts: FileJournalOptions = {}): Journal {
  const shards = opts.shards ?? false;
  const zone = opts.zone ?? 'UTC';
  if (shards && !opts.zone && !warnedZone.has(path)) {
    warnedZone.add(path);
    console.warn(`[world] 开了分片却没给 zone，按 UTC 切日期：${path}`);
  }
  const dir = opts.dir ?? join(dirname(path), 'days');
  const dirs = new Map<string, Promise<unknown>>();
  const ensure = (target: string): Promise<unknown> => {
    let ready = dirs.get(target);
    ready ??= mkdir(target, { recursive: true });
    dirs.set(target, ready);
    return ready;
  };
  /** 日期升序的分片路径；`fromKey` 给了就只留那天及以后的 */
  const shardFiles = async (fromKey?: string): Promise<string[]> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return [];
    }
    const odd: string[] = [];
    const kept: string[] = [];
    for (const name of names.sort()) {
      if (!SHARD_NAME.test(name) || !isRealDayKey(name.slice(0, 10))) {
        odd.push(name);
        continue;
      }
      if (fromKey && name.slice(0, 10) < fromKey) continue;
      kept.push(join(dir, name));
    }
    if (odd.length && !warnedDirs.has(dir)) {
      warnedDirs.add(dir);
      console.warn(`[world] 账本分片目录里有不像日期的文件，不当天账本读：${dir} → ${odd.join('、')}`);
    }
    return kept;
  };
  const onRead = opts.onRead;
  /** 命中/未命中都喊一次，探针才数得清；命中时压根没读内容，bytes 给 0 */
  const emit = (bytes: number, cached: boolean): void => {
    onRead?.({ file: path, bytes, cached });
  };
  /** 一次 readAll 的全量口径：老账本在前、分片按日期接在后面，不排序 */
  const loadAll = async (): Promise<{ records: JournalRecord[]; sizes: Map<string, number>; bytes: number; shardNames: string | null }> => {
    const sizes = new Map<string, number>();
    let bytes = 0;
    const take = async (file: string): Promise<JournalRecord[]> => {
      const parsed = await parseLines(file);
      sizes.set(file, parsed.bytes);
      bytes += parsed.bytes;
      return parsed.records;
    };
    const merged: JournalRecord[] = await take(path);
    let names: string | null = null;
    if (shards) { const files = await shardFiles(); names = files.join('|'); for (const file of files) merged.push(...(await take(file))); }
    return { records: merged, sizes, bytes, shardNames: names };
  };
  /** 缓存能不能用：同一个租约 + 每个参与合并的文件大小都没变。三条缺一不可 */
  const cacheOk = async (c: ReadCache): Promise<boolean> => {
    // 没给闸门时压根不建缓存；这里再挡一道，防止谁误把缓存塞进来
    if (!gate) return false;
    const held = gate.held();
    if (!held || held.token !== c.token || held.epoch !== c.epoch) return false;
    // 换一天时会多出一个新分片：老文件大小都没变，光比大小看不出「多了个文件」，必须连目录名单一起比
    if (c.shardNames !== null && (await shardFiles()).join('|') !== c.shardNames) return false;
    for (const [file, expected] of c.sizes) {
      let size: number;
      try {
        size = (await stat(file)).size;
      } catch (e) {
        // 建缓存时文件就不存在，按 0 算；别的 stat 错误宁可判过期
        if ((e as NodeJS.ErrnoException | null)?.code === 'ENOENT') size = 0;
        else return false;
      }
      if (size !== expected) return false;
    }
    return true;
  };
  let cache: ReadCache | null = null;
  return {
    async append(record) {
      // 给了闸门就必须持着租约才能写。闸门罩的是「读全账判重 → 跨 await → 写」这一整段，
      // 只罩 appendFile 这一行挡不住重复落账（取证见 ADR 0355 第 2 节）。
      gate?.assertHeld();
      const line = `${JSON.stringify(record)}\n`;
      if (!shards) {
        // 写之前先验一次：绕过闸门的外部写入若改过文件，不能把它的大小「认领」进缓存，
        // 否则下次 stat 对得上、缓存里却缺了那几行。
        if (cache && !(await cacheOk(cache))) cache = null;
        await ensure(dirname(path));
        await appendFile(path, line, 'utf8');
        // 写盘成功后才 push；写失败不动缓存。记录对象直接共享（调用方只读）。
        if (cache) {
          cache.records.push(record);
          cache.sizes.set(path, (cache.sizes.get(path) ?? 0) + Buffer.byteLength(line, 'utf8'));
        }
        return;
      }
      // 分片落到哪天、会不会改变合并顺序都不好判，宁可作废下次重读
      cache = null;
      await ensure(dir);
      await appendFile(join(dir, `${localDateKey(record.at, zone)}.jsonl`), line, 'utf8');
    },
    async readAll() {
      if (cache && await cacheOk(cache)) {
        emit(0, true);
        return [...cache.records];
      }
      const loaded = await loadAll();
      if (gate) {
        const held = gate.held();
        if (held) cache = { records: loaded.records, token: held.token, epoch: held.epoch, sizes: loaded.sizes, shardNames: loaded.shardNames };
      }
      // 老账本在前、分片按日期接在后面，不排序：单文件时代读出来的就是写入顺序，
      // 这里悄悄改成别的顺序等于动语义。loadAll 守的就是这个口径。
      emit(loaded.bytes, false);
      return [...loaded.records];
    },
    async readRange(from) {
      if (cache && await cacheOk(cache)) {
        emit(0, true);
        // 缓存是整本合并数组，按同一个 at 口径筛；filter 本身就给新数组
        return cache.records.filter((r) => r.at >= from);
      }
      let bytes = 0;
      const take = async (file: string): Promise<JournalRecord[]> => {
        const parsed = await parseLines(file);
        bytes += parsed.bytes;
        return parsed.records;
      };
      let merged: JournalRecord[] = await take(path);
      if (shards) {
        for (const file of await shardFiles(localDateKey(from, zone))) merged.push(...(await take(file)));
      }
      // 命中不了就照老路读，不拿 readRange 的部分结果建缓存——分片模式它只覆盖了 from 那天起的文件，
      // 拿它当整本会让后面的 readAll 漏掉老记录。
      emit(bytes, false);
      return merged.filter((r) => r.at >= from);
    },
  };
}

export function memoryJournal(initial: JournalRecord[] = []): Journal {
  const records = [...initial];
  return {
    async append(record) {
      records.push(record);
    },
    async readAll() {
      return [...records];
    },
    async readRange(from) {
      return records.filter((r) => r.at >= from);
    },
  };
}

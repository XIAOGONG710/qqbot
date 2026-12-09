/** 账本：只追加，不修改。世界的全部状态都能从这里重放出来。 */
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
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

async function parseLines(file: string): Promise<JournalRecord[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return [];
  }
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
  return out;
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
  return {
    async append(record) {
      // 给了闸门就必须持着租约才能写。闸门罩的是「读全账判重 → 跨 await → 写」这一整段，
      // 只罩 appendFile 这一行挡不住重复落账（取证见 ADR 0355 第 2 节）。
      gate?.assertHeld();
      const line = `${JSON.stringify(record)}\n`;
      if (!shards) {
        await ensure(dirname(path));
        await appendFile(path, line, 'utf8');
        return;
      }
      await ensure(dir);
      await appendFile(join(dir, `${localDateKey(record.at, zone)}.jsonl`), line, 'utf8');
    },
    async readAll() {
      if (!shards) return parseLines(path);
      const merged: JournalRecord[] = await parseLines(path);
      for (const file of await shardFiles()) merged.push(...(await parseLines(file)));
      // 老账本在前、分片按日期接在后面，不排序：
      // 单文件时代读出来的就是写入顺序，这里悄悄改成别的顺序等于动语义。
      return merged;
    },
    async readRange(from) {
      if (!shards) return (await parseLines(path)).filter((r) => r.at >= from);
      const merged: JournalRecord[] = await parseLines(path);
      for (const file of await shardFiles(localDateKey(from, zone))) {
        merged.push(...(await parseLines(file)));
      }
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

/** 账本：只追加，不修改。世界的全部状态都能从这里重放出来。 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { JournalRecord, Ms } from '../domain/types.ts';
import type { WriterGate } from './writer-gate.ts';

export interface Journal {
  append(record: JournalRecord): Promise<void>;
  readAll(): Promise<JournalRecord[]>;
  /**
   * 只读这段时间之后的记录。业务（投递、断面）只看最近几十小时，
   * 一年账本三万五千行全量 parse 是白烧的算力。
   * 现在的实现是先读后筛——语义对、省的是调用方的过滤；
   * 真正的字节偏移下推还没做，性能账记在 ADR 0355 里。
   */
  readRange(from: Ms): Promise<JournalRecord[]>;
}

export function fileJournal(path: string, gate?: WriterGate): Journal {
  let ready: Promise<unknown> | null = null;
  const ensure = (): Promise<unknown> => {
    ready ??= mkdir(dirname(path), { recursive: true });
    return ready;
  };
  return {
    async append(record) {
      // 给了闸门就必须持着租约才能写。闸门罩的是「读全账判重 → 跨 await → 写」这一整段，
      // 只罩 appendFile 这一行挡不住重复落账（取证见 ADR 0355 第 2 节）。
      // 写完不再复查：接管之后那一行的窗口封不死，实话写在 ADR 第 5 节，不冒称 fencing 完整。
      gate?.assertHeld();
      await ensure();
      await appendFile(path, `${JSON.stringify(record)}\n`, 'utf8');
    },
    async readAll() {
      let text: string;
      try {
        text = await readFile(path, 'utf8');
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
    },
    async readRange(from) {
      return (await this.readAll()).filter((r) => r.at >= from);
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

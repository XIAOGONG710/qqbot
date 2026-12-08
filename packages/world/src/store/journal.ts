/** 账本：只追加，不修改。世界的全部状态都能从这里重放出来。 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { JournalRecord, Ms } from '../domain/types.ts';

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

export function fileJournal(path: string): Journal {
  let ready: Promise<unknown> | null = null;
  const ensure = (): Promise<unknown> => {
    ready ??= mkdir(dirname(path), { recursive: true });
    return ready;
  };
  return {
    async append(record) {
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

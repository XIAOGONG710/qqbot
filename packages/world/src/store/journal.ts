/** 账本：只追加，不修改。世界的全部状态都能从这里重放出来。 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { JournalRecord } from '../domain/types.ts';

export interface Journal {
  append(record: JournalRecord): Promise<void>;
  readAll(): Promise<JournalRecord[]>;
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
  };
}

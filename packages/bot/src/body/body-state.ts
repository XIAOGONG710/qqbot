// 离线身体读数的只读入口。这一层只负责「把文件读成对象」，怎么用（是否进提示词、
// 话术、行为判断）是上层的事，这里不做任何接入，也不写死路径、不读环境变量。
import { readFileSync } from 'node:fs';

export interface BodyState {
    at: Date;
    minute: number;
    readouts: {
        coreTemp?: number;
        skinTemp?: number;
        hr?: number;
        map?: number;
        spo2?: number;
        glucose?: number;
        // 化验子系统（2026-12-07）：数值是真算出来的库存读数，缺项就不出现这个键。
        creatinineUmolPerL?: number;
        bunMmolPerL?: number;
        tgMmolPerL?: number;
        tcMmolPerL?: number;
        ldlMmolPerL?: number;
        hdlMmolPerL?: number;
        altUL?: number;
        astUL?: number;
    };
}

const READOUT_KEYS = [
    'coreTemp', 'skinTemp', 'hr', 'map', 'spo2', 'glucose',
    'creatinineUmolPerL', 'bunMmolPerL', 'tgMmolPerL', 'tcMmolPerL',
    'ldlMmolPerL', 'hdlMmolPerL', 'altUL', 'astUL',
] as const;

/** 读一次身体快照；文件不存在、读不懂、或超过 maxAgeMinutes 分钟前就返回 null。 */
export function readBodyState(path: string, now: Date, maxAgeMinutes: number): BodyState | null {
    try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
        const at = new Date(raw?.at as string);
        if (Number.isNaN(at.getTime())) return null;
        if (now.getTime() - at.getTime() > maxAgeMinutes * 60000) return null;
        const source = raw?.readouts;
        const readouts: BodyState['readouts'] = {};
        if (source && typeof source === 'object') {
            const values = source as Record<string, unknown>;
            for (const key of READOUT_KEYS) {
                const value = values[key];
                if (typeof value === 'number' && Number.isFinite(value)) readouts[key] = value;
            }
        }
        return { at, minute: raw?.minute as number, readouts };
    } catch {
        return null;
    }
}

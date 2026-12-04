// 常驻的她的资源预算（硬编码改造第九批「Koishi、设备与常驻」：可调资源预算归配置）。
// 原来写死在 scripts/her-resident.mjs（一个任务最多跑 180 秒、自己醒来做事最多 5 分钟、睡前整理最多 10 分钟、
// 每 5 分钟写一行心跳、每 30 分钟看一次该不该睡前整理、起来 1 分钟后先看一次）和 platform/work-bridge.ts
// （QQ 派活等常驻回执的超时、常驻没起来时自己起 headless 的超时，又各写了一遍 180 秒）。
// 默认值就是原来写死的数（一个都没改）。常驻进程和 QQ（Koishi 进程）各自启动时从同一个环境变量读同一张表，
// 所以「常驻掐掉任务的时限」和「QQ 等回执的时限」不会一边改了一边没改。
//
// 要调：环境变量 QQBOT_RESIDENT_PARAMS 指向一个 JSON 文件，只写要改的键，例如 {"taskTimeoutMs": 300000}。
// 严格：文件读不了、不是一个 JSON 对象、有不认识的键、值不是整数或超出范围，有一样不对就**整个文件不用**，全部退回默认值，
// issue 里写原因（只写键名和原因，不写文件内容）。
//
// 部署项（常驻端口 HER_PORT、dsh 的 profile HER_PROFILE、dsh 入口 DSH_BIN、干活目录 HER_CWD、常驻地址 HER_RESIDENT_URL、
// 常驻目录 HER_DIR、权限档 HER_PERMISSION_MODE）本来就走环境变量，默认值收在 resident-guard.ts，不在这里。
// 不在这里的（是保护，不是调参）：请求体 64 KB、任务和背景各 4000 字、回复截断、令牌和来源校验、设备动作每条最多两个、
// 时钟回拨容忍、批准 / 拒绝的写法、任务 ID 和回执核对。
// 也不在这里：她多久自己醒来一次（每 90 分钟看一次、四分之一的概率），那是她怎么过日子，归拟人化重做，不当资源预算调。

import { readFileSync } from 'node:fs';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

export type ResidentReader = 'resident' | 'qq';
export interface ResidentParamSpec { value: number; min: number; max: number; readers: readonly ResidentReader[]; where: string; note: string }

export const RESIDENT_PARAM_SPECS = {
    taskTimeoutMs: { value: 180 * SECOND, min: 5 * SECOND, max: 30 * MINUTE, readers: ['resident', 'qq'], where: 'her-resident.mjs TIMEOUT_MS；work-bridge.ts 的两处 180_000', note: '派给她的一个活最多跑多久（常驻到点掐掉；QQ 等回执多等 10 秒；常驻没起来时临时起的 headless 也按它掐）' },
    wakeTimeoutMs: { value: 5 * MINUTE, min: 5 * SECOND, max: HOUR, readers: ['resident'], where: 'her-resident.mjs idleRun(…, \'wake\', 300_000)', note: '自己醒来做事那一趟最多跑多久' },
    sleepTimeoutMs: { value: 10 * MINUTE, min: 5 * SECOND, max: 2 * HOUR, readers: ['resident'], where: 'her-resident.mjs idleRun(…, \'sleep\', 600_000)', note: '睡前整理今天的事那一趟最多跑多久' },
    heartbeatEveryMs: { value: 5 * MINUTE, min: MINUTE, max: HOUR, readers: ['resident'], where: 'her-resident.mjs setInterval(… heartbeat, 5 * 60_000)', note: '常驻日志多久写一行心跳' },
    sleepCheckEveryMs: { value: 30 * MINUTE, min: MINUTE, max: 6 * HOUR, readers: ['resident'], where: 'her-resident.mjs setInterval(sleepCheck, 30 * 60_000)', note: '多久看一次今天的睡前整理该不该做、做没做' },
    firstSleepCheckMs: { value: MINUTE, min: SECOND, max: HOUR, readers: ['resident'], where: 'her-resident.mjs setTimeout(sleepCheck, 60_000)', note: '常驻起来以后多久先看一次睡前整理' },
} as const satisfies Record<string, ResidentParamSpec>;

export type ResidentParamKey = keyof typeof RESIDENT_PARAM_SPECS;
export type ResidentParams = Readonly<Record<ResidentParamKey, number>>;
export interface ResidentParamsResult { values: ResidentParams; issue?: string }

export const RESIDENT_PARAM_KEYS = Object.freeze(Object.keys(RESIDENT_PARAM_SPECS) as ResidentParamKey[]);
/** 默认值（就是原来写死的数） */
export const RESIDENT_PARAM_DEFAULTS: ResidentParams = Object.freeze(Object.fromEntries(RESIDENT_PARAM_KEYS.map(key => [key, RESIDENT_PARAM_SPECS[key].value])) as Record<ResidentParamKey, number>);

/** 用一份覆盖值（JSON 解析出来的对象）算出整张表：有一样不对就整个不用，返回默认值和原因 */
export function resolveResidentParams(overrides: unknown): ResidentParamsResult {
    const fallback = (issue: string): ResidentParamsResult => ({ values: RESIDENT_PARAM_DEFAULTS, issue });
    if (overrides === undefined) return { values: RESIDENT_PARAM_DEFAULTS };
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return fallback('不是一个 JSON 对象');
    const values: Record<string, number> = { ...RESIDENT_PARAM_DEFAULTS };
    for (const [key, value] of Object.entries(overrides)) {
        const spec: ResidentParamSpec | undefined = Object.hasOwn(RESIDENT_PARAM_SPECS, key) ? RESIDENT_PARAM_SPECS[key as ResidentParamKey] : undefined;
        if (!spec) return fallback(`不认识的键 ${JSON.stringify(key).slice(0, 60)}`);
        if (typeof value !== 'number' || !Number.isSafeInteger(value)) return fallback(`${key} 不是整数`);
        if (value < spec.min || value > spec.max) return fallback(`${key} 超出范围 ${spec.min}–${spec.max}`);
        values[key] = value;
    }
    return { values: Object.freeze(values) as ResidentParams };
}

/** 从 QQBOT_RESIDENT_PARAMS 指的文件读。没给文件就是默认值；读不了 / 读不懂就默认值加原因。不抛错。read 只给测试换。 */
export function loadResidentParams(file: string | undefined, read: (file: string, encoding: 'utf8') => string = readFileSync): ResidentParamsResult {
    if (file === undefined || file === '') return resolveResidentParams(undefined);
    let text: string;
    try { text = String(read(file, 'utf8')); } catch { return { values: RESIDENT_PARAM_DEFAULTS, issue: '文件读不了' }; }
    let value: unknown;
    try { value = JSON.parse(text); } catch { return { values: RESIDENT_PARAM_DEFAULTS, issue: '不是合法的 JSON' }; }
    return resolveResidentParams(value);
}

/** 日志那一行：调过哪几个键、改成多少，文件不对时写原因；不写路径。全部默认时 undefined（不记，日志和原来一样） */
export function residentParamsLogLine(result: ResidentParamsResult): string | undefined {
    if (result.issue) return `常驻预算：QQBOT_RESIDENT_PARAMS 的文件没用上（${result.issue}），全部用默认值`;
    const changed = RESIDENT_PARAM_KEYS.filter(key => result.values[key] !== RESIDENT_PARAM_DEFAULTS[key]);
    return changed.length ? `常驻预算：调过 ${changed.map(key => `${key}=${result.values[key]}`).join('，')}，其余默认` : undefined;
}

/** 这个进程启动时读一次的结果 */
export const RESIDENT_PARAMS_RESULT: ResidentParamsResult = loadResidentParams(process.env.QQBOT_RESIDENT_PARAMS);
export const RESIDENT_PARAMS: ResidentParams = RESIDENT_PARAMS_RESULT.values;

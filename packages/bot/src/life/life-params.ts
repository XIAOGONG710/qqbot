// 生活参数（硬编码改造第六批「生活、兴趣、注意力（F、B）」，exchange/handoff/2026-11-28-hardcoded-policy-audit.md）：没人聊天时她一件件过日子，
// 那些「排多久、多短不排、什么时候先缓一缓」的数，原来散写在 life/actions.ts（裁判的 FLEXIBLE、早睡 EARLY_BED_MINUTES）和
// world/life-selector.ts（LIMITS——和 FLEXIBLE 的上下限是同一组数各抄一份、MIN_FREE_MINUTES、MIN_MEAL_MINUTES、MEAL_OVERLAP_MINUTES、
// 微信聊一会儿的 15 分钟、motivate 里的几个门槛）里。现在都在这张表：默认值就是原来写死的数（一个都没改），裁判和选择器读同一个数。
//
// 不在这里的（有意的）：
// - 需要值的速率（needs.ts 的 AWAKE / RATES / MEAL_HUNGER_RELIEF）：精力、饥饿、压力是从锚点按速率推出来的，改速率等于拿新规则重算旧历史；
//   那里写明了要换 NEEDS_RULES_VERSION 并迁移锚点，不能做成随手调的数。
// - 世界里有时长的事（world.ts 的 OCCUPATION_MINUTES：喂猫、取快递、和家里视频、赶作业、买相机）：世界模拟按它推取快递的时刻等，
//   改了会把已经过去的世界也改掉，归「世界与事实」那一批。
// - 约好见面提前多久出门（promises.ts MEET_LEAD_MINUTES）：归「主动、留话、承诺」那一批。
// - 作息、课表、一天的打算、在读的书：本来就在角色卡 / 世界资料里，不是代码里的数。
// - 什么时候算睡觉 / 上课 / 饭点、哪几类能被赶作业抢走：那是规则，不是调参。
//
// 要调：环境变量 QQBOT_LIFE_PARAMS 指向一个 JSON 文件，只写要改的键，例如 {"leisureMaxMinutes": 180}。只有 QQ 读（DSH 没有生活选择器）。
// 严格：文件读不了、不是一个 JSON 对象、有不认识的键、值不是整数、超出范围、某一类的 最短 ≤ 默认 ≤ 最长 不成立，
// 有一样不对就**整个文件不用**、全部默认（LIFE_PARAMS_RESULT.issue 写原因，只写键名不写内容）。
// 进程启动时读一次；改了要重启 Koishi。改了只影响往后怎么排：已经落进事件账的不动（ADR 0040）。

import { readFileSync } from 'node:fs';

interface Spec { value: number; min: number; max: number; where: string; note: string }

const minutes = (value: number, where: string, note: string, min = 1, max = 720): Spec => ({ value, min, max, where, note });
const level = (value: number, where: string, note: string): Spec => ({ value, min: 0, max: 100, where, note });

/** 每一项：value 默认值（原来写死的数）；min / max 允许的范围（都要整数）；where 原来写在哪；note 是什么 */
export const LIFE_PARAM_SPECS = Object.freeze({
    // ── 空闲时做的事：一次排多久（裁判按 默认 / 最短 / 最长 收；选择器按 最短 / 最长 卡请求的时长）──
    studyMinutes: minutes(60, 'actions.ts FLEXIBLE.study.defaultMinutes', '学习没说多久时排多久'),
    studyMinMinutes: minutes(25, 'actions.ts FLEXIBLE.study.minMinutes；life-selector.ts LIMITS.study[0]', '学习最短多久（到下一件硬事之前不够这么久就不学，算在路上、发呆）'),
    studyMaxMinutes: minutes(120, 'actions.ts FLEXIBLE.study.maxMinutes；life-selector.ts LIMITS.study[1]', '学习一次最长多久'),
    restMinutes: minutes(30, 'actions.ts FLEXIBLE.rest.defaultMinutes', '休息没说多久时排多久'),
    restMinMinutes: minutes(15, 'actions.ts FLEXIBLE.rest.minMinutes；life-selector.ts LIMITS.rest[0]', '休息最短多久'),
    restMaxMinutes: minutes(120, 'actions.ts FLEXIBLE.rest.maxMinutes；life-selector.ts LIMITS.rest[1]', '休息一次最长多久'),
    readBookMinutes: minutes(30, 'actions.ts FLEXIBLE.read_book.defaultMinutes', '看闲书没说多久时排多久'),
    readBookMinMinutes: minutes(15, 'actions.ts FLEXIBLE.read_book.minMinutes；life-selector.ts LIMITS.read_book[0]', '看闲书最短多久'),
    readBookMaxMinutes: minutes(90, 'actions.ts FLEXIBLE.read_book.maxMinutes；life-selector.ts LIMITS.read_book[1]', '看闲书一次最长多久'),
    leisureMinutes: minutes(60, 'actions.ts FLEXIBLE.leisure.defaultMinutes', '休闲（追剧、打游戏、刷手机、修片子）没说多久时排多久'),
    leisureMinMinutes: minutes(10, 'actions.ts FLEXIBLE.leisure.minMinutes；life-selector.ts LIMITS.leisure[0]', '休闲最短多久'),
    leisureMaxMinutes: minutes(240, 'actions.ts FLEXIBLE.leisure.maxMinutes；life-selector.ts LIMITS.leisure[1]', '休闲一次最长多久'),
    projectMinutes: minutes(60, 'actions.ts FLEXIBLE.work_on_project.defaultMinutes', '做自己的项目没说多久时排多久'),
    projectMinMinutes: minutes(15, 'actions.ts FLEXIBLE.work_on_project.minMinutes；life-selector.ts LIMITS.work_on_project[0]', '做项目最短多久'),
    projectMaxMinutes: minutes(240, 'actions.ts FLEXIBLE.work_on_project.maxMinutes；life-selector.ts LIMITS.work_on_project[1]', '做项目一次最长多久'),
    npcChatMinutes: minutes(15, 'actions.ts FLEXIBLE.interact_npc.defaultMinutes；life-selector.ts chooseAt 里微信聊一会儿的 durationMinutes: 15', '在微信上跟朋友聊一会儿排多久'),
    npcChatMinMinutes: minutes(5, 'actions.ts FLEXIBLE.interact_npc.minMinutes；life-selector.ts LIMITS.interact_npc[0]', '跟朋友聊最短多久'),
    npcChatMaxMinutes: minutes(60, 'actions.ts FLEXIBLE.interact_npc.maxMinutes；life-selector.ts LIMITS.interact_npc[1]', '跟朋友聊一次最长多久'),
    // ── 空当和饭点 ──
    minFreeMinutes: minutes(10, 'life-selector.ts MIN_FREE_MINUTES', '空闲时段里短于这么久的空当不排事（算在路上、发呆）；某一类自己的最短更长时按那一类'),
    minMealMinutes: minutes(15, 'life-selector.ts MIN_MEAL_MINUTES', '饭点里剩不到这么久（或要出门了来不及）就不吃这顿'),
    mealOverlapMinutes: minutes(30, 'life-selector.ts MEAL_OVERLAP_MINUTES', '约好的见面没说吃的、但盖住饭点这么久以上，也算在外面一起吃了这顿'),
    // ── 睡觉 ──
    earlyBedMinutes: minutes(210, 'actions.ts EARLY_BED_MINUTES（bedtime.ts 也读）', '作息上的入睡时刻之前多久以内可以早点睡（她说「睡了」也从这时起才算）', 0, 720),
    // ── 先缓一缓（motivate：只改能改天再做的空闲行动，上课、饭点、约好的事不动）──
    restEnergyAt: level(25, 'life-selector.ts motivate 的 needs.energy <= 25', '精力降到这里（含）先休息'),
    projectStressAt: level(75, 'life-selector.ts motivate 的 needs.stress >= 75', '压力到这里（含）项目先缓一缓，改成休息'),
    restMotivationAt: level(22, 'life-selector.ts motivate 的 motivation <= 22', '动机降到这里（含）学习、项目、看闲书先缓一缓，改成休息'),
    boredomAt: level(78, 'life-selector.ts motivate 的 boredom >= 78', '无聊到这里（含）且身体还行时，把休息换成找点轻松的事做'),
    boredomEnergyAbove: level(40, 'life-selector.ts motivate 的 needs.energy > 40', '「身体还行」：精力要高于这个'),
    boredomStressBelow: level(70, 'life-selector.ts motivate 的 needs.stress < 70', '「身体还行」：压力要低于这个'),
} satisfies Record<string, Spec>);

export type LifeParamKey = keyof typeof LIFE_PARAM_SPECS;
export type LifeParams = Readonly<Record<LifeParamKey, number>>;
export const LIFE_PARAM_KEYS = Object.freeze(Object.keys(LIFE_PARAM_SPECS) as LifeParamKey[]);
/** 默认值（就是原来写死的数） */
export const LIFE_PARAM_DEFAULTS: LifeParams = Object.freeze(Object.fromEntries(LIFE_PARAM_KEYS.map(key => [key, LIFE_PARAM_SPECS[key].value])) as Record<LifeParamKey, number>);

/** 每一类空闲行动对应的三个键（默认 / 最短 / 最长） */
export const FLEXIBLE_KEYS = Object.freeze({
    study: ['studyMinutes', 'studyMinMinutes', 'studyMaxMinutes'],
    rest: ['restMinutes', 'restMinMinutes', 'restMaxMinutes'],
    read_book: ['readBookMinutes', 'readBookMinMinutes', 'readBookMaxMinutes'],
    leisure: ['leisureMinutes', 'leisureMinMinutes', 'leisureMaxMinutes'],
    work_on_project: ['projectMinutes', 'projectMinMinutes', 'projectMaxMinutes'],
    interact_npc: ['npcChatMinutes', 'npcChatMinMinutes', 'npcChatMaxMinutes'],
} as const satisfies Record<string, readonly [LifeParamKey, LifeParamKey, LifeParamKey]>);
export type FlexibleKind = keyof typeof FLEXIBLE_KEYS;

export interface LifeParamsResult { values: LifeParams; issue?: string }

/** 几样之间的先后：有一样不成立就整个不用 */
function crossCheck(values: Record<LifeParamKey, number>): string | undefined {
    for (const [kind, [normal, min, max]] of Object.entries(FLEXIBLE_KEYS)) {
        if (!(values[min] <= values[normal] && values[normal] <= values[max])) return `${kind} 的 最短 ≤ 默认 ≤ 最长 不成立（${min} / ${normal} / ${max}）`;
    }
    return undefined;
}

/** 用一份覆盖值（JSON 解析出来的）算出整张表：有一样不对就整个不用，返回默认值和原因 */
export function resolveLifeParams(overrides: unknown): LifeParamsResult {
    const fallback = (issue: string): LifeParamsResult => ({ values: LIFE_PARAM_DEFAULTS, issue });
    if (overrides === undefined) return { values: LIFE_PARAM_DEFAULTS };
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return fallback('不是一个 JSON 对象');
    const values: Record<LifeParamKey, number> = { ...LIFE_PARAM_DEFAULTS };
    for (const [key, value] of Object.entries(overrides)) {
        if (!Object.hasOwn(LIFE_PARAM_SPECS, key)) return fallback(`不认识的键 ${JSON.stringify(key).slice(0, 60)}`);
        const spec = LIFE_PARAM_SPECS[key as LifeParamKey];
        if (typeof value !== 'number' || !Number.isFinite(value)) return fallback(`${key} 不是数`);
        if (!Number.isSafeInteger(value)) return fallback(`${key} 不是整数`);
        if (value < spec.min || value > spec.max) return fallback(`${key} 超出范围 ${spec.min}–${spec.max}`);
        values[key as LifeParamKey] = value;
    }
    const crossed = crossCheck(values);
    if (crossed) return fallback(crossed);
    return { values: Object.freeze(values) };
}

/** 从 QQBOT_LIFE_PARAMS 指的文件读：没给文件就是默认值；读不了 / 读不懂就默认值加原因。不抛错。read 只给测试换 */
export function loadLifeParams(file: string | undefined, read: (path: string, encoding: 'utf8') => string = readFileSync): LifeParamsResult {
    if (file === undefined || file === '') return resolveLifeParams(undefined);
    let text: string;
    try { text = String(read(file, 'utf8')); } catch { return { values: LIFE_PARAM_DEFAULTS, issue: '文件读不了' }; }
    let value: unknown;
    try { value = JSON.parse(text); } catch { return { values: LIFE_PARAM_DEFAULTS, issue: '不是合法的 JSON' }; }
    return resolveLifeParams(value);
}

/** 日志那一行：调了哪几个键、改成多少，文件不对时写原因；全部默认时是空字符串（不记）。不写路径 */
export function lifeParamsLogLine(result: LifeParamsResult): string {
    if (result.issue) return `生活参数：QQBOT_LIFE_PARAMS 的文件没用上（${result.issue}），全部用默认值`;
    const changed = LIFE_PARAM_KEYS.filter(key => result.values[key] !== LIFE_PARAM_DEFAULTS[key]);
    return changed.length ? `生活参数：调过 ${changed.map(key => `${key}=${result.values[key]}`).join('，')}，其余默认` : '';
}

/** 这个进程用的那张表（含没用上的原因）；进程启动时读一次 */
export const LIFE_PARAMS_RESULT: LifeParamsResult = loadLifeParams(process.env.QQBOT_LIFE_PARAMS);
export const LIFE_PARAMS: LifeParams = LIFE_PARAMS_RESULT.values;
export const lifeParamsLine = (): string => lifeParamsLogLine(LIFE_PARAMS_RESULT);

/** 某一类空闲行动的 默认 / 最短 / 最长（分钟） */
export function flexibleMinutes(kind: FlexibleKind, params: LifeParams = LIFE_PARAMS): { defaultMinutes: number; minMinutes: number; maxMinutes: number } {
    const [normal, min, max] = FLEXIBLE_KEYS[kind];
    return { defaultMinutes: params[normal], minMinutes: params[min], maxMinutes: params[max] };
}

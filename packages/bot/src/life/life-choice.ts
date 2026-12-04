// 空闲时做什么由她自己挑（硬编码改造第六批第二步「生活、兴趣、注意力（F、B）」，开关 QQBOT_LIFE_CHOICE，默认关）。
//
// 原来：一段空闲时间做什么，是一天的打算（day-plan.ts）给一件，再由 motivate（life-selector.ts）按几个门槛改——
// 精力 ≤25 一律去躺着、动机 ≤22 学习先缓、无聊 ≥78 把躺着换成找点轻松的事。门槛是程序替她定的。
// 现在（开着时）：在几件可行的事里（本来的打算、躺会儿、找点轻松的事做、还能接着读的书）由她自己挑一件，
// 程序只管这几件都做得成（时间、课表、饭点、约好的事、赶作业还是硬规则，不交给她）。
//
// 选择器的约定不变：不当场调模型、同一份事件账和同一个时刻推出来的一样、重启不重复。所以判断不在选择器里问：
// 生活定时任务每轮把下一个决定点（LIFE_CHOICE_HORIZON_MS 以内、还没排上、还没判过）先问一次，结论按时刻落进
// world/life-choices.json；选择器到了那一刻读这条记录——**那一刻的可选项和判的时候一模一样**才用，
// 不然（世界变了、书读完了、打算改了）当没判过。没判过、超时、读不懂、编号不对、她说拿不准，一律照旧按 motivate。
// 已经排进队列或落了账的不再判（判完回来发现排上了就扔掉），所以不会这一轮排成学习、下一轮又改成躺着。
//
// 不当权限、不落事实（事件账照旧只记做了什么），不读聊天、不带原话和账号；日志只写挑了第几件、几件里挑。

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { jsonObjectEnd } from '../language/json-object.ts';
import { readJsonOr, writeJsonAtomic } from '../memory/json-file.ts';
import type { TypedActionKind } from './actions.ts';
import type { ReadingBook } from './her-days.ts';
import type { NeedsSnapshot } from './needs.ts';

export const lifeChoiceOn = (): boolean => process.env.QQBOT_LIFE_CHOICE === '1';

/** 只提前这么久判下一个决定点（生活定时任务 10 分钟一轮，20 分钟保证到点前至少问过一次；太早问，到点时世界多半已经变了） */
export const LIFE_CHOICE_HORIZON_MS = 20 * 60_000;
/** 后台问的，不在他等回复的路上，比聊天里的判断宽一点 */
export const LIFE_CHOICE_TIMEOUT_MS = 5_000;
export const LIFE_CHOICE_MAX_TOKENS = 120;
/** 记录只留最近这么多条：排进队列以后就不用再看它了，留着是给重启后复核排着的那件 */
export const LIFE_CHOICE_KEEP = 200;

export interface LifeOption { kind: TypedActionKind; subject: string; target?: string }

/** 选择器交给判断的那一刻：几件可行的事、本来的打算是第几件、规则会挑第几件、她这会儿的状态、能做到几点 */
export interface FreeDecision {
    at: Date;
    options: readonly LifeOption[];
    planned: number;
    byRules: number;
    until: Date;
    needs?: NeedsSnapshot;
    humanValues?: { motivation?: number; boredom?: number };
}

export interface LifeChoiceRecord {
    /** 决定点（行动开始的时刻，ISO） */
    at: string;
    options: LifeOption[];
    /** options 里的下标 */
    chosen: number;
    /** 她自己说的一句为什么（十来个字，不进提示词、不进日志） */
    why: string;
    decidedAt: string;
}

export interface LifeChoiceMessage { role: 'system' | 'user'; content: string }
export type LifeChoiceAsk = (messages: LifeChoiceMessage[], limits: { maxTokens: number; timeoutMs: number }) => Promise<string>;

const sameOption = (a: LifeOption, b: LifeOption) => a.kind === b.kind && a.subject === b.subject && (a.target ?? '') === (b.target ?? '');
export const sameOptions = (a: readonly LifeOption[], b: readonly LifeOption[]) => a.length === b.length && a.every((item, i) => sameOption(item, b[i]!));

/** 加一件（同一件不重复） */
export function addOption(options: LifeOption[], option: LifeOption): number {
    const found = options.findIndex(item => sameOption(item, option));
    if (found >= 0) return found;
    options.push(option.target ? { kind: option.kind, subject: option.subject, target: option.target } : { kind: option.kind, subject: option.subject });
    return options.length - 1;
}

/** 那一刻判过、而且可选项和现在一样：她挑的那件；别的情况 undefined（照旧按规则） */
export function recordedPick(record: LifeChoiceRecord | undefined, options: readonly LifeOption[]): LifeOption | undefined {
    if (!record || !sameOptions(record.options, options)) return undefined;
    return options[record.chosen];
}

export function optionLabel(option: LifeOption, books: readonly ReadingBook[] = []): string {
    switch (option.kind) {
        case 'read_book': {
            const book = books.find(item => item.id === option.subject);
            return book ? `看《${book.title}》` : '看书';
        }
        case 'study': return `学习（${option.subject}）`;
        default: return option.subject;
    }
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const clock = (at: Date) => `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;

export const LIFE_CHOICE_SYSTEM = [
    '你在过自己的一天。眼下这段空着的时间做什么，由你自己从下面几件里挑一件。',
    '这几件都做得成；上课、吃饭、约好的事、赶作业不在这里，不用管。按你这会儿的状态和心情挑，不用照着本来的打算，也不用为了「应该」去挑。',
    '只回一行 JSON：{"choice": 编号, "why": "为什么，十个字以内", "sure": true 或 false}。拿不准就把 sure 写成 false。',
].join('\n');

/** 交给模型的消息：只有时刻、她的状态数和几件可选的事，不带聊天、不带账号 */
export function lifeChoiceMessages(decision: FreeDecision, books: readonly ReadingBook[] = []): LifeChoiceMessage[] {
    const lines = [`现在是${WEEKDAYS[decision.at.getDay()]} ${clock(decision.at)}，到 ${clock(decision.until)} 之前都空着。`];
    const state: string[] = [];
    if (decision.needs) {
        state.push(`精力 ${Math.round(decision.needs.energy)}/100（越高越有劲）`, `饿 ${Math.round(decision.needs.hunger)}/100`, `压力 ${Math.round(decision.needs.stress)}/100`);
    }
    if (decision.humanValues?.motivation !== undefined) state.push(`想做正事的劲 ${Math.round(decision.humanValues.motivation)}/100`);
    if (decision.humanValues?.boredom !== undefined) state.push(`闷 ${Math.round(decision.humanValues.boredom)}/100`);
    if (state.length) lines.push(`你这会儿：${state.join('，')}。`);
    lines.push(`本来打算：${optionLabel(decision.options[decision.planned]!, books)}。`, '可以做的：');
    decision.options.forEach((option, i) => lines.push(`${i + 1}. ${optionLabel(option, books)}${i === decision.planned ? '（本来的打算）' : ''}`));
    return [{ role: 'system', content: LIFE_CHOICE_SYSTEM }, { role: 'user', content: lines.join('\n') }];
}

export type LifeChoiceFallback = 'timeout' | 'error' | 'unreadable' | 'out_of_range' | 'unsure';
export type LifeChoiceResult = { chosen: number; why: string } | { fallback: LifeChoiceFallback };

/** 读模型的回复：第一个 JSON 对象（按配对括号取），编号在范围里、sure 是 true 才算 */
export function parseLifeChoice(text: string, count: number): LifeChoiceResult {
    const start = text.indexOf('{');
    const end = jsonObjectEnd(text, start);
    if (end < 0) return { fallback: 'unreadable' };
    let value: unknown;
    try { value = JSON.parse(text.slice(start, end + 1)); } catch { return { fallback: 'unreadable' }; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { fallback: 'unreadable' };
    const { choice, why, sure } = value as { choice?: unknown; why?: unknown; sure?: unknown };
    if (typeof choice !== 'number' || !Number.isInteger(choice)) return { fallback: 'unreadable' };
    if (choice < 1 || choice > count) return { fallback: 'out_of_range' };
    if (sure !== true) return { fallback: 'unsure' };
    const reason = typeof why === 'string' ? why.replace(/\s+/g, ' ').trim().slice(0, 30) : '';
    return { chosen: choice - 1, why: reason };
}

class LifeChoiceTimeout extends Error {}

/** 问一次：超时、出错、读不懂都回 fallback，不抛 */
export async function judgeLifeChoice(decision: FreeDecision, ask: LifeChoiceAsk, books: readonly ReadingBook[] = [],
    limits = { maxTokens: LIFE_CHOICE_MAX_TOKENS, timeoutMs: LIFE_CHOICE_TIMEOUT_MS }): Promise<LifeChoiceResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const text = await Promise.race([
            Promise.resolve().then(() => ask(lifeChoiceMessages(decision, books), limits)),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new LifeChoiceTimeout()), limits.timeoutMs); }),
        ]);
        return parseLifeChoice(String(text), decision.options.length);
    } catch (error) {
        return { fallback: error instanceof LifeChoiceTimeout ? 'timeout' : 'error' };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

const KINDS = new Set<TypedActionKind>(['sleep', 'eat', 'meet', 'attend_class', 'study', 'rest', 'read_book', 'leisure', 'work_on_project', 'interact_npc']);
const validOption = (value: unknown): value is LifeOption => Boolean(value && typeof value === 'object'
    && KINDS.has((value as LifeOption).kind) && typeof (value as LifeOption).subject === 'string'
    && ((value as LifeOption).target === undefined || typeof (value as LifeOption).target === 'string'));
const validRecord = (value: unknown): value is LifeChoiceRecord => {
    const item = value as Partial<LifeChoiceRecord>;
    return Boolean(item && typeof item === 'object' && typeof item.at === 'string' && Number.isFinite(Date.parse(item.at))
        && Array.isArray(item.options) && item.options.length > 0 && item.options.every(validOption)
        && Number.isInteger(item.chosen) && item.chosen! >= 0 && item.chosen! < item.options.length
        && typeof item.why === 'string' && typeof item.decidedAt === 'string');
};
interface ChoiceFile { version: 1; choices: LifeChoiceRecord[] }
const validFile = (value: unknown): value is ChoiceFile => Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && (value as Partial<ChoiceFile>).version === 1 && Array.isArray((value as Partial<ChoiceFile>).choices)
    && (value as ChoiceFile).choices.every(validRecord));

export interface LifeChoiceLedger {
    at(at: Date): LifeChoiceRecord | undefined;
    /** 记一条；同一时刻已经有了就不动（判过就不再判），返回记没记 */
    add(record: LifeChoiceRecord): boolean;
}

/** 文件坏了挪开、从头开始（不是关键状态：没有记录就是照旧按规则） */
export function lifeChoiceLedger(path: string, log: (message: string) => void = () => undefined): LifeChoiceLedger {
    mkdirSync(dirname(path), { recursive: true });
    let choices = readJsonOr<ChoiceFile>(path, { version: 1, choices: [] }, log, { validate: validFile, label: '她挑的空闲安排' }).choices;
    let byAt = new Map(choices.map(record => [Date.parse(record.at), record]));
    return {
        at: at => byAt.get(at.getTime()),
        add(record) {
            if (!validRecord(record) || byAt.has(Date.parse(record.at))) return false;
            choices = [...choices, record].sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).slice(-LIFE_CHOICE_KEEP);
            writeJsonAtomic(path, { version: 1, choices } satisfies ChoiceFile);
            byAt = new Map(choices.map(item => [Date.parse(item.at), item]));
            return true;
        },
    };
}

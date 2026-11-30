import { localDate } from '../local-date.ts';
// 待跟进的事（ADR 0011 第 9 节）：他说过的、之后会发生的事（面试、考试……），到时候问一次，问过就忘。
// - 记下：一段聊天结束（安静 45 分钟，和长期记忆写入同一个片段）后，用模型从这一段里抽，输出 JSON；
//   同时把还没问的几件给模型，这一段里他已经说了结果（或者取消了）的标成了结。
// - 问：在那件事的时间过后（上午的事 12:00 后、下午的 18:00 后、写了几点的过 2 小时）；晚上的事、以及第一天没问到的，
//   之后几天并进早安里问。过了那天 FOLLOW_UP_DAYS 天还没问到就忘了。
// - 这里只有纯函数；记录、抽取的时机、问过之后删掉在计划器里（proactive-planner.ts）。

import type { OpenAIMessage } from '../language/prompt.ts';
import type { MacroNames } from '.././st/macros.ts';
import { calendarDate, stateObject } from '../memory/state-schema.ts';

/** 一件待跟进的事 */
export interface FollowUp {
    id: string;
    /** 一句话：「字节的面试」 */
    what: string;
    /** 哪天（YYYY-MM-DD，本地） */
    date: string;
    /** morning 上午、afternoon 下午、evening 晚上，或 HH:MM */
    time: string;
    /** 从哪个聊天片段抽出来的 */
    episode: string;
    /** 到了该问的时候发了主动消息、她却没问出口的次数（再没问出口就忘了） */
    missed?: number;
}

/** 过了那天这么多天还没问到就忘了 */
export const FOLLOW_UP_DAYS = 3;

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const PARTS: Record<string, string> = { morning: '上午', afternoon: '下午', evening: '晚上' };

/** 「上午」「下午」「晚上」「14:00」 */
export function partText(time: string): string {
    return Object.hasOwn(PARTS, time) ? PARTS[time]! : time;
}

/**
 * 凌晨还没睡时说的「明天」是睡醒以后那天：10-09 00:12 她说「明天早饭多吃点」，按日期行加一天记成了 10-10。
 * 她答应的事（promises.ts）也用这一句。
 */
export const MIDNIGHT_RULE = '凌晨（0 点到 5 点）还没睡时说的「明天」「明早」「明天下午」，指睡醒以后的那天，也就是那一行日期当天，不再加一天；';

/** 抽取的提示词：系统说明 + 还没问的事和这一段聊天（转写同长期记忆，带日期行） */
export function extractionPrompt(transcript: string, pending: readonly FollowUp[], names: MacroNames): OpenAIMessage[] {
    const { char, user } = names;
    const system = [
        `你在帮一个聊天程序记「待跟进的事」。下面是${char}和${user}的一段 QQ 私聊记录，${char}是 AI 扮演的女大学生，${user}是真人。`,
        `挑出${user}提到的、${user}自己之后要经历、过后值得问一句结果的事：考试、面试、比赛、看病、出行、重要的活动或约会等。`,
        `不要：${char}自己的事；和${char}一起的、冲着${char}的事（回来陪${char}、找${char}、跟${char}见面，她自己就知道结果）；已经发生完的事；吃饭、睡觉、上下班这类日常小事；没说是哪天的事。`,
        '日期按那件事被提到时的日期换算（记录里每天开头有一行日期，「明天」就是那一天加一天），写成 YYYY-MM-DD；',
        MIDNIGHT_RULE,
        'time 写 morning（上午）、afternoon（下午）、evening（晚上）或 HH:MM（说了几点），只说了哪天没说几点就写 afternoon。',
        `另外，「还没问的事」里如果有哪件在这段聊天里${user}已经说了结果、或者说取消了，把它的 id 写进 resolved。`,
        '只输出一个 JSON 对象，不要别的文字，例如：{"add":[{"what":"字节的面试","date":"2026-10-09","time":"14:00"}],"resolved":["f-1"]}',
        '没有就输出 {"add":[],"resolved":[]}。',
    ].join('\n');
    const list = pending.length ? pending.map(f => `- ${f.id}：${f.date} ${partText(f.time)} ${f.what}`).join('\n') : '（没有）';
    return [
        { role: 'system', content: system },
        { role: 'user', content: `还没问的事：\n${list}\n\n聊天记录：\n${transcript}` },
    ];
}

export interface Extracted {
    add: { what: string; date: string; time: string }[];
    resolved: string[];
}

/** 模型的输出 → 结构；不是要的格式就抛错（下次再抽） */
export function parseExtraction(text: string): Extracted {
    const start = text.indexOf('{');
    if (start < 0) throw new Error('模型输出里没有 JSON');
    // 按配对括号取结尾：模型在抽取结果后补一句带 } 的说明时，lastIndexOf('}')
    // 会抓错收尾，本该记下的待跟进事项整轮抽不出来。字符串里的括号不算。
    let depth = 0, end = -1, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') { if (--depth === 0) { end = i; break; } }
    }
    if (end < 0) throw new Error('模型输出里没有 JSON');
    let data: unknown;
    try { data = JSON.parse(text.slice(start, end + 1)); }
    catch { throw new Error('待跟进模型输出不是有效 JSON'); }
    if (!stateObject(data) || !Array.isArray(data.add) || !Array.isArray(data.resolved)) throw new Error('待跟进模型输出格式无效');
    const add = data.add.flatMap(item => {
        if (!stateObject(item)) return [];
        const o = item;
        const what = typeof o.what === 'string' ? o.what.trim() : '';
        const date = typeof o.date === 'string' ? o.date.trim() : '';
        let time = typeof o.time === 'string' ? o.time.trim() : 'afternoon';
        if (!Object.hasOwn(PARTS, time) && !TIME.test(time)) time = 'afternoon';
        // 说不出哪天的不记
        if (!what || !calendarDate(date)) return [];
        let clipped = ''; let count = 0;
        for (const char of what) { if (count++ === 40) break; clipped += char; }
        return [{ what: clipped, date, time }];
    });
    const resolved = data.resolved.filter((id): id is string => typeof id === 'string');
    return { add, resolved };
}

/**
 * 冲着她本人的事（陪她、找她、跟她……）不记：10-08 抽出过「回去陪林梦瑶」，第二天早安里让她问「回去陪林梦瑶怎么样了」。
 * 只提到她的东西、她家的不算（「去林梦瑶家找小皮鞋」她不在场，第二天问「找到了没」是对的）。
 */
export function aboutHer(what: string, char: string): boolean {
    if (!char) return false;
    const name = char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(陪|找|见|和|跟|与|给|接|送|带|哄|看)${name}(?![家的])`).test(what);
}

/** 判断问没问到时不算的字：虚词、代词、时间词（「回去」「明天」「的」对上了不算问到） */
const PLAIN = new Set([...'的了着过去来回在和跟与同个一是有没我你他她它们咱要会能说做事情下上午晚早今明昨天点时候吧呢吗啊呀嘛哦']);

/**
 * 她这次主动说的话碰没碰到这件事：那件事里的字（去掉虚词、代词、时间词）或英文词，她说的话里有一个就算。
 * 宽一点：只有一个字都对不上才算没问出口（10-09 早安里本该问那件事，她只说了「早呀 / 还困着……」，却被记成问过了）。
 * 那件事的字全是虚词的，算问到了（判断不了，照旧忘掉）。
 */
export function mentions(item: Pick<FollowUp, 'what'>, said: readonly string[]): boolean {
    const text = said.join('\n').toLowerCase();
    const words = item.what.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
    const chars = [...item.what].filter(c => /\p{Script=Han}/u.test(c) && !PLAIN.has(c));
    if (words.length === 0 && chars.length === 0) return true;
    return words.some(w => text.includes(w)) || chars.some(c => text.includes(c));
}

/** 行程类的事（到哪、出发、回家、坐车）：到了就是到了，没有「结果」可问 */
const TRIP = /^(?:到|回到|抵达)|到达|落地|出发|回家|返校|高铁|火车|动车|飞机|航班/;

/**
 * 行程过去了、他后来又来聊过天：她知道他到了，不用再问（10-09 线上：10-07 17:44「到学校那边」，中间 8 号、9 号聊了很多，
 * 计划到 10-10 早上才问「到学校那边顺利吗」）。面试、考试这类有结果的事不管，过几天问「结果出来没」是自然的。
 * 「他后来来聊过」= 那件事的时间过了 1 小时以后，他发过消息。
 */
export function tripAlreadyOver(item: Pick<FollowUp, 'what' | 'date' | 'time'>, his: readonly { time: string }[]): boolean {
    if (!TRIP.test(item.what)) return false;
    const day = parseDay(item.date);
    const [h, m] = TIME.test(item.time) ? item.time.split(':').map(Number) : [item.time === 'morning' ? 12 : item.time === 'afternoon' ? 18 : 23, 0];
    const after = localDate(day.getFullYear(), day.getMonth(), day.getDate(), h!, m!).getTime() + 3_600_000;
    return his.some(message => Date.parse(message.time) > after);
}

/** 本地的某天 */
export function parseDay(date: string): Date {
    if (!calendarDate(date)) throw new RangeError('待跟进日期无效');
    const [y, m, d] = date.split('-').map(Number);
    return localDate(y!, m! - 1, d);
}

/**
 * 第一天什么时候问（毫秒）：上午的事 12:00、下午的 18:00、写了几点的过 2 小时（再加 offset 抖动由调用方给）；
 * 晚上的事返回 undefined：第二天并进早安
 */
export function firstAsk(item: FollowUp): number | undefined {
    const day = parseDay(item.date);
    const at = (h: number, m = 0) => localDate(day.getFullYear(), day.getMonth(), day.getDate(), h, m).getTime();
    if (item.time === 'morning') return at(12);
    if (item.time === 'afternoon') return at(18);
    if (item.time === 'evening') return undefined;
    const [h, m] = item.time.split(':').map(Number);
    return at(h!, m!) + 2 * 3_600_000;
}

/** 这件事过期了吗：她的这一天已经在那天 FOLLOW_UP_DAYS 天之后 */
export function expired(item: FollowUp, herDay: Date): boolean {
    const last = parseDay(item.date);
    return herDay.getTime() > localDate(last.getFullYear(), last.getMonth(), last.getDate() + FOLLOW_UP_DAYS).getTime();
}

/** 「今天下午」「昨天下午」「10月9日下午」（相对她的某一天） */
export function whenText(item: FollowUp, herDay: Date): string {
    const day = parseDay(item.date);
    const diff = Math.round((herDay.getTime() - day.getTime()) / 86_400_000);
    const dayText = diff === 0 ? '今天' : diff === 1 ? '昨天' : diff === -1 ? '明天' : `${day.getMonth() + 1}月${day.getDate()}日`;
    return `${dayText}${partText(item.time)}`;
}

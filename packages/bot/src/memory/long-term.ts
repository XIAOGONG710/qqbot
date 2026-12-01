import { localDate } from '../local-date.ts';
// 长期记忆（ADR 0004 决策 3）：名单里的联系人每人每个档位一个 Hindsight bank（ADR 0003「实现时的调整」第 3 条：
// 降档后不会召回高档位时的记忆）。
// - 写入：聊天记录按片段（episodes.ts）写入，一个片段一个 document_id。片段结束（安静 45 分钟）时写，
//   还在进行的片段每多 OPEN_EPISODE_STEP 条也整段写一次，免得早先的话被挤出上下文后又还没进记忆。
//   同一联系人的写入串行执行；每个片段写到第几条记在 runtime/bot/memory/<QQ>-<档位>.json，失败的下次再写。
//   进度文件结构损坏时失败关闭：不能把既有提交进度当空白；同一个 document_id 虽可覆盖，但公共库对账和重排次数也在这里。
// - 召回：生成前用这次对方发的几条（加上她上一句）去查，限时；查不到、超时、出错都不注入。
//   结果里属于当前片段的去掉（那部分原文已经在上下文里）。
// - 关系概况：bank 里的 Mental Model「relationship」，后台定期读取，放在 main 之后。
// bank ID 不含原始 QQ 号（调研方案 9.3），用 QQ 号和档位的哈希。
// - 公共记忆库（ADR 0016，选项 shared）：另一个 bank「<前缀>-shared」。名单里除陌生人档以外，每个人的片段写进自己的 bank 之后再写一份，
//   document_id 前面带上是谁的；这些人每轮都从公共库召回，去掉自己的片段（自己的 bank 里已经有了）。写到第几条记在各人的进度文件里。
// - 别人提起某个人时（people.ts），用这一轮的查询召回那个人自己的 bank（recall 的 header、limit）。
// - 记忆会变淡（ADR 0018，fading.ts）：三处召回整理前都按记得多清楚筛，想不起来的不放、记个大概的标出来，他一提实体名又想起；
//   写入说明让 Hindsight 给重要的事标【重要】，召回带上观察背后的事实回查。

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { detectCrisis } from '../emotion/crisis.ts';
import { ownNoteLabel, ownSourceLabel, sourceLabel } from '../emotion/disclosure.ts';
import type { StoredMessage } from './history.ts';
import { MIDNIGHT_RULE } from '../proactive/follow-ups.ts';
import { readJsonOr, writeJsonAtomic } from './json-file.ts';
import { memoryReviewReference } from './memory-review.ts';
import { stateObject, stateTimestamp } from './state-schema.ts';
import { DerivedState, type DerivedSnapshot } from './derived-state.ts';
import { DerivedRepair } from './derived-repair.ts';
import { repairFingerprint, repairModelIdentityHash, repairSourceManifestHash, type RepairCandidate } from './derived-repair-protocol.ts';
import { HindsightError, repairDocumentContentHash, type DerivedRepairApi } from './hindsight.ts';
import { knowsPeople } from '../life/people.ts';
import { CONTACT_TIERS, UNLISTED_TIER } from '../platform/config.ts';
import { defuseMarkers } from '../platform/untrusted-markers.ts';
import type { ChatMessage } from '../language/prompt.ts';
import type { MacroNames } from '../st/macros.ts';
import { EPISODE_GAP_MS, episodeTranscript, localIso, splitEpisodes, type Episode } from './episodes.ts';
import { clarity, IMPORTANT, isSummary, LASTING, lastTouchedDay, withoutMark, type Clarity, type FadeStats } from './fading.ts';
import { civilDayInWindow, providerTime } from './civil-time.ts';
import { WrittenRetainStore, writtenRequestHash, type WrittenOperation, type WrittenRetainOptions, type WrittenSourceIntent } from './written-retain.ts';
import type { BankConfig, HindsightApi, MemoryItem, MentalModelRequest, RecallRequest, RecallResult } from './hindsight.ts';
import { MEMORY_THRESHOLDS } from './thresholds.ts';

/** 进行中的片段每多这么多条就整段重写一次 */
export const OPEN_EPISODE_STEP = 30;

/** 记忆对账（ADR 0201）：没发现缺的时候多久对一次 / 发现缺了之后多久再对 / 刚提交的多久之内不算缺（Hindsight 在后台慢慢处理）/ 一次最多重排几个 / 同一个片段最多重排几次 */
export const RECONCILE_EVERY_MS = 6 * 3_600_000;
export const RECONCILE_RETRY_MS = 10 * 60_000;
export const RECONCILE_GRACE_MS = 2 * 3_600_000;
export const RECONCILE_MAX = 30;
export const RECONCILE_MAX_TRIES = 3;
/** 关系概况多久重新读一次 */
export const RELATIONSHIP_REFRESH_MS = 10 * 60_000;
/**
 * 召回最多注入几条。召回本身由 max_tokens（600）限量，一般 11–14 条。原来取前 8 条；10-04 换成 PGroonga 之后，
 * 埋在句子里的绰号（「铁锅今天又找我茬了」）能召回了，但关键词按命中的二字词计分，「今天」「找我」这类常见词也给别的记忆加分，
 * 它常排在第 8–10 条，取 8 条会被截掉。12 条约 500 token，在调研方案 6.4「按需召回 300–800」之内。
 * ADR 0018 之后召回取 RECALL_TOKENS（1000），想不起来的筛掉之后仍最多放 12 条。
 * 2026-11-27 由 12 放宽到 16（她自己定的）：变淡期限放宽到 30 / 180 天之后，一周内的事都还在窗口里，12 条容易被更早的挤掉。
 */
// 下面几个条数和 token 数在记忆阈值表里（memory/thresholds.ts，硬编码改造第三批），默认值就是原来写死的数
export const MAX_RECALLED = MEMORY_THRESHOLDS.maxRecalled;
/** 公共记忆、被提起的人的记忆各注入几条（ADR 0016：各约 250 token；默认 6，sharedRecalled / personRecalled） */
export const SHARED_RECALLED = MEMORY_THRESHOLDS.sharedRecalled;
/** 一段新对话里给亲密联系人看的「今天跟别人聊过的」最多几条（默认 3，todayOthers） */
export const TODAY_OTHERS = MEMORY_THRESHOLDS.todayOthers;
export const PERSON_RECALLED = MEMORY_THRESHOLDS.personRecalled;
/**
 * 同一个人和事（召回结果的实体）一次最多放几条（DSH 诊断 1.2）：同学档 10-08 召回 8 条里 3 条是猫（10-05 一条、10-07 两条，说的是一件事），
 * 他前一天刚嫌过「你怎么总说它的事」，她还是接着说猫。他这次说到的不限（默认 2，sameThingRecalled）
 */
export const SAME_THING_RECALLED = MEMORY_THRESHOLDS.sameThingRecalled;
/** 召回取多少（ADR 0018：想不起来的筛掉之后还要够 MAX_RECALLED 条；以前是 600；默认 1000，recallTokens） */
export const RECALL_TOKENS = MEMORY_THRESHOLDS.recallTokens;
/** 公共记忆问到某一天时多取一些（之后只留那天的；默认 2000，dayRecallTokens） */
export const DAY_RECALL_TOKENS = MEMORY_THRESHOLDS.dayRecallTokens;
/** 召回的每条记忆最多放多少字（默认 200，recalledLineChars） */
export const RECALLED_LINE_CHARS = MEMORY_THRESHOLDS.recalledLineChars;
/** 公共库的实体名（有线索才想起，ADR 0017）多久重读一次；公共库写入之后也重读 */
export const ENTITIES_REFRESH_MS = 10 * 60_000;

const TAGS = ['qq-private'];
const RELATIONSHIP_MODEL_ID = 'relationship';

/**
 * 日期换算的两处坑：凌晨说的「明天」（ADR 0011 调整 12）；「这周日」数错一天——10-09 模拟里周四说的「这周日」被记成「10月12日（周日）」，
 * 12 日是周一，她照着说了「周日，10月12号」（ADR 0043 摘要事实审计）。
 */
const DATE_RULE = `- ${MIDNIGHT_RULE.replace(/；$/, '。')}换算时先看那一行的日期是星期几再往后数（周四说「这周日」是三天后）；写了星期的，日期和星期要对得上。`;

/**
 * 调研方案 9.4 的三个 mission，dispositions 取中间值。retain_mission 按 ADR 0012 决策 1 第 4 条逐条写清：
 * mission 放在 Hindsight 内置抽取规则之前、优先级更高，也不进关键词索引（写入的 context 会进，所以角色说明放在这里）。
 */
export function bankMissions(names: MacroNames) {
    const { char, user } = names;
    return {
        retain_mission: [
            `这是${char}和${user}的 QQ 私聊记录。${char}是 AI 扮演的虚拟角色（在读女大学生），${user}是真人。`,
            '记录里都是真实发出去的消息，不是角色卡示例，也不是草稿。',
            `提取明确出现的信息：${user}自己说的偏好、日程和计划、经历、身体和心情，双方的约定，关系里的表达和修复。`,
            `- 每条写清是谁说的、关于谁，用名字（${user}、${char}），不写「用户」「助手」。`,
            SOURCE_CERTAINTY_RULE,
            // 不写「虚构」：召回的事实会放进她自己的提示词（10-05 dry-run 时抽出了「林梦瑶说的自己的虚构日常」）
            `- ${char}说的她自己的日常（上课、吃饭、宿舍、猫）照记，但写明是${char}说的，不能记成${user}的事。`,
            `- ${user}说的之后要发生的事（考试、面试、出行、看病、约好的事），写成绝对日期，带上午 / 下午 / 晚上或几点；「明天」「下周三」按那一行所在的日期换算。`,
            DATE_RULE,
            `- 绰号、外号写成「绰号（${user}的什么人）」，例如「铁锅（${user}的组长）」。`,
            '- 否定（不吃香菜）、更正（之前说错了）各单独记一条，保留原话里的否定。',
            IMPORTANT_RULE,
            LASTING_RULE,
            '- 生病、心情不好、很累这类近几天的状态也记，带日期。',
            REACTION_RULE(user, char),
            `- ${char}复述以前聊过的事，不算新事实；寒暄、表情、单纯的附和不记。`,
            `- 不推断沉默的动机，不诊断${user}的人格。`,
        ].join('\n'),
        ...SHARED_MISSIONS,
    };
}

/**
 * 公共记忆库（ADR 0016）的 mission：抽取规则和各人的 bank 同一套（不按档位收紧，用户定），只是聊天对象不止一个人，
 * 每条要写清是在和谁的聊天里。每段原文开头有「和 X 的私聊」，context 也写了是谁。
 */
export function commonBankMissions(char: string) {
    return {
        retain_mission: [
            `这是${char}和她 QQ 名单里几个人的私聊记录，汇在一起。${char}是 AI 扮演的虚拟角色（在读女大学生），聊天对象都是真人，每段开头写了是和谁的私聊。`,
            '记录里都是真实发出去的消息，不是角色卡示例，也不是草稿。',
            `也有${char}自己写的日记（开头写着「${char}的日记」和日期）：里面的事是${char}那天做过的，记成${char}的经历，带上那天的日期。`,
            `还有${char}的周记、假期总结（开头写着「${char}的周记」「${char}的国庆节总结」这样的标题和日期范围）：是她对那段时间的回顾，记成${char}的经历，带上那段时间。`,
            `日记、周记、总结里的事都按那段时间记，不加「${LASTING}」。`,
            `提取明确出现的信息：聊天对象自己说的偏好、日程和计划、经历、身体和心情，${char}说的她自己的日常，双方的约定。`,
            `- 每条写清是在和谁的私聊里、谁说的、关于谁，用名字（${char}和聊天对象的称呼），不写「用户」「对方」「助手」。`,
            SOURCE_CERTAINTY_RULE,
            `- ${char}说的她自己的日常（上课、吃饭、宿舍、猫）照记，但写明是${char}说的、对谁说的。`,
            '- 聊天对象说的之后要发生的事（考试、面试、出行、看病、约好的事），写成绝对日期，带上午 / 下午 / 晚上或几点；「明天」「下周三」按那一行所在的日期换算。',
            DATE_RULE,
            '- 绰号、外号写成「绰号（谁的什么人）」。',
            '- 否定（不吃香菜）、更正（之前说错了）各单独记一条，保留原话里的否定。',
            IMPORTANT_RULE,
            LASTING_RULE,
            REACTION_RULE('聊天对象', char),
            `- ${char}复述以前聊过的事，不算新事实；寒暄、表情、单纯的附和不记。`,
            '- 不推断沉默的动机，不诊断任何人的人格。',
        ].join('\n'),
        ...SHARED_MISSIONS,
    };
}

/**
 * 重要度（ADR 0018 决策 1）：Hindsight 抽事实时顺带标，召回时看事实（观察看背后的事实）开头有没有这个记号，重要的不变淡。
 * 10-06 临时库实验：一周年、面试标上了，午饭、天气没标；整合成观察后记号会丢
 */
const IMPORTANT_RULE = `- 重要的事（生日、纪念日、考试和面试、吵架与和好、第一次做的事）在这一条开头加「${IMPORTANT}」；吃饭、天气这类日常不加。`;

/**
 * 长期知道的（ADR 0018 实现时的调整 11）：Hindsight 只给原话里带时间词的事实写 occurred_start，没写的按哪天说的变淡；
 * 一直成立的事让 Hindsight 在开头标【长期】，和【重要】一样不变淡（日记、周记、总结里的除外，按那段时间算）
 */
const LASTING_RULE = `- 一直成立、过几个月还该记得的事（偏好和忌口、习惯、身份和工作、家里人和身边的人、一直在做的事，例如在健身、在实习）在这一条开头加「${LASTING}」；某一天发生的事、某天的心情和身体、聊天里的调侃和玩笑不加。「${IMPORTANT}」和「${LASTING}」都该加时两个都加。`;

/** 记忆归属的最低保护：证据不足时保留不确定，不能把谁说的话改记到别人名下。 */
const SOURCE_CERTAINTY_RULE = '- 说话人、所谈对象或来源不明确时，不要自行归属；原话只是猜测就保留「好像」「不确定」等语气，无法保留不确定性时不写成事实。绝不把一个人的话记到另一个人名下。';

/**
 * 对方对聊天本身的反应（DSH 诊断 1.2）：10-07 鸽鸽说「你怎么总说它的事」，被记成了「林梦瑶说喂出感情了」，召回里猫更多，她更常说猫。
 * 嫌她老说什么要单独记成他嫌的，召回时她才知道收着点
 */
const REACTION_RULE = (who: string, char: string) =>
    `- ${who}对聊天本身的反应（嫌${char}老说某件事、不想聊某个话题、听腻了、不喜欢她这样说话）单独记一条，写清是谁嫌、嫌的是什么，例如「${who}嫌${char}老说那只猫」；不要记成那件事本身（嫌她老说猫，不是「${char}和猫有感情」）。`;

const SHARED_MISSIONS = {
    observations_mission: [
        '只从有来源的事实整合可复用的理解。',
        '偏好和长期模式优先依据重复证据。',
        '一次事件不要概括成“总是、从不”。',
        '明确更正应修订旧理解；保留有意义的不确定性。',
        '把暂时情绪、长期关系与客观事件分开。',
    ].join('\n'),
    reflect_mission: [
        '作为虚拟角色关系记忆的分析器，依据已有证据生成简短的内部参考。',
        '关注当前关系、未解决问题、修复证据、开放约定和适合承接的话题。',
        '不生成发给用户的聊天回复。',
        '不把离线时间自动解释为冷落，不制造新事件或新承诺。',
        '新事实可修正旧看法；引用实际存在的证据。',
        '没有证据时明确未知。',
    ].join('\n'),
    disposition_skepticism: 3,
    disposition_literalism: 3,
    disposition_empathy: 3,
};

// 关系概况每次都放进她的提示词（main 之后），要短、要是她能直接用的话。
// 10-04 模拟器里旧的源查询（「整理当前关系、未解决事项与修复进展，区分事实和看法」）每次刷新出 1,000–2,000 字的报告：
// 证据范围说明、六七个小标题、一串「无证据」，结构每次都变，max_tokens 500 也没压住。
// ADR 0012 决策 1 第 6 条：max_tokens 会变成「写约 N token」的长度指令，取接口允许的最小值 256；刷新用 low 的预算；
// 写具体日期、过去的事只写结果，免得概况里一直留着过期的「他明天面试」。
export const RELATIONSHIP_MODEL: MentalModelRequest = {
    id: RELATIONSHIP_MODEL_ID,
    name: '关系概况',
    source_query: [
        '用中文写一段 150 字以内的内部参考，给扮演林梦瑶的模型在聊天前看：',
        '你们现在的关系怎么样；有什么事还没聊完或没解决；最近答应过、约好的事。',
        '只写聊天里有证据的；没有的就不写，不要写「无证据」「未知」之类的说明。',
        '写具体的几月几日，不写今天、明天、昨天；已经过去的事只写结果。',
        '一段话，不要标题、列表和来源说明；不制造离线事件，不输出角色回复。',
    ].join(''),
    tags: TAGS,
    max_tokens: 256,
    trigger: { refresh_after_consolidation: true, min_refresh_interval_seconds: 1800, budget: 'low', mode: 'full',
        exclude_mental_models: true, fact_types: ['world', 'experience'], include_chunks: false, tags_match: 'all_strict', refresh_cron: null,
        tag_groups: [{ tags: ['qq-private'], match: 'all_strict', resolve: 'exact' }, { not: { tags: ['diary', 'week', 'phase'], match: 'any_strict', resolve: 'exact' } }] },
};

/**
 * 她眼中的某个人（ADR 0017）：公共库里每人一个，按名字跨所有人的聊天整理（别人说起他的也算），整理之后自动刷新。
 * 写了「别人提起时」的人被提起时放在介绍下面
 */
export function personModel(id: string, name: string, char: string): MentalModelRequest {
    return {
        id,
        name: `她眼中的${name}`,
        source_query: [
            `用中文写一段 150 字以内的内部参考，给扮演${char}的模型在聊天前看：${char}眼中的${name}。`,
            `${name}是谁、做什么的；最近在忙什么、有什么打算；${char}和${name}之间重要的事、还没聊完的事。各个聊天里提到${name}的都算。`,
            '只写聊天里有证据的；没有的就不写，不要写「无证据」「未知」之类的说明。',
            '写具体的几月几日，不写今天、明天、昨天；已经过去的事只写结果。',
            '一段话，不要标题、列表和来源说明；不输出角色回复。',
        ].join(''),
        tags: TAGS,
        max_tokens: 256,
        trigger: { refresh_after_consolidation: true, min_refresh_interval_seconds: 1800, budget: 'low' },
    };
}

/** 记忆按「联系人 + 档位」分开 */
export interface MemoryContact {
    qq: number;
    tier: string;
}

/** 召回时记忆变淡的参数（ADR 0018）：不算「一提就想起」的名字，拿到各几条的回调 */
export interface FadeOptions {
    ignore?: readonly string[];
    onFade?: (stats: FadeStats) => void;
}

/** 带称呼的（公共记忆标出处、印象用） */
export type NamedContact = MemoryContact & { name: string };

/** 日记在公共库里的 document_id 前缀（ADR 0017） */
export /** 证据指纹（ADR 0226）：id / 查询串的哈希前 12 位，不回显原文 */
/** 只记录不可逆指纹，便于对照同一文档 / 查询是否被重复处理，不把原文写入状态页。 */
const evidenceFingerprint = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 12);

const DIARY_PREFIX = 'diary:';

/** 她在某个人的聊天里自己写的 `<<日记>>` / `<<记住>>` 在公共库里的 document_id（rememberSelfNote）：`diary-self:<写它的联系人的哈希>:<时间>` / `self:…`。DSH 插件认同一个样子 */
export const SELF_NOTE_ID = /^(?:diary-self|self):([0-9a-f]{16}):/;

export interface ContactMemoryState {
    bankId: string;
    /** 已写入的 mission 版本（mission 改了就重新 PUT） */
    bankConfigured?: string;
    /** 已建好的关系概况的设定版本（RELATIONSHIP_MODEL 改了就 PATCH 并刷新一次）；旧的状态文件里是 true */
    relationshipModel?: string | boolean;
    /** 公共库里「她眼中的他」建好时的设定版本（ADR 0017；称呼改了设定就变） */
    personModel?: string;
    /** 片段 id → 已写入的消息条数 */
    retained: Record<string, number>;
    /** 同上，写进公共记忆库的（ADR 0016）；旧的状态文件里没有 */
    common?: Record<string, number>;
    /** 片段 id → 最近一次提交给 Hindsight 的时间（毫秒）；记忆对账（ADR 0201）用：刚提交的先不算缺。旧的状态文件里没有（没有就当早就提交了） */
    retainedAt?: Record<string, number>;
    commonAt?: Record<string, number>;
    /** 对账发现 Hindsight 里没有、重新排队的次数：「own:ep-…」「common:ep-…」→ 次数；同一个片段排了 RECONCILE_MAX_TRIES 次还没有就不再排 */
    requeued?: Record<string, number>;
    /** 实际确认提交的转写摘要；旧只有 count 的进度不推定已同步当前内容。 */
    retainedDigests?: Record<string, string>;
    commonDigests?: Record<string, string>;
    retainedSourceTimes?: Record<string, string[]>;
    commonSourceTimes?: Record<string, string[]>;
    /** 私人安全片段未公开/旧公共文档已确认删除的内容摘要。 */
    commonSkipped?: Record<string, string>;
    pendingOwn?: Record<string, PendingRetain>;
    pendingCommon?: Record<string, PendingRetain>;
}

interface PendingRetain { operationId: string; bankId: string; digest: string; count: number; item: MemoryItem; requestHash: string; revision?: boolean; sourceTimes?: string[] }
const requestHash = (item: MemoryItem) => createHash('sha256').update(JSON.stringify(item)).digest('hex');
const hashValue = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function pendingMap(value: unknown): boolean {
    return value === undefined || stateObject(value) && Object.entries(value).every(([id, entry]) => {
        if (!/^ep--?\d+$/.test(id) || !stateObject(entry) || typeof entry.operationId !== 'string'
            || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(entry.operationId)
            || typeof entry.bankId !== 'string' || !entry.bankId || !hashValue(entry.digest) || !hashValue(entry.requestHash)
            || entry.revision !== undefined && typeof entry.revision !== 'boolean'
            || typeof entry.count !== 'number' || !Number.isSafeInteger(entry.count) || entry.count < 0 || !stateObject(entry.item)
            || entry.sourceTimes !== undefined && (!Array.isArray(entry.sourceTimes) || entry.sourceTimes.length !== entry.count || !entry.sourceTimes.every(stateTimestamp))) return false;
        const item = entry.item;
        if (typeof item.content !== 'string' || !stateTimestamp(item.timestamp) || typeof item.context !== 'string' || typeof item.document_id !== 'string'
            || !Array.isArray(item.tags) || !item.tags.every(tag => typeof tag === 'string') || !stateObject(item.metadata)
            || !Object.values(item.metadata).every(value => typeof value === 'string')
            || item.entities !== undefined && (!Array.isArray(item.entities) || !item.entities.every(entity => stateObject(entity) && typeof entity.text === 'string'
                && (entity.type === undefined || typeof entity.type === 'string')))) return false;
        return item.metadata.episode === id && item.metadata.messages === String(entry.count)
            && requestHash(item as unknown as MemoryItem) === entry.requestHash;
    });
}

/** 公共记忆库的状态（<dir>/common.json） */
export interface CommonMemoryState {
    bankId: string;
    bankConfigured?: string;
}

const stateRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const stateString = (value: unknown): value is string => typeof value === 'string' && Boolean(value.trim()) && value.length <= 240;
const stateMap = (value: unknown, valid: (item: unknown) => boolean): boolean => stateRecord(value)
    && Object.entries(value).every(([key, item]) => Boolean(key.trim()) && key.length <= 240 && valid(item));

function migrateContactMemoryState(value: unknown): unknown {
    return stateRecord(value) && value.retained === undefined ? { ...value, retained: {} } : value;
}

const versionValue = (value: unknown): boolean => value === undefined || typeof value === 'string' && value.length > 0;
const digestMap = (value: unknown): boolean => value === undefined || stateObject(value) && Object.entries(value).every(([id, digest]) => /^ep--?\d+$/.test(id)
    && typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest));
const episodeDigest = (episode: Episode, names: MacroNames, count = episode.messages.length) => createHash('sha256')
    .update(JSON.stringify([names.char, names.user, episodeTranscript({ ...episode, messages: episode.messages.slice(0, count) }, names)])).digest('hex');
const contentRevision = (episode: Episode, names: MacroNames, written: Record<string, number> = {}, digests: Record<string, string> = {}) => {
    const done = written[episode.id];
    return done !== undefined && (digests[episode.id] === undefined || done > episode.messages.length || episodeDigest(episode, names, done) !== digests[episode.id]);
};
export function isContactMemoryState(value: unknown): value is ContactMemoryState {
    const times = (field: unknown, counts: unknown) => field === undefined || stateObject(field) && stateObject(counts)
        && Object.entries(field).every(([id, rows]) => Array.isArray(rows) && rows.length === counts[id] && rows.every(stateTimestamp));
    if (!stateRecord(value) || !stateString(value.bankId)
        || !stateMap(value.retained, item => Number.isSafeInteger(item) && (item as number) >= 0)) return false;
    return (value.bankConfigured === undefined || stateString(value.bankConfigured))
        && (value.relationshipModel === undefined || typeof value.relationshipModel === 'boolean' || stateString(value.relationshipModel))
        && (value.personModel === undefined || stateString(value.personModel))
        && (value.common === undefined || stateMap(value.common, item => Number.isSafeInteger(item) && (item as number) >= 0))
        && (value.retainedAt === undefined || stateMap(value.retainedAt, item => typeof item === 'number' && Number.isFinite(item) && item >= 0))
        && (value.commonAt === undefined || stateMap(value.commonAt, item => typeof item === 'number' && Number.isFinite(item) && item >= 0))
        && (value.requeued === undefined || stateMap(value.requeued, item => Number.isSafeInteger(item) && (item as number) >= 0))
        && digestMap(value.retainedDigests) && digestMap(value.commonDigests) && digestMap(value.commonSkipped)
        && pendingMap(value.pendingOwn) && pendingMap(value.pendingCommon)
        && times(value.retainedSourceTimes, value.retained) && times(value.commonSourceTimes, value.common)
        && versionValue(value.bankConfigured) && versionValue(value.personModel);
}

export function isCommonMemoryState(value: unknown): value is CommonMemoryState {
    return stateRecord(value) && stateString(value.bankId)
        && (value.bankConfigured === undefined || stateString(value.bankConfigured));
}

export function readContactMemoryState(path: string, log?: (message: string) => void): ContactMemoryState | undefined {
    return readJsonOr<ContactMemoryState | undefined>(path, undefined, log, {
        migrate: migrateContactMemoryState,
        validate: (value): value is ContactMemoryState | undefined => isContactMemoryState(value),
        invalid: 'throw',
        label: '联系人记忆进度',
    });
}

export function readCommonMemoryState(path: string, log?: (message: string) => void): CommonMemoryState | undefined {
    return readJsonOr<CommonMemoryState | undefined>(path, undefined, log, {
        validate: (value): value is CommonMemoryState | undefined => isCommonMemoryState(value),
        invalid: 'throw',
        label: '公共记忆进度',
    });
}
const MEMORY_STOPPED = Symbol('memory stopped');
/** 熔断中、这次不查（不记日志，状态变化时记一次） */
const MEMORY_PAUSED = Symbol('memory paused');
/**
 * Hindsight 卡住时的熔断（决定单第 26 条，记忆审查 U1）：每一轮的查询连续这么多次超时，就这么久之内不查，这几轮照出错时一样不带记忆；
 * 到点后先试一次：还超时就再停这么久，有回应（成功或很快报错）就恢复。（默认 2 次 / 60 秒，记忆阈值表 recallBreakerTimeouts / recallBreakerMs）
 */
export const RECALL_BREAKER_TIMEOUTS = MEMORY_THRESHOLDS.recallBreakerTimeouts;
export const RECALL_BREAKER_MS = MEMORY_THRESHOLDS.recallBreakerMs;

/** 一次写入或召回的结果 */
export interface MemoryEvent {
    at: number;
    ok: boolean;
    error?: string;
    /** 下面是证据摘要（ADR 0226，从 GPT 那条线移植）：只用于诊断，不含聊天正文、QQ 号、密钥 */
    operation?: 'write' | 'recall';
    /** 来源类别：qq-episode / qq-common-episode / qq-common / contact-sync / diary … */
    source?: string;
    /** 这次写进去的片段消息数、或召回回来的条数 */
    items?: number;
    /** 文档 id 或查询的 SHA-256 前 12 位：只用来判断是不是重复处理 */
    fingerprint?: string;
}

export interface LongTermMemoryOptions {
    api: HindsightApi;
    /** 状态文件目录（runtime/bot/memory） */
    dir: string;
    /** bank ID 前缀 */
    bankPrefix: string;
    /** 召回限时 */
    recallTimeoutMs: number;
    log: (message: string) => void;
    now?: () => number;
    /** 公共记忆库（ADR 0016）：名单里除陌生人档以外的人都写、都召回；默认否 */
    common?: boolean;
    /** 设备所有者的私聊不得作为其他联系人的记忆来源。 */
    privateContact?: MemoryContact;
    /** 记忆对账（ADR 0201）：隔一阵读一次 Hindsight 里的文档，进度里记着写过、实际没有的重新排队写；默认否 */
    reconcile?: boolean;
}

export class LongTermMemory {
    readonly #options: LongTermMemoryOptions;
    readonly #now: () => number;
    readonly #derived: DerivedState;
    readonly #repair?: DerivedRepair;
    readonly #repairInputs = new Map<string, { contact: MemoryContact; names: MacroNames; history: StoredMessage[]; at: number }>();
    readonly #derivedErrors = new Set<string>();
    /** 每个联系人（按 #key）的写入排队，保证串行 */
    readonly #queues = new Map<string, Promise<void>>();
    /** 每个联系人上一次对账的时间、有没有发现缺的（只在内存里，重启后第一次同步就对一次） */
    readonly #reconciled = new Map<string, { at: number; found: boolean }>();
    readonly #latest = new Map<string, symbol>();
    readonly #relationship = new Map<string, { content?: string; fetchedAt: number; fetching?: boolean; generation: string }>();
    #entities: { names: string[]; fetchedAt?: number; generation?: string } = { names: [] };
    #entitiesVersion = 0;
    #entitiesFlight?: { version: number; promise: Promise<readonly string[]> };
    #stopped = false;
    /** rememberSelfNote 上一次用的时间戳（document_id 不重复） */
    #lastSelfNote = 0;
    /** 读路径里进度不可信、已经记过诊断的（避免每一轮都刷一行）；读成功一次就清掉 */
    readonly #unreadable = new Set<string>();

    /**
     * 读路径（召回、印象、关系概况、她今天跟别人聊过的）：进度文件不可信时这一轮不带记忆，返回 undefined。
     * 写路径照旧失败关闭（不重写坏文件、不派发，等人修复，见 readContactMemoryState / readCommonMemoryState 的 invalid: 'throw'）。
     * 以前读路径也直接抛：relationship() 是同步调用、没人接，进度文件一坏每一轮回复都会失败，她就不回消息了。
     * 诊断只记固定文字，不带文件内容或聊天正文。
     */
    #readable<T>(what: string, read: () => T): T | undefined {
        try {
            const value = read();
            this.#unreadable.delete(what);
            return value;
        } catch {
            if (!this.#unreadable.has(what)) {
                this.#unreadable.add(what);
                this.#options.log(`${what}：记忆进度不可信，这一轮不带记忆（写入仍暂停，修复进度文件后恢复）`);
            }
            return undefined;
        }
    }
    readonly #writeJobs = new Set<Promise<unknown>>();
    readonly #cancelReads = new Set<() => void>();
    readonly #written: WrittenRetainStore;
    readonly #writtenQueues = new Map<string, Promise<boolean>>();
    #writtenSourceVerifier?: ((intents: readonly WrittenSourceIntent[]) => boolean) | null;
    #checkingWrittenSources = false;
    #drain?: Promise<void>;
    /** 最近一次写入、召回的结果（控制台的状态页，ADR 0010） */
    #lastWrite?: MemoryEvent;
    #lastRecall?: MemoryEvent;
    /** 熔断（RECALL_BREAKER_*）：连续超时几次、停到什么时候（过了这个点还没清掉就是在试） */
    #recallTimeouts = 0;
    #recallPausedUntil?: number;

    constructor(options: LongTermMemoryOptions) {
        if (Boolean(options.api.submitRetain) !== Boolean(options.api.retentionStatus)) throw new Error('记忆异步派发与状态查询能力必须成对提供');
        this.#options = options;
        this.#now = options.now ?? Date.now;
        mkdirSync(options.dir, { recursive: true });
        this.#written = new WrittenRetainStore(options.dir);
        this.#derived = new DerivedState(options.dir);
        const methods: (keyof DerivedRepairApi)[] = ['repairStats', 'repairActiveOperations', 'repairModels', 'repairDocuments', 'repairModel',
            'repairConfigureModel', 'repairClearModel', 'repairRefreshModel', 'repairRefreshOperation', 'repairRestoreAutomatic'];
        if (this.#advanced() && methods.every(method => typeof options.api[method] === 'function')) {
            this.#repair = new DerivedRepair({ api: options.api as HindsightApi & DerivedRepairApi, store: this.#derived, log: options.log });
        }
    }

    /** 不再派发工作；已派发的写请求确认后仍保存进度，调用方须等 drain 后释放运行锁。 */
    stop(): Promise<void> | undefined {
        if (this.#stopped) return this.#drain;
        this.#stopped = true;
        this.#repairInputs.clear();
        const repairDrain = this.#repair?.stop();
        for (const cancel of this.#cancelReads) cancel();
        this.#cancelReads.clear();
        if (this.#writeJobs.size || repairDrain) this.#drain = Promise.allSettled([...this.#writeJobs, ...(repairDrain ? [repairDrain] : [])]).then(() => {});
        return this.#drain;
    }

    #trackWrite<T>(job: Promise<T>): Promise<T> {
        this.#writeJobs.add(job);
        const release = () => { this.#writeJobs.delete(job); };
        void job.then(release, release);
        return job;
    }

    async #mutate<T>(work: () => Promise<T>): Promise<T> {
        if (this.#stopped) throw MEMORY_STOPPED;
        // 不 race 已派发的 mutation：成功确认后的本地进度提交属于这次写任务。
        return work();
    }

    #read<T>(work: () => Promise<T>): Promise<T> {
        if (this.#stopped) return Promise.reject(MEMORY_STOPPED);
        return new Promise((resolve, reject) => {
            const cancel = () => { this.#cancelReads.delete(cancel); reject(MEMORY_STOPPED); };
            this.#cancelReads.add(cancel);
            let pending: Promise<T>;
            try { pending = work(); } catch (error) { this.#cancelReads.delete(cancel); reject(error); return; }
            void pending.then(value => {
                this.#cancelReads.delete(cancel);
                if (this.#stopped) reject(MEMORY_STOPPED); else resolve(value);
            }, error => { this.#cancelReads.delete(cancel); reject(error); });
        });
    }

    /**
     * 每一轮都要等的查询（召回、公共库实体名）：过熔断（RECALL_BREAKER_*）。
     * 原样交回 #read 的那个 promise、记账挂在旁边：调用方等待的时机和原来一样，不多一个微任务（行为基线核对事件顺序）
     */
    #query<T>(work: () => Promise<T>): Promise<T> {
        if (this.#recallPausedUntil !== undefined && this.#now() < this.#recallPausedUntil) return Promise.reject(MEMORY_PAUSED);
        const pending = this.#read(work);
        pending.then(() => this.#queryAnswered(), error => {
            if (error === MEMORY_STOPPED) return;
            if (error instanceof HindsightError && error.timedOut) this.#queryTimedOut();
            else this.#queryAnswered();
        });
        return pending;
    }

    #queryAnswered(): void {
        this.#recallTimeouts = 0;
        if (this.#recallPausedUntil === undefined) return;
        this.#recallPausedUntil = undefined;
        this.#options.log('记忆服务有回应了，接着查记忆');
    }

    #queryTimedOut(): void {
        const now = this.#now();
        // 停着的时候之前发出去的查询陆续超时：不重复算
        if (this.#recallPausedUntil !== undefined && now < this.#recallPausedUntil) return;
        const trying = this.#recallPausedUntil !== undefined;
        if (!trying && ++this.#recallTimeouts < RECALL_BREAKER_TIMEOUTS) return;
        this.#recallPausedUntil = now + RECALL_BREAKER_MS;
        this.#options.log(trying
            ? `记忆服务还是超时，再停 ${RECALL_BREAKER_MS / 60_000} 分钟不查`
            : `记忆服务连续 ${RECALL_BREAKER_TIMEOUTS} 次超时，${RECALL_BREAKER_MS / 60_000} 分钟内不查记忆（这几轮不带记忆）`);
    }

    #invalidateEntities(): void {
        this.#entitiesVersion++;
        this.#entities.fetchedAt = undefined;
    }

    #advanced(): boolean { return Boolean(this.#options.api.submitRetain && this.#options.api.retentionStatus); }

    #derivedSnapshot(bankId: string): DerivedSnapshot | undefined {
        try { return this.#derived.snapshot(bankId); }
        catch {
            if (!this.#derivedErrors.has(bankId)) { this.#derivedErrors.add(bankId); this.#options.log('记忆派生状态无法安全核对；本次不读取相关输出，原状态保留'); }
            return undefined;
        }
    }

    #modelsAllowed(bankId: string, generation?: string): boolean {
        const snapshot = this.#derivedSnapshot(bankId);
        if (this.#writtenBlocked(bankId)) return false;
        return Boolean(snapshot && !snapshot.dirty && (generation === undefined || snapshot.generation === generation));
    }

    #writtenBlocked(bankId: string): boolean {
        if (bankId !== this.commonBankId()) return false;
        let intents: WrittenSourceIntent[];
        try {
            const state = this.#written.guardState(bankId);
            if (this.#writtenSourceVerifier === null) return state.blockedDocuments.length > 0 || state.intents.length > 0;
            if (this.#writtenSourceVerifier === undefined) return state.blockedDocuments.length > 0;
            intents = state.intents;
        } catch { return true; }
        if (this.#checkingWrittenSources) return true;
        this.#checkingWrittenSources = true;
        try { if (this.#writtenSourceVerifier(intents) !== true) return true; }
        catch { return true; }
        finally { this.#checkingWrittenSources = false; }
        try { return this.#written.blockedDocuments(bankId).length > 0; }
        catch { return true; }
    }

    /** The owning host supplies a synchronous local-only check; unknown sources never authorize a public read. */
    setWrittenSourceVerifier(verifier: ((intents: readonly WrittenSourceIntent[]) => boolean) | null): void {
        if (verifier !== null && typeof verifier !== 'function') throw new Error('日记来源核验接口无效');
        this.#writtenSourceVerifier = verifier;
        this.#invalidateEntities();
    }

    /** Public written sources have no reliable QQ owner. Keep a separate monotonic bank guard. */
    noteWrittenSourceChanged(documentId: string): void {
        try { this.#written.markSourceChanged(this.commonBankId(), documentId); }
        finally { this.#invalidateEntities(); }
    }

    #markDocuments(contact: MemoryContact, ids?: readonly string[], eventKey?: string): void {
        const before = this.#derivedSnapshot(this.bankId(contact))?.generation;
        const marks = [{ bankId: this.bankId(contact), qq: contact.qq, tier: contact.tier, eventKey, ...(ids === undefined ? {} : { documents: ids }) }];
        if (this.#options.common && knowsPeople(contact.tier)) {
            marks.push({ bankId: this.commonBankId(), qq: contact.qq, tier: contact.tier, eventKey, ...(ids === undefined ? {} : { documents: ids.map(id => `${this.#hash(contact)}:${id}`) }) });
        }
        try { this.#derived.markMany(marks); }
        catch { throw new Error('记忆派生修订观察未确认；保留屏障，不读取旧输出'); }
        finally { if (before !== this.#derivedSnapshot(this.bankId(contact))?.generation) { this.#invalidateContactModels(contact); this.#invalidateEntities(); } }
    }

    #facts(history: StoredMessage[], at: number): StoredMessage[] {
        if (!Number.isFinite(at)) throw new RangeError('记忆事实时间无效');
        // Validate the complete source even when a row is not visible yet.
        splitEpisodes(history);
        return history.filter(message => Date.parse(message.time) <= at);
    }

    #factEpisodes(contact: MemoryContact, history: StoredMessage[], at: number): Episode[] {
        if (!Number.isFinite(at)) throw new RangeError('记忆事实时间无效');
        const visible = this.#facts(history, at), state = this.#load(contact);
        const anchors = new Map<number, string[]>();
        const anchor = (id: string, time?: string) => {
            const stamp = time === undefined ? Number(id.slice(3)) : Date.parse(time);
            if (Number.isFinite(stamp)) anchors.set(stamp, [...anchors.get(stamp) ?? [], id]);
        };
        for (const [id] of [...Object.entries(state.retained), ...Object.entries(state.common ?? {})]) {
            const time = state.retainedSourceTimes?.[id]?.[0] ?? state.commonSourceTimes?.[id]?.[0];
            anchor(id, time);
        }
        for (const pending of [state.pendingOwn, state.pendingCommon]) for (const [id, item] of Object.entries(pending ?? {})) anchor(id, item.sourceTimes?.[0]);
        return splitEpisodes(visible).map(source => {
            let prior: string | undefined;
            for (const message of source.messages) { prior = anchors.get(Date.parse(message.time))?.[0]; if (prior !== undefined) break; }
            return { ...source, id: prior ?? source.id };
        });
    }

    #temporalConflicts(contact: MemoryContact, names: MacroNames | undefined, raw: StoredMessage[], visible: StoredMessage[], at: number): Set<string> {
        const state = this.#load(contact), original = new Map(splitEpisodes(raw).map(episode => [episode.id, episode])), groups = this.#factEpisodes(contact, raw, at), facts = new Map(groups.map(episode => [episode.id, episode]));
        const blocked = new Set<string>();
        const seen = new Set<string>();
        for (const episode of groups) { if (seen.has(episode.id)) blocked.add(episode.id); seen.add(episode.id); }
        const check = (id: string, count: number, digest?: string, sourceTimes?: string[]) => {
            const current = facts.get(id);
            if (current && current.messages.length < count) { blocked.add(id); return; }
            if (sourceTimes && sourceTimes.length === count) {
                if (sourceTimes.some(time => Date.parse(time) > at) || !current || current.messages.length < count) blocked.add(id);
                return;
            }
            if (names && digest && current && count <= current.messages.length && episodeDigest(current, names, count) === digest) return;
            if (original.get(id)?.messages.slice(0, count).some(message => Date.parse(message.time) > at)) blocked.add(id);
        };
        for (const [id, count] of Object.entries(state.retained)) check(id, count, state.retainedDigests?.[id], state.retainedSourceTimes?.[id]);
        for (const [id, count] of Object.entries(state.common ?? {})) check(id, count, state.commonDigests?.[id] ?? state.commonSkipped?.[id], state.commonSourceTimes?.[id]);
        for (const pending of [state.pendingOwn, state.pendingCommon]) for (const [id, item] of Object.entries(pending ?? {})) check(id, item.count, item.digest, item.sourceTimes);
        return blocked;
    }

    #markTemporal(contact: MemoryContact, ids: Set<string>): void {
        for (const id of ids) {
            const snapshot = this.#derivedSnapshot(this.bankId(contact));
            if (snapshot?.dirty && (snapshot.documents.includes(id) || snapshot.owners.some(owner => owner.allDocuments))) continue;
            // A second clock rollback after a verified repair is a new visibility observation.
            this.#markDocuments(contact, [id], `temporal:${repairFingerprint([this.#key(contact), id, snapshot?.generation])}`);
        }
    }

    #markRecalls(contact: MemoryContact, history: StoredMessage[], episodes = splitEpisodes(history)): void {
        for (const episode of episodes) {
            const withdrawn = episode.messages.filter(message => message.recalled === true).map(({ role, time, messageId, messageSeq, sourceTime }) => ({ role, time, messageId, messageSeq, sourceTime }));
            if (withdrawn.length) this.#markDocuments(contact, [episode.id], `recall:${repairFingerprint([this.#key(contact), episode.id, withdrawn])}`);
        }
    }

    /** 接受撤回后同步建立读屏障；未知视图仅扩大该来源owner，不扩大其他来源的原始文档。 */
    noteRecall(contact: MemoryContact, snapshot?: StoredMessage[]): void {
        if (this.#stopped) return;
        const input = this.#repairInputs.get(this.#key(contact));
        if (snapshot === undefined) this.#repairInputs.delete(this.#key(contact));
        else if (input) this.#repairInputs.set(this.#key(contact), { ...input, history: structuredClone(snapshot), at: this.#now() });
        const at = this.#now(), visible = snapshot === undefined ? undefined : this.#facts(snapshot, at);
        if (snapshot && visible) this.#markTemporal(contact, this.#temporalConflicts(contact, input?.names, snapshot, visible, at));
        const episodes = snapshot === undefined ? undefined : this.#factEpisodes(contact, snapshot, at);
        const ids = episodes === undefined ? undefined : episodes.filter(episode => episode.messages.some(message => message.recalled)).map(episode => episode.id);
        if (ids === undefined || ids.length) {
            // 即使屏障写失败，已经接受的撤回也不能让旧任务继续派发原文。
            this.#latest.set(this.#key(contact), Symbol('recall observed'));
            if (snapshot === undefined) this.#markDocuments(contact, undefined, `unknown:${this.#key(contact)}`);
            else this.#markRecalls(contact, visible!, episodes);
        }
    }

    #observeRevisions(contact: MemoryContact, names: MacroNames, history: StoredMessage[], temporal: Set<string> = new Set(), episodes = splitEpisodes(history)): void {
        this.#markRecalls(contact, history, episodes);
        const state = this.#load(contact);
        const changed = episodes.filter(episode => {
            if (temporal.has(episode.id)) return false;
            const different = (counts: Record<string, number> = {}, digests: Record<string, string> = {}) => counts[episode.id] !== undefined
                && (counts[episode.id]! > episode.messages.length || digests[episode.id] !== undefined && contentRevision(episode, names, counts, digests));
            return different(state.retained, state.retainedDigests) || different(state.common, state.commonDigests)
                || [state.pendingOwn?.[episode.id], state.pendingCommon?.[episode.id]].some(pending => pending && (pending.count > episode.messages.length || pending.digest !== episodeDigest(episode, names, pending.count)));
        });
        for (const episode of changed) this.#markDocuments(contact, [episode.id], `revision:${repairFingerprint([this.#key(contact), episode.id, episodeDigest(episode, names)])}`);
    }

    #filterDerived(bankId: string, results: RecallResult[], snapshot = this.#derivedSnapshot(bankId), writtenBlocked?: boolean): RecallResult[] {
        if (!snapshot) return [];
        // A relationship-model receipt proves that model, not the removal of
        // every historical consolidation observation. Repaired banks continue
        // using their verified raw episode facts until that separate protocol
        // has independent evidence. Unaffected banks retain ordinary recall.
        if (!snapshot.dirty && !(writtenBlocked ?? this.#writtenBlocked(bankId))) return snapshot.allOwners.length
            ? results.filter(result => (result.type === 'world' || result.type === 'experience') && Boolean(result.document_id && /^ep--?\d+$/.test(result.document_id)))
            : results;
        const blocked = new Set(snapshot.documents), common = bankId === this.commonBankId();
        return results.filter(result => {
            if (result.type !== 'world' && result.type !== 'experience' || !result.document_id || blocked.has(result.document_id)) return false;
            if (common) {
                const match = /^([a-f0-9]{16}):ep--?\d+$/.exec(result.document_id);
                return Boolean(match && !snapshot.owners.some(owner => owner.allDocuments && this.#hash(owner) === match[1]));
            }
            return /^ep--?\d+$/.test(result.document_id) && !snapshot.owners.some(owner => owner.allDocuments);
        });
    }

    #formatDerived(bankId: string, results: RecallResult[], options: Parameters<typeof formatRecalled>[1]): string | undefined {
        const snapshot = this.#derivedSnapshot(bankId);
        if (!snapshot) return undefined;
        const writtenBlocked = this.#writtenBlocked(bankId);
        const text = formatRecalled(this.#filterDerived(bankId, results, snapshot, writtenBlocked), options);
        // Formatting hooks can change source permissions after the first filter.
        // A newly blocked public source invalidates the already-rendered mixture.
        if (!writtenBlocked && this.#writtenBlocked(bankId)) return undefined;
        return this.#derivedSnapshot(bankId)?.generation === snapshot.generation ? text : undefined;
    }

    #invalidateContactModels(contact: MemoryContact): void {
        this.#relationship.delete(this.#key(contact));
        this.#relationship.delete(`person:${this.#key(contact)}`);
    }

    #confirmPending(contact: MemoryContact, state: ContactMemoryState, field: 'pendingOwn' | 'pendingCommon', id: string, pending: PendingRetain): void {
        if (field === 'pendingOwn') { state.retained[id] = pending.count; (state.retainedDigests ??= {})[id] = pending.digest; }
        else { (state.common ??= {})[id] = pending.count; (state.commonDigests ??= {})[id] = pending.digest; if (state.commonSkipped) delete state.commonSkipped[id]; this.#invalidateEntities(); }
        delete state[field]![id];
        const sourceField = field === 'pendingOwn' ? 'retainedSourceTimes' : 'commonSourceTimes';
        if (pending.sourceTimes) (state[sourceField] ??= {})[id] = [...pending.sourceTimes];
        else if (state[sourceField]) delete state[sourceField]![id];
        if (pending.revision) this.#invalidateContactModels(contact);
        this.#save(contact, state);
        if (pending.sourceTimes?.some(time => Date.parse(time) > this.#now())) this.#markTemporal(contact, new Set([id]));
    }

    async #reconcilePending(contact: MemoryContact, names: MacroNames, state: ContactMemoryState, episodes: Episode[], current: () => boolean): Promise<boolean> {
        if (!this.#advanced()) {
            if (Object.keys(state.pendingOwn ?? {}).length || Object.keys(state.pendingCommon ?? {}).length) throw new Error('记忆尚有未确认异步派发；当前服务缺少核对能力，保留协议状态');
            return true;
        }
        for (const field of ['pendingOwn', 'pendingCommon'] as const) for (const [id, pending] of Object.entries(state[field] ?? {})) {
            if (!current()) return false;
            let status = await this.#read(() => this.#options.api.retentionStatus!(pending.bankId, pending.operationId));
            if (status === 'not_found') {
                const episode = episodes.find(episode => episode.id === id);
                const times = new Map<string, number>();
                for (const time of pending.sourceTimes ?? []) times.set(time, (times.get(time) ?? 0) + 1);
                const original = pending.sourceTimes ? episode?.messages.filter(message => {
                    const left = times.get(message.time) ?? 0; if (!left) return false; times.set(message.time, left - 1); return true;
                }) : episode?.messages.slice(0, pending.count);
                const unchanged = episode && original?.length === pending.count && episodeDigest({ ...episode, messages: original }, names) === pending.digest
                    && (field === 'pendingOwn' || !episode.messages.some(message => message.role === 'user' && detectCrisis(message.content)));
                if (!unchanged) throw new Error('记忆旧派发结果未知且来源已变；不重发旧正文，保留核对屏障');
                if (!current()) return false;
                await this.#mutate(() => this.#options.api.submitRetain!(pending.bankId, structuredClone(pending.item), pending.operationId));
                if (this.#stopped) return false;
                status = await this.#read(() => this.#options.api.retentionStatus!(pending.bankId, pending.operationId));
            }
            if (status === 'completed') this.#confirmPending(contact, state, field, id, pending);
            else if (status === 'failed' || status === 'cancelled') throw new Error('记忆异步派发未确认全部工作完成；保留核对屏障，不自动重放');
            else return false;
        }
        return current();
    }

    async #submitEpisode(contact: MemoryContact, state: ContactMemoryState, field: 'pendingOwn' | 'pendingCommon', episode: Episode,
        digest: string, bankId: string, item: MemoryItem, current: () => boolean, revision: boolean): Promise<boolean> {
        if (!current()) return false;
        if (!this.#advanced()) { await this.#mutate(() => this.#options.api.retain(bankId, item)); return true; }
        const pending: PendingRetain = { operationId: randomUUID(), bankId, digest, count: episode.messages.length, item: structuredClone(item), requestHash: requestHash(item), revision,
            sourceTimes: episode.messages.map(message => message.time) };
        (state[field] ??= {})[episode.id] = pending;
        this.#save(contact, state); // 不可变意图确认落盘后才派发；失败不发请求。
        if (!current()) return false;
        await this.#mutate(() => this.#options.api.submitRetain!(bankId, structuredClone(pending.item), pending.operationId));
        if (this.#stopped) return false;
        const status = await this.#read(() => this.#options.api.retentionStatus!(bankId, pending.operationId));
        if (status !== 'completed') {
            if (status === 'failed' || status === 'cancelled') throw new Error('记忆异步派发未确认全部工作完成；保留核对屏障，不自动重放');
            return false;
        }
        // 与实际摘要在调用方同一次发布；发布失败时磁盘仍留原意图供重启核对。
        delete state[field]![episode.id];
        return true;
    }

    /** 这次启动以来最近一次写入、召回的结果；还没发生过就没有 */
    status(): { lastWrite?: MemoryEvent; lastRecall?: MemoryEvent } {
        return { lastWrite: this.#lastWrite, lastRecall: this.#lastRecall };
    }

    bankId(contact: MemoryContact): string {
        return `${this.#options.bankPrefix}-${this.#hash(contact)}`;
    }

    canRecallContactMemory(owner: MemoryContact, listener: MemoryContact): boolean {
        return owner.qq === listener.qq && owner.tier === listener.tier;
    }

    get recallBudgetMs(): number { return this.#options.recallTimeoutMs; }

    /** 公共记忆库的 bank（ADR 0016）；没开也照样算出来（模拟器跑完要删） */
    commonBankId(): string {
        return `${this.#options.bankPrefix}-common`;
    }

    /** 日记/总结的输入和派发前守卫；不把已派发retain的真实ACK改判成未发。 */
    derivedAvailable(): boolean {
        return !this.#stopped && Boolean(this.#options.common) && this.#modelsAllowed(this.commonBankId());
    }

    /** 把还没写入的片段写进 Hindsight；同一联系人排队执行，返回这一次排进去的任务 */
    sync(contact: MemoryContact, names: MacroNames, history: StoredMessage[]): Promise<void> {
        if (this.#stopped) return Promise.resolve();
        // Queue ownership begins now: later history edits must not change the
        // evidence that this particular task was asked to retain.
        contact = { ...contact };
        names = { ...names };
        history = structuredClone(history);
        const at = this.#now(), raw = history;
        const key = this.#key(contact);
        const revision = Symbol('sync revision');
        this.#latest.set(key, revision);
        const current = () => !this.#stopped && this.#latest.get(key) === revision && history.every(message => Date.parse(message.time) <= this.#now());
        let temporal: Set<string>;
        let episodes: Episode[];
        try {
            history = this.#facts(raw, at);
            episodes = this.#factEpisodes(contact, raw, at);
            temporal = this.#temporalConflicts(contact, names, raw, history, at);
            this.#markTemporal(contact, temporal);
            this.#observeRevisions(contact, names, history, temporal, episodes);
        }
        catch {
            this.#lastWrite = { at: this.#now(), ok: false, operation: 'write', source: 'contact-sync', error: '记忆修订观察未确认；未派发' };
            this.#options.log('记忆修订观察未确认；保留状态，本轮未派发');
            if (!this.#queues.has(key) && this.#latest.get(key) === revision) this.#latest.delete(key);
            return Promise.resolve();
        }
        if (this.#repair && this.#derivedSnapshot(this.bankId(contact))?.dirty) this.#repairInputs.set(key, { contact, names, history: raw, at });
        const previous = this.#queues.get(key) ?? Promise.resolve();
        const next = previous.then(async () => {
            if (!current()) return;
            try {
                if (temporal.size) {
                    // Preserve confirmed/immutable progress; a shorter time view is not a deletion.
                    await this.#reconcilePending(contact, names, this.#load(contact), episodes, current);
                    return;
                }
                const snapshot = this.#derivedSnapshot(this.bankId(contact));
                // Once source evidence is frozen, ordinary appends remain local until
                // this repair has a verified receipt. A new pollution generation
                // invalidates the old lease and must first publish its new sources.
                if (!snapshot?.dirty || !snapshot.repair || snapshot.repair.lease.generation !== snapshot.generation) await this.#sync(contact, names, history, current, episodes);
            } finally { if (!this.#stopped) await this.#repairContact(contact); }
        }).catch(error => {
            if (error === MEMORY_STOPPED) return;
            const message = error instanceof Error ? error.message : String(error);
            this.#lastWrite = { at: this.#now(), ok: false, error: message, operation: 'write', source: 'contact-sync' };
            this.#options.log(`[${contact.qq}] 记忆写入失败：${message}`);
        });
        this.#queues.set(key, next);
        const release = () => { if (this.#queues.get(key) === next) { this.#queues.delete(key); this.#latest.delete(key); } };
        void next.then(release, release);
        return this.#trackWrite(next);
    }

    #repairCandidate(contact: MemoryContact): RepairCandidate | undefined {
        const input = this.#repairInputs.get(this.#key(contact));
        const snapshot = this.#derivedSnapshot(this.bankId(contact));
        if (!input || !snapshot?.dirty || snapshot.owners.length !== 1 || snapshot.owners[0]!.allDocuments
            || snapshot.owners[0]!.qq !== contact.qq || snapshot.owners[0]!.tier !== contact.tier) return undefined;
        const state = this.#load(contact);
        if (!state.relationshipModel || Object.keys(state.pendingOwn ?? {}).length) return undefined;
        const at = Math.min(input.at, this.#now()), visible = this.#facts(input.history, at);
        if (this.#temporalConflicts(contact, input.names, input.history, visible, at).size) return undefined;
        const episodes = new Map(this.#factEpisodes(contact, input.history, at).map(episode => [episode.id, episode]));
        const sourceManifest: RepairCandidate['sourceManifest'][number][] = [];
        for (const [documentId, count] of Object.entries(state.retained)) {
            const episode = episodes.get(documentId), digest = state.retainedDigests?.[documentId];
            if (!episode || !/^ep--?\d+$/.test(documentId) || count < 1 || count > episode.messages.length || !digest
                || digest !== episodeDigest(episode, input.names, count)) return undefined;
            sourceManifest.push({ documentId, count, episodeDigest: digest,
                contentHash: repairDocumentContentHash(episodeTranscript({ ...episode, messages: episode.messages.slice(0, count) }, input.names)) });
        }
        if (!sourceManifest.length || snapshot.documents.some(id => !sourceManifest.some(source => source.documentId === id))) return undefined;
        const sourceManifestHash = repairSourceManifestHash(sourceManifest);
        return { bankId: state.bankId, owner: { qq: contact.qq, tier: contact.tier }, generation: snapshot.generation,
            eventSetHash: snapshot.eventSetHash, sourceManifest, sourceManifestHash,
            progressHash: repairFingerprint({ bankId: state.bankId, sourceManifestHash }),
            modelIdentityHash: repairModelIdentityHash(RELATIONSHIP_MODEL),
            expectedAutomatic: RELATIONSHIP_MODEL.trigger.refresh_after_consolidation, expectedCadence: RELATIONSHIP_MODEL.trigger.min_refresh_interval_seconds };
    }

    async #repairContact(contact: MemoryContact): Promise<void> {
        if (!this.#repair || this.#stopped) return;
        const candidate = this.#repairCandidate(contact);
        if (!candidate) return;
        const current = () => {
            if (this.#stopped) return false;
            const fresh = this.#repairCandidate(contact);
            return Boolean(fresh && fresh.generation === candidate.generation && fresh.eventSetHash === candidate.eventSetHash
                && fresh.sourceManifestHash === candidate.sourceManifestHash && fresh.progressHash === candidate.progressHash);
        };
        if (await this.#repair.step(candidate, current) === 'repaired') {
            this.#invalidateContactModels(contact);
            this.#repairInputs.delete(this.#key(contact));
        }
    }

    async #sync(contact: MemoryContact, names: MacroNames, history: StoredMessage[], current: () => boolean, episodes = splitEpisodes(history)): Promise<void> {
        const state = this.#load(contact);
        if (episodes.some(episode => contentRevision(episode, names, state.retained, state.retainedDigests)
            || contentRevision(episode, names, state.common, { ...state.commonDigests, ...state.commonSkipped })
            || [state.pendingOwn?.[episode.id], state.pendingCommon?.[episode.id]].some(pending => pending && (pending.count > episode.messages.length || pending.digest !== episodeDigest(episode, names, pending.count))))) this.#invalidateContactModels(contact);
        if (!(await this.#reconcilePending(contact, names, state, episodes, current))) return;
        const due = (written: Record<string, number> = {}, digests: Record<string, string> = {}) => episodes.filter(episode => {
            const done = written[episode.id] ?? 0;
            if (contentRevision(episode, names, written, digests)) return true;
            if (done === episode.messages.length) return false;
            const closed = this.#now() - episode.end.getTime() >= EPISODE_GAP_MS;
            return closed || episode.messages.length - done >= OPEN_EPISODE_STEP;
        });
        if (this.#options.reconcile) await this.#reconcile(contact, state, episodes);
        const pending = due(state.retained, state.retainedDigests);
        if (pending.length) await this.#retainOwn(contact, names, state, pending, current);
        if (Object.keys(state.pendingOwn ?? {}).length) return;
        if (!current()) return;
        if (!this.#options.common || !knowsPeople(contact.tier)) return;
        // 危机相关的片段不写进公共记忆库（ADR 0068 决策 8）：私人库保留事实本身，公共库不留
        const common: Episode[] = [];
        const commonDue = new Set(due(state.common, { ...state.commonDigests, ...state.commonSkipped }));
        for (const episode of episodes) {
            if (!current()) return;
            const sensitive = episode.messages.some(message => message.role === 'user' && detectCrisis(message.content));
            // 新增不足 OPEN_STEP 的危机内容也不能让先前公开的旧片段继续留在公共库。
            if (!commonDue.has(episode) && !(sensitive && state.common?.[episode.id] !== undefined
                && state.commonSkipped?.[episode.id] !== episodeDigest(episode, names))) continue;
            if (sensitive) {
                const digest = episodeDigest(episode, names);
                const mayHavePublicDocument = state.commonDigests?.[episode.id] !== undefined
                    || state.common?.[episode.id] !== undefined && state.commonSkipped?.[episode.id] === undefined;
                if (mayHavePublicDocument) {
                    const remove = this.#options.api.deleteDocument;
                    if (!remove) throw new Error('公共记忆旧文档删除能力不可用；未确认清理，不发布安全跳过进度');
                    try { await this.#mutate(() => remove.call(this.#options.api, this.commonBankId(), `${this.#hash(contact)}:${episode.id}`)); }
                    catch (error) { if ((error as { status?: number })?.status !== 404) throw error; }
                    this.#invalidateEntities();
                    this.#invalidateContactModels(contact);
                }
                (state.common ??= {})[episode.id] = episode.messages.length;
                (state.commonSkipped ??= {})[episode.id] = digest;
                (state.commonSourceTimes ??= {})[episode.id] = episode.messages.map(message => message.time);
                if (state.commonDigests) delete state.commonDigests[episode.id];
                this.#save(contact, state);
            } else common.push(episode);
        }
        if (!current()) return;
        try {
            // 印象（ADR 0017）不等新片段：聊天早就都写进公共库的人（10-06 的鸽鸽），不然一直建不起来
            const bankId = await this.#ensureCommonBank(names.char);
            if (!current()) return;
            await this.#ensurePersonModel(contact, names, state, bankId);
            if (common.length) await this.#retainCommon(contact, names, state, common, bankId, current);
        } catch (error) {
            if (error === MEMORY_STOPPED) return;
            const message = error instanceof Error ? error.message : String(error);
            this.#lastWrite = { at: this.#now(), ok: false, error: message, operation: 'write', source: 'qq-common' };
            this.#options.log(`[${contact.qq}] 记忆（公共）写入失败：${message}`);
        }
    }

    /** 写进公共记忆库：document_id 带上是谁的（哈希，不带 QQ 号），原文开头写和谁的私聊 */
    async #retainCommon(contact: MemoryContact, names: MacroNames, state: ContactMemoryState, episodes: Episode[], bankId: string, current: () => boolean): Promise<void> {
        for (const episode of episodes) {
            if (!current()) return;
            const digest = episodeDigest(episode, names);
            const revision = contentRevision(episode, names, state.common, { ...state.commonDigests, ...state.commonSkipped });
            if (!(await this.#submitEpisode(contact, state, 'pendingCommon', episode, digest, bankId, {
                content: `和${names.user}的私聊\n${episodeTranscript(episode, names)}`,
                timestamp: localIso(episode.start),
                context: `QQ 私聊：${names.char}（AI 扮演）和${names.user}`,
                document_id: `${this.#hash(contact)}:${episode.id}`,
                tags: TAGS,
                metadata: { source: 'qq', episode: episode.id, messages: String(episode.messages.length) },
                entities: [{ text: names.user, type: 'PERSON' }, { text: names.char, type: 'PERSON' }],
            }, current, revision))) return;
            (state.common ??= {})[episode.id] = episode.messages.length;
            (state.commonAt ??= {})[episode.id] = this.#now();
            (state.commonDigests ??= {})[episode.id] = digest;
            (state.commonSourceTimes ??= {})[episode.id] = episode.messages.map(message => message.time);
            if (state.commonSkipped) delete state.commonSkipped[episode.id];
            if (revision) this.#invalidateContactModels(contact);
            this.#save(contact, state);
            if (episode.messages.some(message => Date.parse(message.time) > this.#now())) this.#markTemporal(contact, new Set([episode.id]));
            this.#lastWrite = { at: this.#now(), ok: true, operation: 'write', source: 'qq-common-episode', items: episode.messages.length, fingerprint: evidenceFingerprint(episode.id) };
            this.#options.log(`[${contact.qq}] 记忆（公共）：片段 ${episode.id}（${episode.messages.length} 条）已提交给 Hindsight`);
            // 新片段可能带来新的人和事，下一轮重读实体名
            this.#invalidateEntities();
        }
    }

    /**
     * 她的日记（ADR 0017）写进公共库：document_id 是 diary:<日期>（同一天再写是覆盖），标签多一个 diary。
     * 成功返回 true；失败记日志、返回 false（下次再写）
     */
    async retainDiary(date: string, day: Date, text: string, char: string, options: WrittenRetainOptions = {}): Promise<boolean> {
        return this.#queueWritten(`${DIARY_PREFIX}${date}`, () => this.#retainWritten(`${DIARY_PREFIX}${date}`, day, `${char}的日记（${date}）`, text, char, 'diary', `她的日记：${date}`, options));
    }

    /**
     * 周记、阶段总结（ADR 0018 决策 3）写进公共库：document_id 是 week:<周一>、phase:<假期名>:<最后一天>，标签多一个 week / phase，
     * 时间写最后那天晚上。title 是正文前面那一行（「林梦瑶的周记（10月5日–10月11日）」）
     */
    async retainSummary(documentId: string, lastDay: Date, title: string, text: string, char: string, tag: 'week' | 'phase', options: WrittenRetainOptions = {}): Promise<boolean> {
        return this.#queueWritten(documentId, () => this.#retainWritten(documentId, lastDay, title, text, char, tag, `她的${tag === 'week' ? '周记' : '阶段总结'}：${documentId}`, options));
    }

    #queueWritten(documentId: string, work: () => Promise<boolean>): Promise<boolean> {
        if (this.#stopped) return Promise.resolve(false);
        const key = JSON.stringify([this.commonBankId(), documentId]);
        const previous = this.#writtenQueues.get(key) ?? Promise.resolve(false);
        const task = previous.catch(() => false).then(work);
        this.#writtenQueues.set(key, task);
        void task.finally(() => { if (this.#writtenQueues.get(key) === task) this.#writtenQueues.delete(key); }).catch(() => {});
        return this.#trackWrite(task);
    }

    async #writtenStatus(operation: WrittenOperation): Promise<string> {
        if (operation.phase === 'completed') return 'completed';
        const status = await this.#read(() => this.#options.api.retentionStatus!(operation.bankId, operation.operationId));
        if (status === 'completed') this.#written.phase(operation.operationId, 'completed');
        return status;
    }

    /** 她自己写的东西存进公共库；成功返回 true，失败记日志、返回 false（下次再写） */
    async #retainWritten(documentId: string, day: Date, title: string, text: string, char: string, tag: string, what: string, options: WrittenRetainOptions): Promise<boolean> {
        if (this.#stopped || !this.#options.common) return false;
        try {
            const bankId = this.commonBankId();
            const item: MemoryItem = {
                content: `${title}\n${text}`,
                // 日记是睡前写的：时间写那天晚上
                timestamp: localIso(localDate(day.getFullYear(), day.getMonth(), day.getDate(), 22)),
                context: `${char}自己写的${tag === 'diary' ? '日记' : tag === 'week' ? '周记' : '阶段总结'}`,
                document_id: documentId,
                tags: [...TAGS, tag],
                metadata: { source: tag, ...(tag === 'diary' ? { date: documentId.slice(DIARY_PREFIX.length) } : { id: documentId }) },
                entities: [{ text: char, type: 'PERSON' }],
            };
            const requestHash = writtenRequestHash(item);
            const canSubmit = async (signal?: AbortSignal): Promise<boolean> => {
                if (signal?.aborted || options.allowSubmit === false || !this.derivedAvailable()) return false;
                if (options.canSubmit) {
                    const controller = new AbortController();
                    let rejectAbort!: (error: unknown) => void;
                    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
                    const cancel = () => { controller.abort(); rejectAbort(MEMORY_STOPPED); };
                    this.#cancelReads.add(cancel); signal?.addEventListener('abort', cancel, { once: true });
                    try {
                        if (signal?.aborted || this.#stopped) return false;
                        const allowed = await this.#read(() => Promise.race([Promise.resolve(options.canSubmit!(controller.signal)), aborted]));
                        if (allowed !== true || controller.signal.aborted) return false;
                    } finally { this.#cancelReads.delete(cancel); signal?.removeEventListener('abort', cancel); }
                }
                return !signal?.aborted && this.derivedAvailable();
            };
            let current = this.#written.current(bankId, documentId);
            if (this.#advanced()) {
                let operation = options.operationId ? this.#written.operation(options.operationId) : current;
                if (operation && (operation.bankId !== bankId || operation.documentId !== documentId || operation.requestHash !== requestHash)) {
                    if (options.operationId) return false;
                    operation = undefined;
                }
                if (!operation && current?.phase !== 'completed' && current) {
                    // Observe the old version; never return its ACK as success for this body.
                    if (await this.#writtenStatus(current) !== 'completed') return false;
                    current = this.#written.current(bankId, documentId);
                }
                if (!operation) {
                    if (!await canSubmit()) return false;
                    operation = this.#written.prepare(bankId, item, options.operationId);
                }
                let status = await this.#writtenStatus(operation);
                if (status !== 'completed') {
                    if (status !== 'not_found' || !await canSubmit()) return false;
                    await this.#ensureCommonBank(char);
                    if (!await canSubmit()) return false;
                    this.#written.phase(operation.operationId, 'dispatched');
                    await this.#mutate(() => this.#options.api.submitRetain!(bankId, structuredClone(operation.item), operation.operationId, { canSubmit }));
                    if (this.#stopped) return false;
                    status = await this.#writtenStatus(operation);
                    if (status !== 'completed') return false;
                }
            } else {
                // A capability downgrade must not turn an unresolved advanced RPC into a new legacy write.
                if (current && current.phase !== 'completed' || !await canSubmit()) return false;
                await this.#ensureCommonBank(char);
                if (!await canSubmit()) return false;
                await this.#mutate(() => this.#options.api.retain(bankId, item));
            }
            this.#lastWrite = { at: this.#now(), ok: true, operation: 'write', source: tag, items: 1, fingerprint: evidenceFingerprint(documentId) };
            this.#invalidateEntities();
            return true;
        } catch (error) {
            if (error === MEMORY_STOPPED) return false;
            // Keep the old fixed status diagnostic without echoing arbitrary
            // provider/parser messages or submitted diary text.
            const message = error instanceof Error && /^Hindsight 返回 [1-5]\d{2}$/.test(error.message)
                ? error.message : '提交结果或协议状态未确认';
            this.#lastWrite = { at: this.#now(), ok: false, operation: 'write', source: tag, error: message, fingerprint: evidenceFingerprint(documentId) };
            this.#options.log(`${what} 写进公共记忆失败，下次再写：${message}`);
            return false;
        }
    }

    /**
     * 读回以前写的日记正文（ADR 0018：写周记要用，本地以前没存原文）。没有这篇、没开公共库、接口没有这个方法都是 undefined；连不上抛错
     */
    async readDiary(date: string): Promise<string | undefined> {
        const get = this.#options.api.getDocument;
        if (this.#stopped || !this.#options.common || !get) return undefined;
        const snapshot = this.#derivedSnapshot(this.commonBankId());
        if (!snapshot || snapshot.dirty || !this.#modelsAllowed(this.commonBankId())) return undefined;
        const generation = snapshot.generation;
        let document;
        try { document = await this.#read(() => get.call(this.#options.api, this.commonBankId(), `${DIARY_PREFIX}${date}`, this.#options.recallTimeoutMs)); }
        catch (error) { if (error === MEMORY_STOPPED) return undefined; throw error; }
        if (this.#stopped || !this.#modelsAllowed(this.commonBankId(), generation)) return undefined;
        const text = document?.original_text;
        // 正文前面有一行「林梦瑶的日记（日期）」
        return text ? text.slice(text.indexOf('\n') + 1).trim() || undefined : undefined;
    }

    /** 公共库里「她眼中的他」：没有就建，设定变了（称呼改了）就改设定、刷新一次 */
    async #ensurePersonModel(contact: MemoryContact, names: MacroNames, state: ContactMemoryState, bankId: string): Promise<void> {
        const model = personModel(this.#personModelId(contact), names.user, names.char);
        const version = createHash('sha256').update(JSON.stringify(model)).digest('hex').slice(0, 12);
        if (state.personModel === version) return;
        if (!(await this.#read(() => this.#options.api.getMentalModel(bankId, model.id)))) {
            await this.#mutate(() => this.#options.api.createMentalModel(bankId, model));
        } else {
            await this.#mutate(() => this.#options.api.updateMentalModel(bankId, model.id, model));
            await this.#mutate(() => this.#options.api.refreshMentalModel(bankId, model.id));
        }
        state.personModel = version;
        this.#save(contact, state);
        this.#options.log(`[${contact.qq}] 记忆（公共）：「${model.name}」已建好`);
    }

    async #ensureCommonBank(char: string): Promise<string> {
        const path = join(this.#options.dir, 'common.json');
        const bankId = this.commonBankId();
        const stored = readCommonMemoryState(path, message => this.#options.log(message));
        const state: CommonMemoryState = stored?.bankId === bankId ? { bankId, ...(stored.bankConfigured ? { bankConfigured: stored.bankConfigured } : {}) } : { bankId };
        const missions = commonBankMissions(char);
        const version = createHash('sha256').update(JSON.stringify(missions)).digest('hex').slice(0, 12);
        if (state.bankConfigured !== version) {
            await this.#mutate(() => this.#options.api.putBank(bankId, { name: `${char} 的公共记忆（名单里的人）`, ...missions }));
            writeJsonAtomic(path, { ...state, bankConfigured: version });
            this.#options.log(`记忆：公共记忆库 ${bankId} 已写入 mission`);
        }
        return bankId;
    }

    async #retainOwn(contact: MemoryContact, names: MacroNames, state: ContactMemoryState, pending: Episode[], current: () => boolean): Promise<void> {
        await this.#ensureBank(contact, names, state);
        for (const episode of pending) {
            if (!current()) return;
            const digest = episodeDigest(episode, names);
            const revision = contentRevision(episode, names, state.retained, state.retainedDigests);
            if (!(await this.#submitEpisode(contact, state, 'pendingOwn', episode, digest, state.bankId, {
                content: episodeTranscript(episode, names),
                // 带本机时区：抽取时按这个时间的日期、星期换算「明天」（ADR 0012 决策 1 第 2 条）
                timestamp: localIso(episode.start),
                // context 会进每条事实和关键词索引，只写一句；角色说明在 retain_mission 里（ADR 0012 决策 1 第 1 条）
                context: `QQ 私聊：${names.char}（AI 扮演）和${names.user}`,
                document_id: episode.id,
                tags: TAGS,
                metadata: { source: 'qq', episode: episode.id, messages: String(episode.messages.length) },
            }, current, revision))) return;
            state.retained[episode.id] = episode.messages.length;
            (state.retainedAt ??= {})[episode.id] = this.#now();
            (state.retainedDigests ??= {})[episode.id] = digest;
            (state.retainedSourceTimes ??= {})[episode.id] = episode.messages.map(message => message.time);
            if (revision) this.#invalidateContactModels(contact);
            this.#save(contact, state);
            if (episode.messages.some(message => Date.parse(message.time) > this.#now())) this.#markTemporal(contact, new Set([episode.id]));
            this.#lastWrite = { at: this.#now(), ok: true, operation: 'write', source: 'qq-episode', items: episode.messages.length, fingerprint: evidenceFingerprint(episode.id) };
            this.#options.log(`[${contact.qq}] 记忆：片段 ${episode.id}（${episode.messages.length} 条）已提交给 Hindsight`);
        }
    }

    /**
     * 记忆对账（ADR 0201）：进度文件说「写过了」的片段，Hindsight 里真有吗？retain 是异步受理的（async: true），后台处理失败
     * （Hindsight 重启、模型出错）不会告诉我们，进度却已经记成完成——这样的片段永远不会重写，记忆就悄悄少了一块
     * （10-30 迁移后 verify 查出 3 个）。这里隔一阵读一次 bank 里的文档 id，对不上的把进度里那一条删掉，后面的 due() 就会重写它。
     * 保守：刚提交的（RECONCILE_GRACE_MS 内）不算缺；读不到文档列表就不动；Hindsight 里一篇都没有却记着一堆写过的（多半是 bank 不对 / 接口变了）也不动；
     * 公共库里危机相关的片段本来就不写，不算缺；一次最多重排 RECONCILE_MAX 个，同一个片段最多重排 RECONCILE_MAX_TRIES 次。日志只写数量，不写内容。
     */
    async #reconcile(contact: MemoryContact, state: ContactMemoryState, episodes: Episode[]): Promise<void> {
        const api = this.#options.api;
        if (!api.listDocumentIds) return;
        const key = this.#key(contact);
        const now = this.#now();
        const last = this.#reconciled.get(key);
        if (last && now - last.at < (last.found ? RECONCILE_RETRY_MS : RECONCILE_EVERY_MS)) return;
        const sensitive = new Set(episodes.filter(episode => episode.messages.some(message => message.role === 'user' && detectCrisis(message.content))).map(episode => episode.id));
        const pick = (done: Record<string, number> | undefined, at: Record<string, number> | undefined, skip: ReadonlySet<string>): string[] =>
            Object.keys(done ?? {}).filter(id => done![id]! > 0 && !skip.has(id) && now - (at?.[id] ?? 0) >= RECONCILE_GRACE_MS);
        const withCommon = Boolean(this.#options.common && knowsPeople(contact.tier) && state.common);
        const ownIds = pick(state.retained, state.retainedAt, new Set());
        const commonIds = withCommon ? pick(state.common, state.commonAt, sensitive) : [];
        // 还没有够老的可对（刚写进去的都在宽限期里）：不占这一轮，等有了再对
        if (!ownIds.length && !commonIds.length) return;
        this.#reconciled.set(key, { at: now, found: false });
        let budget = RECONCILE_MAX;
        const check = async (kind: 'own' | 'common', bankId: string, candidates: string[], done: Record<string, number>, at: Record<string, number> | undefined, docId: (id: string) => string): Promise<number> => {
            if (!candidates.length) return 0;
            let present: Set<string>;
            try { present = new Set(await api.listDocumentIds!(bankId)); } catch (error) {
                this.#options.log(`[${contact.qq}] 记忆对账：读不到${kind === 'own' ? '他的' : '公共'} bank 里的文档（${error instanceof Error ? error.message : String(error)}），这次不对`);
                return 0;
            }
            if (present.size === 0 && candidates.length >= 5) {
                this.#options.log(`[${contact.qq}] 记忆对账：${kind === 'own' ? '他的' : '公共'} bank 里一篇文档都没有，却记着写过 ${candidates.length} 个——多半是 bank 不对或接口变了，没动`);
                return 0;
            }
            let queued = 0;
            for (const id of candidates) {
                if (present.has(docId(id))) continue;
                const tries = state.requeued?.[`${kind}:${id}`] ?? 0;
                if (tries >= RECONCILE_MAX_TRIES) continue;
                if (budget <= 0) break;
                budget--;
                delete done[id];
                if (at) delete at[id];
                (state.requeued ??= {})[`${kind}:${id}`] = tries + 1;
                queued++;
            }
            return queued;
        };
        const own = await check('own', state.bankId, ownIds, state.retained, state.retainedAt, id => id);
        const common = withCommon ? await check('common', this.commonBankId(), commonIds, state.common!, state.commonAt, id => `${this.#hash(contact)}:${id}`) : 0;
        if (own + common === 0) return;
        this.#save(contact, state);
        this.#reconciled.set(key, { at: now, found: true });
        this.#options.log(`[${contact.qq}] 记忆对账：记着写过、Hindsight 里却查不到的片段——他的 bank ${own} 个、公共库 ${common} 个，重新排队写（日志不记内容）`);
    }

    async #ensureBank(contact: MemoryContact, names: MacroNames, state: ContactMemoryState): Promise<void> {
        const missions = bankMissions(names);
        const version = createHash('sha256').update(JSON.stringify(missions)).digest('hex').slice(0, 12);
        if (state.bankConfigured !== version) {
            const config: BankConfig = { name: `${names.char} × ${names.user}（${contact.tier}）`, ...missions };
            await this.#mutate(() => this.#options.api.putBank(state.bankId, config));
            state.bankConfigured = version;
            this.#save(contact, state);
            this.#options.log(`[${contact.qq}] 记忆：bank ${state.bankId}（${contact.tier}）已写入 mission`);
        }
        const modelVersion = createHash('sha256').update(JSON.stringify(RELATIONSHIP_MODEL)).digest('hex').slice(0, 12);
        if (state.relationshipModel !== modelVersion) {
            if (!(await this.#read(() => this.#options.api.getMentalModel(state.bankId, RELATIONSHIP_MODEL_ID)))) {
                await this.#mutate(() => this.#options.api.createMentalModel(state.bankId, RELATIONSHIP_MODEL));
            } else {
                // 已经有了（旧设定建的）：改设定，再刷新一次让内容按新设定重写
                await this.#mutate(() => this.#options.api.updateMentalModel(state.bankId, RELATIONSHIP_MODEL_ID, RELATIONSHIP_MODEL));
                await this.#mutate(() => this.#options.api.refreshMentalModel(state.bankId, RELATIONSHIP_MODEL_ID));
                this.#options.log(`[${contact.qq}] 记忆：关系概况的设定改了，已更新并重新整理`);
            }
            state.relationshipModel = modelVersion;
            this.#save(contact, state);
        }
    }

    /**
     * 召回和这次对话相关的旧事，整理成一段提示；没有就返回 undefined。出错只记日志。
     * query 不传就用 recallQuery；window：时间检索用的时间窗（只加权、不过滤），主动找他时用（ADR 0012 决策 1 第 7 条）。
     * 每个联系人只读当前档位下自己的 bank。
     * 记忆会变淡（ADR 0018）：ignore 是不算「一提就想起」的名字（她的、名单里的称呼），onFade 拿到各几条
     */
    async recall(
        contact: MemoryContact, chat: ChatMessage[], now: Date,
        options: { query?: string; window?: { start: Date; end: Date }; header?: string; limit?: number; felt?: (day: Date, text: string) => string | undefined } & FadeOptions = {},
        listener: MemoryContact = contact,
    ): Promise<string | undefined> {
        if (this.#stopped || !this.canRecallContactMemory(contact, listener)) return undefined;
        const state = this.#readable(`[${contact.qq}] 记忆召回`, () => this.#load(contact));
        if (!state?.bankConfigured) return undefined;
        const query = options.query ?? recallQuery(chat);
        if (!query) return undefined;
        const results = await this.#recall(state.bankId, recallRequest(query, now, options.window), `[${contact.qq}] 记忆召回失败，这次不带记忆`);
        if (this.#stopped || !results) return undefined;
        const current = currentEpisodeId(chat);
        return this.#formatDerived(state.bankId, results.filter(r => !current || r.document_id !== current), {
            header: options.header, limit: options.limit, now, fade: this.#fade(chat, options), ...(options.felt ? { felt: options.felt } : {}),
        });
    }

    #fade(chat: readonly ChatMessage[], options: FadeOptions): FadeRequest {
        return { heard: heardSinceReply(chat), ignore: options.ignore ?? [], ...(options.onFade ? { onFade: options.onFade } : {}) };
    }

    /**
     * 公共记忆（ADR 0016）：名单里除陌生人档以外的人有线索时查（ADR 0017，线索由调用方判断），去掉他自己的片段。
     * 只要事实（带 document_id 才分得出是谁的），不要整合过的观察（可能混着他自己的事）。
     * 每条标出是和谁聊的（ADR 0017）：people 是整个名单，document_id 的哈希对回称呼；日记标「你的日记」。
     * window：问的是某一天（people.ts 的 askedDay）；fade 同 recall
     */
    async recallCommon(
        contact: NamedContact, chat: readonly ChatMessage[], now: Date, people: readonly NamedContact[], window?: { start: Date; end: Date; period?: string }, fade: FadeOptions = {},
        focus: readonly string[] = [],
    ): Promise<string | undefined> {
        if (this.#stopped || !this.#options.common || !knowsPeople(contact.tier)) return undefined;
        const stored = this.#readable('公共记忆召回', () => readCommonMemoryState(join(this.#options.dir, 'common.json'), message => this.#options.log(message)));
        if (stored?.bankId !== this.commonBankId() || !stored.bankConfigured) return undefined;
        const query = recallQuery(chat);
        if (!query) return undefined;
        // 问的是某一天（ADR 0017）：时间窗只加权，多取一些，只留那天的
        const request: RecallRequest = {
            ...recallRequest(query, now, window), types: ['world', 'experience'], prefer_observations: false, ...(window ? { max_tokens: DAY_RECALL_TOKENS } : {}),
        };
        // 问上周、问假期时，周记、阶段总结单独按标签再召回一次（ADR 0026：日记里的事多了以后，周记的条目有时排不进上面那次的名额，3/9 次问上周没想起周记）
        const summaryTag = window?.period === 'week' ? 'week' : window?.period === 'holiday' ? 'phase' : undefined;
        const [found, summaries] = await Promise.all([
            this.#recall(stored.bankId, request, `[${contact.qq}] 公共记忆召回失败，这次不带`),
            summaryTag
                ? this.#recall(stored.bankId, { ...request, tags: [...request.tags, summaryTag] }, `[${contact.qq}] ${summaryTag === 'week' ? '周记' : '阶段总结'}召回失败，这次只用上面的`)
                : undefined,
        ]);
        if (this.#stopped || !found) return undefined;
        const all = summaries?.length ? [...summaries, ...found.filter(r => !summaries.some(s => s.id === r.id))] : found;
        // 问到某段时间时，那段的周记、阶段总结排在前面（ADR 0018：「上周忙啥」「国庆过得怎样」整体答）
        // 问的是某一天：只留那天的，那天的日记排前面（ADR 0018 第二批：「昨天」那天正好是国庆最后一天，总结里的几条占满名额，把那天的日记挤掉了）
        const inWindow = !window ? all
            : window.period
                ? all.filter(r => onDay(r, window.start, window.end) || summaryIn(r, window)).sort((a, b) => Number(isSummary(b)) - Number(isSummary(a)))
                : all.filter(r => onDay(r, window.start, window.end) || diaryIn(r, window)).sort((a, b) => Number(diaryIn(b, window)) - Number(diaryIn(a, window)));
        // 他说起的人和事（focus，ADR 0017 的线索）：带着它的排在前面（ADR 0018 第一批：说起杭州，6 条名额被日记占满，鸽鸽去杭州那条排在外面）
        const about = (r: RecallResult) => focus.some(name => r.entities?.includes(name) || r.text.includes(name));
        const results = focus.length ? [...inWindow].sort((a, b) => Number(about(b)) - Number(about(a))) : inWindow;
        const own = `${this.#hash(contact)}:`;
        return this.#formatDerived(stored.bankId, results.filter(r => !r.document_id?.startsWith(own) && this.#commonVisible(contact, r)), {
            header: `[你和名单里别的人聊天时说过、听过的事（从记忆里想起来的，只作参考；不是和${contact.name}聊的，用不上就别提）]`,
            limit: SHARED_RECALLED,
            now,
            fade: { ...this.#fade(chat, fade), ...(window ? { window } : {}) },
            source: this.#commonSource(contact, people),
        });
    }

    /**
     * 他在 DSH 里让她干的活（工作房）：每轮都查，不依赖“公共记忆线索”。
     * 工作房的事实是 observation、且没有 qq-private 标签，所以单独放开类型和标签过滤。
     */
    async recallWork(contact: NamedContact, chat: readonly ChatMessage[], now: Date): Promise<string | undefined> {
        // DSH 工作房是设备所有者的（owner-bank.ts）：名单里有第二个男朋友档时也不给他（2026-11-26 记忆审查）
        if (this.#options.privateContact && !this.#isPrivateOwner(contact)) return undefined;
        // 连发时最后一句可能只是「喂喂喂」，真正的问题在前一条：最近三条用户消息一起当查询
        const recent = chat.filter(message => message.role === 'user').slice(-3).map(message => message.content).join(' ');
        const query = (recent || recallQuery(chat) || '').slice(-MAX_QUERY_CHARS);
        if (!query) return undefined;
        const request: RecallRequest = {
            ...recallRequest(query, now),
            types: ['world', 'experience', 'observation'],
            prefer_observations: true,
            tags: [],
            tags_match: 'any' as unknown as RecallRequest['tags_match'],
        };
        const results = await this.#recall(`${this.#options.bankPrefix}`, request, `[${contact.qq}] DSH 记忆召回失败，这次不带`);
        if (!results?.length) return undefined;
        // 2026-11-21：她把「你让我把新会话默认挂到 preset-linmengyao 上」说出来，他根本没下过这个指令；还带着工程汇报的口气。
        // 事情本身是她（同一个她）在电脑那边做的，说成自己做的没问题（用户 2026-11-21：「那个也是你，所以说是她做的也没问题」），
        // 要挡住的是两样：替他说他从没下过的指令、以及在 QQ 聊天里报工程进度。标题里写清楚「是你干的，只是不在 QQ 上」。
        return formatRecalled(results.map(result => ({ ...result, document_id: result.document_id ?? 'dsh-work' })), {
            header: `[你在电脑那边（DSH）干过的活——都是你干的，只是不是在 QQ 上、不是这一轮：聊到了可以说，但别替他安他没下过的指令（「你让我…」），也别把工程细节当聊天内容报一遍]`,
            limit: 3,
            now,
            fade: this.#fade(chat, {}),
            source: () => '电脑那边干过',
        });
    }

    /** 她想查才查（回复里的 <<查：…>>）：按她给的词，把三个库都查一遍 */
    async recallPull(contact: NamedContact, query: string, now: Date, people: readonly NamedContact[] = []): Promise<string | undefined> {
        const q = query.trim().slice(-MAX_QUERY_CHARS);
        if (!q) return undefined;
        const request: RecallRequest = {
            ...recallRequest(q, now),
            types: ['world', 'experience', 'observation'],
            prefer_observations: true,
            tags: [],
            tags_match: 'any' as unknown as RecallRequest['tags_match'],
        };
        const banks = [this.bankId(contact), this.commonBankId(), this.#options.bankPrefix];
        // 公共库和 recallCommon 同一道门：没开公共库、陌生人档都不查（ADR 0016「陌生人档不写不查」；2026-11-26 记忆审查）
        const commonAllowed = Boolean(this.#options.common) && knowsPeople(contact.tier);
        const settled = await Promise.allSettled(banks.map((bank, index) => (index === 1 && !commonAllowed) || (index === 2 && !this.#isPrivateOwner(contact)) ? Promise.resolve(undefined)
            : this.#recall(bank, request, `[${contact.qq}] 主动查记忆失败：${bank}`)));
        const seen = new Set<string>();
        const results: RecallResult[] = [];
        const sources = new Map<RecallResult, string>();
        const reviewReferences = new Map<RecallResult, string>();
        const commonSource = this.#commonSource(contact, people);
        for (const [index, item] of settled.entries()) {
            if (item.status !== 'fulfilled' || !item.value) continue;
            for (const result of item.value) {
                if (index === 1 && !this.#commonVisible(contact, result)) continue;
                if (seen.has(result.id)) continue;
                seen.add(result.id);
                results.push(result);
                const commonLabel = index === 1 ? commonSource(result) : undefined;
                const source = index === 0 ? `和${contact.name}的私聊`
                    : index === 1 ? this.#isPrivateOwner(contact) && commonLabel === '不能说·来源不明' ? '来源不明' : commonLabel ?? '来源不明'
                        : 'DSH 工作记忆';
                sources.set(result, source);
                if (this.#isPrivateOwner(contact)) {
                    const date = recallDateKey(result, now);
                    const reference = memoryReviewReference({ source, date, documentId: result.document_id ? `${index}:${result.document_id}` : undefined, text: result.text.split(' | ')[0]! });
                    if (reference) reviewReferences.set(result, reference);
                }
            }
        }
        if (!results.length) return undefined;
        return formatRecalled(results, {
            header: `[你刚才想起来的（他问的事，从记忆里查到的；“来源不明”只表示暂时对不上出处，不代表内容是假的，把它当作待核对的线索。先承认不确定；涉及别人隐私时不透露细节。只有当前问题确实需要时才核对，不逐条追问；核实纠正时记下具体依据，不因此否定其他旧记忆）]`,
            limit: 6,
            now,
            fade: this.#fade([], {}),
            source: result => sources.get(result) ?? '来源不明',
            reference: result => reviewReferences.get(result),
        });
    }

    /** 她自己决定要记的事（回复里的 <<记住：…>> / <<日记：…>>）：写进公共库，标 self */
    async rememberSelfNote(contact: NamedContact, content: string, kind: '记住' | '日记' = '记住'): Promise<void> {
        const text = content.trim().slice(0, 2000);
        // 陌生人档不写公共库（ADR 0016）；停下以后不再派发（2026-11-26 记忆审查）
        if (!text || !this.#options.common || this.#stopped || !knowsPeople(contact.tier)) return;
        // 同一条回复里的几条 <<记住>> 在同一毫秒派发：document_id 撞上会互相覆盖，只剩最后一条（2026-11-26 记忆审查）
        const stamp = this.#lastSelfNote = Math.max(Date.now(), this.#lastSelfNote + 1);
        await this.#options.api.retain(this.commonBankId(), {
            content: `${kind === '记住' ? IMPORTANT : ''}林梦瑶自己记下的${kind}：${text}`,
            context: kind,
            document_id: `${kind === '日记' ? 'diary-self' : 'self'}:${this.#hash(contact)}:${stamp}`,
            timestamp: new Date(this.#now()).toISOString(),
            tags: ['qq-private', 'self'],
            metadata: {},
        });
    }

    /** 兼容旧的同日回顾调用，停用跨联系人私聊召回。 */
    async othersToday(_contact: NamedContact, _now: Date, _people: readonly NamedContact[], _start: Date): Promise<string | undefined> {
        // 原入口只读其他联系人的私聊副本，没有能够授权跨会话注入的来源。
        return undefined;
    }

    /** 公共库每条事实的出处和披露上限（ADR 0020）。 */
    #commonSource(listener: NamedContact, people: readonly NamedContact[]): (result: RecallResult) => string | undefined {
        const owners = new Map(people.map(person => [this.#hash(person), person]));
        return result => {
            const id = result.document_id ?? '';
            if (id.startsWith(DIARY_PREFIX)) return ownSourceLabel('你的日记', listener);
            if (id.startsWith('week:')) return ownSourceLabel('你的周记', listener);
            if (id.startsWith('phase:')) return ownSourceLabel(`你${id.split(':')[1]}的总结`, listener);
            if (id.startsWith('qq-work-') || id.startsWith('dsh-')) return '你干过的事';
            // 她自己在某个人的聊天里写的 <<日记>> / <<记住>>：按写它的那个人的片段对待（ADR 0020）。
            // 原来 document_id 的第一段是 diary-self / self，对不上名单里任何人，一律「不能说·来源不明」——连写它的那个人自己的聊天里也不能提
            const note = SELF_NOTE_ID.exec(id);
            if (note) {
                const writer = owners.get(note[1]!);
                if (!writer) return '不能说·来源不明';
                return note[1] === this.#hash(listener) ? ownNoteLabel() : sourceLabel(writer, listener);
            }
            const owner = owners.get(id.split(':')[0]!);
            return owner ? sourceLabel(owner, listener) : '不能说·来源不明';
        };
    }

    async #recall(bankId: string, request: RecallRequest, failure: string): Promise<RecallResult[] | undefined> {
        try {
            const snapshot = this.#derivedSnapshot(bankId);
            if (!snapshot) return undefined;
            const guarded = snapshot.dirty || snapshot.allOwners.length || this.#writtenBlocked(bankId) ? { ...request, types: ['world', 'experience'] as RecallRequest['types'], prefer_observations: false } : request;
            const results = await this.#query(() => this.#options.api.recall(bankId, guarded, this.#options.recallTimeoutMs));
            if (this.#stopped) return undefined;
            this.#lastRecall = { at: this.#now(), ok: true, operation: 'recall', source: 'hindsight-recall', items: results.length, fingerprint: evidenceFingerprint(request.query ?? '') };
            return this.#filterDerived(bankId, results.filter(result =>
                !result.tags?.some(tag => ['recalled', 'retracted', 'withdrawn', 'forgotten'].includes(tag))));
        } catch (error) {
            if (error === MEMORY_STOPPED || error === MEMORY_PAUSED) return undefined;
            const message = error instanceof Error ? error.message : String(error);
            this.#lastRecall = { at: this.#now(), ok: false, error: message, operation: 'recall', source: 'hindsight-recall', fingerprint: evidenceFingerprint(request.query ?? '') };
            this.#options.log(`${failure}：${message}`);
            return undefined;
        }
    }

    /**
     * 公共库里的实体名（ADR 0017：他的话里出现了才去想公共记忆）。过期了就当场重读（本机，限时同召回），读不到用上一次的；
     * 没开公共库、接口没有这个方法、公共库还没建都是空的
     */
    async commonEntities(): Promise<readonly string[]> {
        const list = this.#options.api.listEntities;
        if (this.#stopped || !this.#options.common || !list) return [];
        const snapshot = this.#derivedSnapshot(this.commonBankId());
        if (!snapshot || snapshot.dirty || this.#writtenBlocked(this.commonBankId())) return [];
        const generation = snapshot.generation;
        const cached = this.#entities;
        if (cached.generation === generation && cached.fetchedAt !== undefined && this.#now() - cached.fetchedAt < ENTITIES_REFRESH_MS) return this.#modelsAllowed(this.commonBankId(), generation) ? [...cached.names] : [];
        const version = this.#entitiesVersion;
        if (this.#entitiesFlight?.version === version) return this.#entitiesFlight.promise.then(names => this.#modelsAllowed(this.commonBankId(), generation) ? [...names] : []);
        const promise = (async () => {
            try {
                const names = await this.#query(() => list.call(this.#options.api, this.commonBankId(), this.#options.recallTimeoutMs));
                if (!this.#stopped && version === this.#entitiesVersion && this.#modelsAllowed(this.commonBankId(), generation)) this.#entities = { names: [...names], fetchedAt: this.#now(), generation };
            } catch (error) {
                if (error !== MEMORY_STOPPED && !this.#stopped && version === this.#entitiesVersion && this.#modelsAllowed(this.commonBankId(), generation)) {
                    // 公共库还没建是 404，不用记；只延长当前世代的已有缓存。
                    if (error !== MEMORY_PAUSED && (error as { status?: number }).status !== 404) this.#options.log(`读取公共记忆的实体失败，用上一次的：${error instanceof Error ? error.message : String(error)}`);
                    this.#entities = { names: this.#entities.generation === generation ? this.#entities.names : [], fetchedAt: this.#now(), generation };
                }
            }
            return this.#stopped || !this.#modelsAllowed(this.commonBankId(), generation) ? [] : [...this.#entities.names];
        })();
        const flight = { version, promise }; this.#entitiesFlight = flight;
        const release = () => { if (this.#entitiesFlight === flight) this.#entitiesFlight = undefined; };
        void promise.then(release, release);
        return promise;
    }

    /**
     * 她对这个人的印象（ADR 0017，公共库里的「她眼中的他」）：返回缓存，过期了在后台重新读；没开公共库、还没建、内容为空都是 undefined
     */
    impression(person: NamedContact, listener?: MemoryContact): string | undefined {
        if (this.#stopped || !this.#options.common || !knowsPeople(person.tier)
            || (listener !== undefined && !this.canRecallContactMemory(person, listener))) return undefined;
        const snapshot = this.#derivedSnapshot(this.commonBankId());
        if (!snapshot || snapshot.dirty || this.#writtenBlocked(this.commonBankId()) || !this.#readable(`[${person.qq}] 对人的印象`, () => this.#load(person))?.personModel) return undefined;
        const generation = snapshot.generation;
        const key = `person:${this.#key(person)}`;
        const stored = this.#relationship.get(key);
        const cached = stored?.generation === generation ? stored : undefined;
        if (!cached || (!cached.fetching && this.#now() - cached.fetchedAt >= RELATIONSHIP_REFRESH_MS)) {
            const entry = { content: cached?.content, fetchedAt: cached?.fetchedAt ?? 0, fetching: true, generation };
            this.#relationship.set(key, entry);
            this.#read(() => this.#options.api.getMentalModel(this.commonBankId(), this.#personModelId(person)))
                .then(model => { if (!this.#stopped && this.#modelsAllowed(this.commonBankId(), generation)) entry.content = defuseMarkers(withoutMark(model?.content ?? '')) || undefined; })
                .catch(error => { if (error !== MEMORY_STOPPED && !this.#stopped) this.#options.log(`[${person.qq}] 读取「她眼中的${person.name}」失败：${error instanceof Error ? error.message : String(error)}`); })
                .finally(() => { if (!this.#stopped) { entry.fetchedAt = this.#now(); entry.fetching = false; } });
        }
        const content = this.#relationship.get(key)?.content;
        return content && this.#modelsAllowed(this.commonBankId(), generation)
            ? `[你心里对${person.name}的印象（从你和大家的聊天里整理的，只作参考，不要原样说出来）：里面的事实可以按披露规则使用；你对${person.name}的看法是你自己的念头，不主动说，被问起时按说别人的事的分寸]\n${content}`
            : undefined;
    }

    #personModelId(contact: MemoryContact): string {
        return `person-${this.#hash(contact)}`;
    }

    /** 关系概况：返回缓存，过期了在后台重新读 */
    relationship(contact: MemoryContact): string | undefined {
        if (this.#stopped) return undefined;
        const state = this.#readable(`[${contact.qq}] 关系概况`, () => this.#load(contact));
        if (!state) return undefined;
        const snapshot = this.#derivedSnapshot(state.bankId);
        if (!state.relationshipModel || !snapshot || snapshot.dirty) return undefined;
        const generation = snapshot.generation;
        const key = this.#key(contact);
        const stored = this.#relationship.get(key);
        const cached = stored?.generation === generation ? stored : undefined;
        if (!cached || (!cached.fetching && this.#now() - cached.fetchedAt >= RELATIONSHIP_REFRESH_MS)) {
            const entry = { content: cached?.content, fetchedAt: cached?.fetchedAt ?? 0, fetching: true, generation };
            this.#relationship.set(key, entry);
            this.#read(() => this.#options.api.getMentalModel(state.bankId, RELATIONSHIP_MODEL_ID))
                .then(model => { if (!this.#stopped && this.#modelsAllowed(state.bankId, generation)) entry.content = defuseMarkers(withoutMark(model?.content ?? '')) || undefined; })
                .catch(error => { if (error !== MEMORY_STOPPED && !this.#stopped) this.#options.log(`[${contact.qq}] 读取关系概况失败：${error instanceof Error ? error.message : String(error)}`); })
                .finally(() => { if (!this.#stopped) { entry.fetchedAt = this.#now(); entry.fetching = false; } });
        }
        const content = this.#relationship.get(key)?.content;
        return content && this.#modelsAllowed(state.bankId, generation) ? `[你们关系的整体情况（从以前的聊天整理的，只作参考，不要原样说出来）]\n${content}` : undefined;
    }

    #key(contact: MemoryContact): string {
        return `${contact.qq}-${contact.tier}`;
    }

    /** bank ID、公共库的 document_id 用的：不含原始 QQ 号 */
    #hash(contact: MemoryContact): string {
        return createHash('sha256').update(`qqbot:${this.#key(contact)}`).digest('hex').slice(0, 16);
    }

    #isPrivateOwner(contact: MemoryContact): boolean {
        const owner = this.#options.privateContact;
        return Boolean(owner && owner.qq === contact.qq);
    }

    /**
     * 公共库里他自己在更高档位时的片段（ADR 0003「实现时的调整」第 3 条：降档后不再读高档位时的记忆）。
     * 私人库按档位分开；公共库的 document_id 也带档位哈希，但原来只排除当前档位的，降档后旧的那些按「来源不明」又进了他的提示词。
     */
    #isOwnHigherTierDocument(contact: MemoryContact, id: string | null | undefined): boolean {
        const order: readonly string[] = [...CONTACT_TIERS, UNLISTED_TIER];
        const rank = order.indexOf(contact.tier);
        if (!id || rank <= 0) return false;
        return order.slice(0, rank).some(tier => {
            const hash = this.#hash({ qq: contact.qq, tier });
            return id.startsWith(`${hash}:`) || id.startsWith(`self:${hash}:`) || id.startsWith(`diary-self:${hash}:`);
        });
    }

    #commonVisible(contact: MemoryContact, result: RecallResult): boolean {
        const id = result.document_id;
        if (!id || (result.type != null && result.type !== 'world' && result.type !== 'experience')) return false;
        // 日记和总结的生成材料可能同时含多人的私聊；库名或文档前缀不是公开授权。
        if (/^(?:diary|week|phase):/.test(id)) return result.tags?.includes('qq-public') === true;
        if (this.#isOwnHigherTierDocument(contact, id)) return false;
        const hash = SELF_NOTE_ID.exec(id)?.[1] ?? /^([0-9a-f]{16}):ep--?\d+$/.exec(id)?.[1];
        return Boolean(hash && [...CONTACT_TIERS, UNLISTED_TIER, contact.tier].some(tier => hash === this.#hash({ qq: contact.qq, tier })));
    }

    #path(contact: MemoryContact): string {
        return join(this.#options.dir, `${this.#key(contact)}.json`);
    }

    #load(contact: MemoryContact): ContactMemoryState {
        const path = this.#path(contact);
        const fresh: ContactMemoryState = { bankId: this.bankId(contact), retained: {} };
        const data = readContactMemoryState(path, message => this.#options.log(`[${contact.qq}] ${message}`));
        if (!data) return fresh;
        const pendingValid = (!(Object.keys(data.pendingOwn ?? {}).length || Object.keys(data.pendingCommon ?? {}).length) || data.bankId.endsWith(`-${this.#hash(contact)}`))
            && Object.entries(data.pendingOwn ?? {}).every(([id, pending]) => pending.bankId === data.bankId && pending.item.document_id === id)
            && Object.entries(data.pendingCommon ?? {}).every(([id, pending]) => pending.bankId === `${data.bankId.slice(0, -this.#hash(contact).length - 1)}-common`
                && pending.item.document_id === `${this.#hash(contact)}:${id}`);
        if (!pendingValid) throw new Error('记忆派发协议状态归属无效；保留原状态并停止');
        // 换了 bank 前缀：进度是旧 bank 的，新 bank 从头写 mission 和片段（ADR 0012 决策 1 第 9 条）
        if (data.bankId && data.bankId !== fresh.bankId) {
            if (Object.keys(data.pendingOwn ?? {}).length || Object.keys(data.pendingCommon ?? {}).length) throw new Error('记忆库前缀变更但仍有未确认派发；保留原协议状态，请先核对完成');
            return fresh;
        }
        return { ...fresh, ...data, bankId: fresh.bankId, retained: data.retained ?? {} };
    }

    #save(contact: MemoryContact, state: ContactMemoryState): void {
        writeJsonAtomic(this.#path(contact), state);
    }
}

/** 查询最多多少字：超过 500 token 时 Hindsight 直接返回 400（ADR 0012 问题 8；默认 300，阈值表 maxQueryChars，只能往小调） */
export const MAX_QUERY_CHARS = MEMORY_THRESHOLDS.maxQueryChars;

/** 查询：她上一句 + 之后对方发的几条（调研方案 9.5：要带上这次的话题和指代），留最后 MAX_QUERY_CHARS 字 */
export function recallQuery(chat: readonly ChatMessage[]): string {
    const lastReply = chat.findLastIndex(m => m.role === 'assistant');
    const lines = chat.slice(lastReply + 1).filter(m => m.role === 'user').map(m => `对方：${m.content}`);
    if (lines.length === 0) return '';
    if (lastReply >= 0) lines.unshift(`她：${chat[lastReply]!.content}`);
    return lines.join('\n').slice(-MAX_QUERY_CHARS);
}

/**
 * 主动找他时的查询（ADR 0012 决策 1 第 7 条）：没有「他这次说的」。最近几句常是「晚安」「明天见」，里面的「明天」会按现在去解析，
 * 所以开头写想知道什么（topic：他最近在忙什么、这几天的安排，或者待跟进的那件事），再带最后两句当话题；日期交给时间窗
 */
export function initiateQuery(chat: ChatMessage[], topic: string): string {
    const recent = chat.slice(-2).map(m => `${m.role === 'user' ? '对方' : '她'}：${m.content}`);
    return [topic, ...recent].join('\n').slice(0, MAX_QUERY_CHARS);
}

/** 周记、阶段总结按那篇的日子算在不在这段时间里（Hindsight 给抽出来的事实标的日子可能在外面） */
function summaryIn(result: RecallResult, window: { start: Date; end: Date }): boolean {
    const day = isSummary(result) ? lastTouchedDay(result) : undefined;
    return day !== undefined && civilDayInWindow(day, window);
}

/** 那段时间里写的日记 */
function diaryIn(result: RecallResult, window: { start: Date; end: Date }): boolean {
    const day = result.document_id?.startsWith(DIARY_PREFIX) ? lastTouchedDay(result) : undefined;
    return day !== undefined && civilDayInWindow(day, window);
}

/** 召回结果是不是那天的事：发生的时间，没有就用说起的时间 */
function onDay(result: RecallResult, start: Date, end: Date): boolean {
    const time = providerTime(result.occurred_start) ?? providerTime(result.mentioned_at);
    return time !== undefined && time >= start.getTime() && time < end.getTime();
}

/**
 * 召回请求：事实、经历、观察都要，有观察时不再单独返回它覆盖了的事实。
 * 带上每条的实体名和观察背后的事实（ADR 0018：一提就想起、被提过几次、重要度）；想不起来的要筛掉，比以前多取一些
 */
function recallRequest(query: string, now: Date, window?: { start: Date; end: Date }): RecallRequest {
    return {
        query,
        types: ['world', 'experience', 'observation'],
        prefer_observations: true,
        budget: 'low',
        max_tokens: RECALL_TOKENS,
        // 带本机时区：「今天」「昨天」按本地的日历日算
        query_timestamp: localIso(now),
        tags: TAGS,
        tags_match: 'all_strict',
        include: { entities: { max_tokens: 1 }, source_facts: { max_tokens: 4000 } },
        ...(window ? { temporal_window: { start: localIso(window.start), end: localIso(window.end) } } : {}),
    };
}

/** 当前片段（最后一条消息所在的片段）的 id */
function currentEpisodeId(chat: readonly ChatMessage[]): string | undefined {
    const timed = chat.flatMap(m => (m.time ? [{ time: m.time, role: m.role, content: m.content }] : []));
    return splitEpisodes(timed).at(-1)?.id;
}

/**
 * 放进她提示词的记忆（召回、关系概况、印象）里她的名字换成「你」（ADR 0018 决策 4）：Hindsight 按名字写（「林梦瑶的日记」「林梦瑶说……」），
 * 提示词里其他地方都是用「你」跟她说话。
 * 带她名字的那一行里的「她」也是说她（「林梦瑶养了一只猫，她说自己还没喂它」，DSH 诊断 1.2），一起换；
 * 那一行还提到别的女生（women：室友、闺蜜……）时分不清是谁，「她」不换
 */
export function secondPerson(text: string, char: string, women: readonly string[] = []): string {
    if (!char) return text;
    return text.split('\n').map(line => {
        if (!line.includes(char)) return line;
        const you = line.replaceAll(char, '你');
        return women.some(name => name && line.includes(name)) ? you : you.replaceAll('她', '你');
    }).join('\n');
}

export const RECALLED_HEADER ='[你们以前聊过的事（从记忆里想起来的，只作参考；和最近的聊天对不上时以最近的为准，用不上就别提）]';

/** 标了「记不太清了」时标题里加的一句（ADR 0018 决策 1） */
export const VAGUE_NOTE = '标了「记不太清了」的只记得个大概，说的时候可以说「好像」「记不太清了」，不要补细节';

/** 与 formatRecalled 的展示日期一致，作为待核对记录的内部身份组成部分。 */
function recallDateKey(result: RecallResult, now: Date): string | undefined {
    const valid = (iso: string | null | undefined) => {
        const time = providerTime(iso);
        return time === undefined ? undefined : new Date(time);
    };
    const planned = result.type !== 'observation' ? valid(result.occurred_start) : undefined;
    const future = planned && planned.getTime() > now.getTime();
    const when = future ? valid(result.mentioned_at)
        : result.type === 'observation' ? valid(result.mentioned_at) ?? valid(result.occurred_start) : valid(result.occurred_start) ?? valid(result.mentioned_at);
    if (!when) return undefined;
    return `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')}`;
}

/** 记忆变淡（ADR 0018）：他这次说的话、不算线索的名字；onFade 拿到这一次各几条（日志用） */
export interface FadeRequest {
    heard: string;
    ignore: readonly string[];
    onFade?: (stats: FadeStats) => void;
    /** 他问的那段时间：那段的周记、阶段总结算一提就想起 */
    window?: { start: Date; end: Date };
}

/**
 * 召回结果整理成一段：标题默认是自己的记忆（RECALLED_HEADER），最多 limit 条（默认 MAX_RECALLED）。
 * 传了 fade 和 now 时先按记得多清楚筛（ADR 0018）：想不起来的不放，记个大概的标「记不太清了」，标题加一句 VAGUE_NOTE
 */
export function formatRecalled(
    results: RecallResult[],
    options: {
        header?: string; limit?: number; now?: Date; source?: (result: RecallResult) => string | undefined;
        reference?: (result: RecallResult) => string | undefined; fade?: FadeRequest;
        /** 回忆带着当时的感觉（ADR 0218）：这条记忆那一天、这条的文字 → 附在括号里的一句（对不上返回 undefined） */
        felt?: (day: Date, text: string) => string | undefined;
    } = {},
): string | undefined {
    const valid = (iso: string | null | undefined) => {
        const time = providerTime(iso);
        return time === undefined ? undefined : new Date(time);
    };
    const day = (date: Date) => `${date.getMonth() + 1}月${date.getDate()}日`;
    const { fade, now } = options;
    const judged = results.map(r => ({ r, clarity: fade && now ? clarity(r, { now, heard: fade.heard, ignore: fade.ignore, ...(fade.window ? { window: fade.window } : {}) }) : 'lasting' as Clarity }));
    const remembered = judged.filter(item => item.clarity !== 'forgotten');
    const varied = fade ? notCrowded(remembered, fade) : remembered;
    const shown = varied.slice(0, options.limit ?? MAX_RECALLED);
    if (fade) {
        fade.onFade?.({
            vague: shown.filter(item => item.clarity === 'vague').length,
            recognized: shown.filter(item => item.clarity === 'recognized').length,
            forgotten: judged.length - remembered.length,
            repeated: remembered.length - varied.length,
        });
    }
    const lines = shown.map(({ r, clarity }) => {
        // 计划的事（ADR 0017）：发生在现在之后的，日期写说起的那天，括号里写「打算 几号」
        const planned = r.type !== 'observation' && now ? valid(r.occurred_start) : undefined;
        const future = planned && planned.getTime() > now!.getTime() ? planned : undefined;
        // 观察（多条事实整合的）的 occurred_start 是来源里最早的日期，「现在戒糖了」会被标成最早那天：用最近一次被提到的时间
        const when = future ? valid(r.mentioned_at)
            : r.type === 'observation' ? valid(r.mentioned_at) ?? valid(r.occurred_start) : valid(r.occurred_start) ?? valid(r.mentioned_at);
        const faded = clarity === 'vague' ? '记不太清了' : clarity === 'recognized' ? '他一提才想起来，记不太清了' : undefined;
        // 事实后面常带「 | When: … | Involving: …」，日期已经写在前面了；【重要】是给我们看的记号
        // 一条记忆只占一行：事实里的换行会伪造出新的一行和来源标签（2026-11-26 记忆审查）
        // 记忆是从大家的聊天里提炼的：别人写的 <<执行：…>> 这类标记的样子先拆掉，只拆标记（ADR 0352 第 3 条；决定单第 13 条）
        const text = defuseMarkers(withoutMark(r.text.split(' | ')[0]!)).replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ');
        // 那时的感觉（ADR 0218）：有日子、不是还没到的计划才附
        const felt = options.felt && when && !future ? options.felt(when, text) : undefined;
        const notes = [options.source?.(r), future ? `打算 ${day(future)}` : undefined, faded, felt].filter(Boolean);
        const prefix = `${when ? day(when) : ''}${notes.length ? `（${notes.join('，')}）` : ''}`;
        const reference = options.reference?.(r);
        return `- ${prefix ? `${prefix}：` : ''}${text.length > RECALLED_LINE_CHARS ? `${text.slice(0, RECALLED_LINE_CHARS)}…` : text}${reference ? ` <<记忆引用:${reference}>>` : ''}`;
    });
    if (lines.length === 0) return undefined;
    const header = options.header ?? RECALLED_HEADER;
    const vague = shown.some(item => item.clarity === 'vague' || item.clarity === 'recognized');
    return `${vague ? header.replace(/\]$/, `；${VAGUE_NOTE}]`) : header}\n${lines.join('\n')}`;
}

/**
 * 按排名往下放，同一个人和事已经放了 SAME_THING_RECALLED 条的不再放（DSH 诊断 1.2）。
 * 不算的实体：她和名单里的称呼（fade.ignore，每条都带）、他这次说到的（问的就是它，多给几条）
 */
function notCrowded<T extends { r: RecallResult }>(items: readonly T[], fade: FadeRequest): T[] {
    const told = new Map<string, number>();
    return items.filter(({ r }) => {
        const things = [...new Set(r.entities ?? [])].filter(name => !fade.ignore.includes(name) && !fade.heard.includes(name));
        if (things.some(name => (told.get(name) ?? 0) >= SAME_THING_RECALLED)) return false;
        for (const name of things) told.set(name, (told.get(name) ?? 0) + 1);
        return true;
    });
}

/** 他这次说的话：她上次回复之后他发的几条（一提就想起用） */
export function heardSinceReply(chat: readonly Pick<ChatMessage, 'role' | 'content'>[]): string {
    const lastReply = chat.findLastIndex(m => m.role === 'assistant');
    return chat.slice(lastReply + 1).filter(m => m.role === 'user').map(m => m.content).join('\n');
}

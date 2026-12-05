import { chatCompletion, type LlmDeps, type LlmOptions } from './language/llm.ts';
import { HUMAN_TREND_KEYS, type HumanValues, type HumanValueTrends } from './human-values.ts';
import { catName } from './character-terms.ts';
import type { DevelopmentSummary } from './life/development.ts';

/** DSH 连接层只接收脱敏后的状态，不直接接收聊天记录。 */
export interface DshState {
    at: string;
    tier?: string;
    needs?: Record<string, number>;
    values?: Pick<HumanValues, 'energy' | 'hunger' | 'stress' | 'mood' | 'health' | 'loneliness' | 'motivation' | 'boredom' | 'socialBattery'>;
    relationship?: Pick<HumanValues['relationship'], 'intimacy' | 'trust' | 'familiarity' | 'attachment' | 'friction'>;
    development?: DevelopmentSummary;
    trends?: HumanValueTrends;
    recentEvents?: readonly string[];
    /** 只同步数量和最近类型；不把图片、提示词、路径或审核编号交给 DSH。 */
    photoDrafts?: {
        pending: number;
        approved: number;
        rejected: number;
        lastKind?: 'cat' | 'food' | 'desk' | 'view';
        lastStatus?: 'pending_review' | 'approved' | 'rejected';
    };
    /** 只读身体读数，供 DSH 面板展示；缺数据时整个字段省略。 */
    bodyReadouts?: { arousal?: number; sleepDebt?: number };
}

export interface DshAdviceRequest {
    question: string;
    state?: DshState;
    /** 仅在 QQ 明确发起 /dsh ask 时带入的最近几轮；不会自动读取。 */
    recentTurns?: readonly DshConversationTurn[];
    /** 林梦瑶的最小语气档案，让 DSH 的回答能直接接回 QQ。 */
    voice?: DshVoice;
}

export interface DshConversationTurn {
    role: 'user' | 'assistant';
    content: string;
}

export interface DshVoice {
    name?: string;
    description?: string;
    personality?: string;
}

export interface DshProbeResult {
    ok: boolean;
    at: string;
    model: string;
    latencyMs: number;
    error?: string;
}

export interface DshLink {
    readonly model: string;
    probe(): Promise<DshProbeResult>;
    advise(request: DshAdviceRequest): Promise<string>;
}

export interface DshLinkDeps extends Partial<Pick<LlmDeps, 'fetch' | 'sleep' | 'log' | 'guard'>> {
    now?: () => number;
}

const PROBE_SYSTEM = '你是 DSH 连接探针。只回复 OK，不要输出其他内容。';
const ADVISOR_SYSTEM = [
    '你是 DSH，作为林梦瑶的外部思考协作者。',
    '你只能根据本次请求中的脱敏状态给建议，不要猜测、补造或索取真实身份信息。',
    '不要复述或要求聊天原文、QQ 号、密钥、地址、日志和私密记忆。',
    '不要输出分析报告、角色标签或“DSH 建议”等前缀；直接用她平时在 QQ 里会用的自然中文聊天口吻回答。',
    '状态字段和分数只是内部判断依据；回复里不要复述 energy、hunger 等字段名、等号数值或“亲密值 80”一类仪表盘语言，要把影响自然表现出来。',
    '只给当前问题需要的短回答；不要改变世界账或关系账。',
].join(' ');

const STATE_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const MAX_STATE_NUMBERS = 32;
const NEED_KEYS = new Set(['energy', 'hunger', 'stress']);
const VALUE_KEYS = new Set(['energy', 'hunger', 'stress', 'mood', 'health', 'loneliness', 'motivation', 'boredom', 'socialBattery']);
const RELATIONSHIP_KEYS = new Set(['intimacy', 'trust', 'familiarity', 'attachment', 'friction']);
const TREND_KEYS = new Set<string>(HUMAN_TREND_KEYS);
const AUTONOMY_MODES = new Set<DevelopmentSummary['autonomyMode']>(['recover', 'focus', 'explore', 'connect', 'maintain']);
const RELATIONSHIP_STAGES = new Set<DevelopmentSummary['relationshipStage']>(['guarded', 'warming', 'secure', 'strained', 'repairing']);
const EMOTION_TONES = new Set<DevelopmentSummary['emotionTone']>(['bright', 'steady', 'low', 'tense', 'recovering']);
const SHARE_STATES = new Set<DevelopmentSummary['shareState']>(['none', 'hold', 'draft', 'share']);
const LIFE_ARC_IDS = new Set(['study', 'photography', 'relationships', 'self-care', 'creative']);
const LIFE_ARC_STATES = new Set(['active', 'steady', 'stalled']);
const LIFE_ARC_MOMENTUM = new Set(['growing', 'holding', 'cooling']);
const TASTE_THEMES = new Set(['photography', 'music', 'books', 'games', 'food', 'style']);
const TASTE_LEANINGS = new Set(['like', 'dislike', 'curious']);
const TASTE_CONFIDENCE = new Set(['emerging', 'stable', 'strong']);
const CREATIVE_DRAFT_KINDS = new Set(['journal', 'photo', 'voice', 'status']);
const SHARED_EXPERIENCE_TYPES = new Set(['anniversary', 'promise', 'plan', 'inside-joke']);
const REFLECTION_KINDS = new Set(['pace', 'retry', 'rest', 'repair', 'ask-for-help']);

function sanitizeNumberRecord(value: unknown, allowed: ReadonlySet<string>): Record<string, number> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const output: Record<string, number> = {};
    for (const [key, number] of Object.entries(value)) {
        if (!allowed.has(key) || typeof number !== 'number' || !Number.isFinite(number) || number < 0 || number > 100) continue;
        output[key] = Math.round(number);
        if (Object.keys(output).length >= MAX_STATE_NUMBERS) break;
    }
    return Object.keys(output).length ? output : undefined;
}

function sanitizeTrends(value: unknown): HumanValueTrends | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const input = value as { windowMinutes?: unknown; values?: unknown };
    if (typeof input.windowMinutes !== 'number' || !Number.isFinite(input.windowMinutes) || input.windowMinutes < 1 || input.windowMinutes > 1_440) return undefined;
    if (!input.values || typeof input.values !== 'object' || Array.isArray(input.values)) return undefined;
    const values: HumanValueTrends['values'] = {};
    for (const [key, delta] of Object.entries(input.values)) {
        if (!TREND_KEYS.has(key) || typeof delta !== 'number' || !Number.isFinite(delta) || delta < -100 || delta > 100 || Math.abs(delta) < 0.5) continue;
        values[key as keyof HumanValueTrends['values']] = Math.round(delta * 10) / 10;
    }
    return Object.keys(values).length ? { windowMinutes: Math.round(input.windowMinutes), values } : undefined;
}

function sanitizePhotoDrafts(value: unknown): DshState['photoDrafts'] | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const input = value as Record<string, unknown>;
    const count = (key: string) => Number.isInteger(input[key]) && Number(input[key]) >= 0 && Number(input[key]) <= 10_000 ? Number(input[key]) : undefined;
    const pending = count('pending');
    const approved = count('approved');
    const rejected = count('rejected');
    if (pending === undefined || approved === undefined || rejected === undefined) return undefined;
    const lastKind = ['cat', 'food', 'desk', 'view'].includes(String(input.lastKind)) ? input.lastKind as NonNullable<DshState['photoDrafts']>['lastKind'] : undefined;
    const lastStatus = ['pending_review', 'approved', 'rejected'].includes(String(input.lastStatus)) ? input.lastStatus as NonNullable<DshState['photoDrafts']>['lastStatus'] : undefined;
    return { pending, approved, rejected, ...(lastKind ? { lastKind } : {}), ...(lastStatus ? { lastStatus } : {}) };
}

function sanitizeDevelopment(value: unknown): DevelopmentSummary | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const input = value as Record<string, unknown>;
    const count = (key: string) => Number.isInteger(input[key]) && Number(input[key]) >= 0 && Number(input[key]) <= 100 ? Number(input[key]) : undefined;
    const activeLifeArcs = count('activeLifeArcs');
    const steadyLifeArcs = count('steadyLifeArcs') ?? 0;
    const stalledLifeArcs = count('stalledLifeArcs') ?? 0;
    const tasteThemes = count('tasteThemes');
    const creativeDrafts = count('creativeDrafts');
    const sharedExperienceKinds = count('sharedExperienceKinds');
    const reflectionLessons = count('reflectionLessons');
    if (activeLifeArcs === undefined || tasteThemes === undefined || creativeDrafts === undefined || sharedExperienceKinds === undefined || reflectionLessons === undefined) return undefined;
    if (!AUTONOMY_MODES.has(input.autonomyMode as DevelopmentSummary['autonomyMode'])
        || !RELATIONSHIP_STAGES.has(input.relationshipStage as DevelopmentSummary['relationshipStage'])
        || !EMOTION_TONES.has(input.emotionTone as DevelopmentSummary['emotionTone'])
        || typeof input.shareReady !== 'boolean') return undefined;
    const shareState = SHARE_STATES.has(input.shareState as DevelopmentSummary['shareState'])
        ? input.shareState as DevelopmentSummary['shareState']
        : input.shareReady ? 'share' : 'none';
    const lifeArcStates = Array.isArray(input.lifeArcStates) ? input.lifeArcStates.flatMap(value => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
        const item = value as Record<string, unknown>;
        return LIFE_ARC_IDS.has(String(item.id)) && LIFE_ARC_STATES.has(String(item.state)) && LIFE_ARC_MOMENTUM.has(String(item.momentum))
            ? [{ id: item.id, state: item.state, momentum: item.momentum } as DevelopmentSummary['lifeArcStates'][number]] : [];
    }).slice(0, 5) : [];
    const tasteSignals = Array.isArray(input.tasteSignals) ? input.tasteSignals.flatMap(value => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
        const item = value as Record<string, unknown>;
        return TASTE_THEMES.has(String(item.theme)) && TASTE_LEANINGS.has(String(item.leaning)) && TASTE_CONFIDENCE.has(String(item.confidence))
            ? [{ theme: item.theme, leaning: item.leaning, confidence: item.confidence } as DevelopmentSummary['tasteSignals'][number]] : [];
    }).slice(0, 6) : [];
    const enumList = <T extends string>(key: string, allowed: ReadonlySet<string>, max: number): T[] => Array.isArray(input[key])
        ? [...new Set(input[key].filter(item => typeof item === 'string' && allowed.has(item)) as T[])].slice(0, max) : [];
    return {
        activeLifeArcs,
        steadyLifeArcs,
        stalledLifeArcs,
        autonomyMode: input.autonomyMode as DevelopmentSummary['autonomyMode'],
        relationshipStage: input.relationshipStage as DevelopmentSummary['relationshipStage'],
        emotionTone: input.emotionTone as DevelopmentSummary['emotionTone'],
        shareReady: input.shareReady,
        shareState,
        tasteThemes,
        creativeDrafts,
        sharedExperienceKinds,
        reflectionLessons,
        lifeArcStates,
        tasteSignals,
        creativeDraftKinds: enumList('creativeDraftKinds', CREATIVE_DRAFT_KINDS, 4),
        sharedExperienceTypes: enumList('sharedExperienceTypes', SHARED_EXPERIENCE_TYPES, 4),
        reflectionKinds: enumList('reflectionKinds', REFLECTION_KINDS, 5),
    };
}

/** DSH 的在线请求和落盘快照共用同一份最小状态白名单。 */
export function sanitizeDshState(state: DshState): DshState {
    const parsedAt = typeof state?.at === 'string' ? Date.parse(state.at) : Number.NaN;
    const needs = sanitizeNumberRecord(state?.needs, NEED_KEYS);
    const values = sanitizeNumberRecord(state?.values, VALUE_KEYS);
    const relationship = sanitizeNumberRecord(state?.relationship, RELATIONSHIP_KEYS);
    const development = sanitizeDevelopment(state?.development);
    const trends = sanitizeTrends(state?.trends);
    const recentEvents = Array.isArray(state?.recentEvents)
        ? state.recentEvents.filter(event => typeof event === 'string' && STATE_KEY_RE.test(event)).slice(-8)
        : [];
    const photoDrafts = sanitizePhotoDrafts(state?.photoDrafts);
    return {
        at: Number.isFinite(parsedAt) ? new Date(parsedAt).toISOString() : '',
        ...(typeof state?.tier === 'string' && STATE_KEY_RE.test(state.tier) ? { tier: state.tier } : {}),
        ...(needs ? { needs } : {}),
        ...(values ? { values: values as DshState['values'] } : {}),
        ...(relationship ? { relationship: relationship as DshState['relationship'] } : {}),
        ...(development ? { development } : {}),
        ...(trends ? { trends } : {}),
        ...(recentEvents.length ? { recentEvents } : {}),
        ...(photoDrafts ? { photoDrafts } : {}),
        ...(state?.bodyReadouts ? { bodyReadouts: state.bodyReadouts } : {}),
    };
}

/** 从外部输入中移除常见的身份和凭据字段；调用者仍应优先传入已脱敏内容。 */
export function sanitizeDshQuestion(question: string): string {
    return question
        .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1<redacted>@')
        .replace(/\b(authorization|proxy-authorization)\s*[:=]\s*(?:(?:bearer|basic)\s+)?[^\s,，;；]+/gi, '$1=<redacted>')
        .replace(/\b(cookie|set-cookie|session(?:id)?|refresh[_-]?token)\s*[:=]\s*[^\s,，;；]+/gi, '$1=<redacted>')
        .replace(/(qq|user|uid|id|账号|号码)\s*[:：]?\s*\d{5,}/gi, '$1=<redacted>')
        .replace(/([?&](?:api[_-]?key|access[_-]?token|token|secret|password)=)[^&#\s,，;；]+/gi, '$1<redacted>')
        .replace(/(sk-|api[_-]?key|token|password|密码)\s*[:：=]?\s*[^\s,，;；&#]+/gi, '$1=<redacted>')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 2000);
}

/** 给 QQ 负责人看的探针错误摘要：隐藏凭据和 URL 查询串，避免把上游原文直接发进聊天。 */
export function sanitizeDshError(error: unknown): string {
    const text = error instanceof Error ? error.message : String(error);
    return sanitizeDshQuestion(text).slice(0, 160) || '未知错误';
}

function stateText(state: DshState | undefined): string {
    if (!state) return '状态：未提供（只做抽象建议，不推断她的现实情况）。';
    const safe = sanitizeDshState(state);
    const lines = ['以下状态只用于内部判断；不要在回复里复述字段名、等号数值或分数。', `时间：${safe.at || '未提供'}`];
    if (safe.tier) lines.push(`关系档位：${safe.tier}`);
    if (safe.needs) lines.push(`需要值：${Object.entries(safe.needs).map(([key, value]) => `${key}=${value}`).join('，')}`);
    if (safe.values) lines.push(`真人式状态：${Object.entries(safe.values).map(([key, value]) => `${key}=${value}`).join('，')}`);
    if (safe.relationship) lines.push(`关系状态：${Object.entries(safe.relationship).map(([key, value]) => `${key}=${value}`).join('，')}`);
    if (safe.development) {
        const autonomy = { recover: '先恢复', focus: '先处理要紧的事', explore: '愿意探索', connect: '愿意靠近', maintain: '保持节奏' } as const;
        const relationship = { guarded: '谨慎熟悉', warming: '逐渐靠近', secure: '关系稳定', strained: '仍有别扭', repairing: '正在修复' } as const;
        const emotion = { bright: '明亮', steady: '平稳', low: '偏低', tense: '紧绷', recovering: '缓慢恢复' } as const;
        lines.push(`成长摘要：活跃人生线 ${safe.development.activeLifeArcs}，自主倾向 ${autonomy[safe.development.autonomyMode]}，关系 ${relationship[safe.development.relationshipStage]}，情绪 ${emotion[safe.development.emotionTone]}，待审核创作 ${safe.development.creativeDrafts}`);
    }
    if (safe.trends) lines.push(`最近 ${safe.trends.windowMinutes} 分钟变化：${Object.entries(safe.trends.values).map(([key, value]) => `${key}=${Number(value) > 0 ? '+' : ''}${value}`).join('，')}`);
    if (safe.recentEvents?.length) lines.push(`最近事件（仅类型摘要）：${safe.recentEvents.join('、')}`);
    if (safe.photoDrafts) {
        const kindNames = { cat: catName(), food: '食物', desk: '书桌', view: '窗外' } as const;
        const statusNames = { pending_review: '待审核', approved: '已通过', rejected: '已拒绝' } as const;
        const latest = safe.photoDrafts.lastKind && safe.photoDrafts.lastStatus ? `；最近是${kindNames[safe.photoDrafts.lastKind]}（${statusNames[safe.photoDrafts.lastStatus]}）` : '';
        lines.push(`AI 照片草稿：待审核 ${safe.photoDrafts.pending}，已通过 ${safe.photoDrafts.approved}，已拒绝 ${safe.photoDrafts.rejected}${latest}`);
    }
    return lines.join('\n');
}

function voiceText(voice: DshVoice | undefined): string {
    if (!voice) return '语气：沿用普通、自然、克制的中文私聊口吻，不自称系统。';
    const lines = ['语气档案（只用于措辞，不用于推断现实身份）：'];
    if (voice.name) lines.push(`名字：${sanitizeDshQuestion(voice.name).slice(0, 80)}`);
    if (voice.description) lines.push(`角色描述：${sanitizeDshQuestion(voice.description).slice(0, 700)}`);
    if (voice.personality) lines.push(`性格和说话方式：${sanitizeDshQuestion(voice.personality).slice(0, 900)}`);
    return lines.join('\n');
}

function turnsText(turns: readonly DshConversationTurn[] | undefined): string {
    const safe = (turns ?? []).slice(-6).map(turn => ({
        role: turn.role === 'assistant' ? '她' : '他',
        content: sanitizeDshQuestion(turn.content).slice(0, 500),
    })).filter(turn => turn.content);
    if (!safe.length) return '最近 QQ 对话：未提供。';
    return `最近 QQ 对话（本次明确咨询才提供，最多 6 条，已截短）：\n${safe.map(turn => `${turn.role}：${turn.content}`).join('\n')}`;
}

/** 创建一个显式、可测试的 DSH API 连接。它不会自动把建议写回聊天或世界账。 */
export function createDshLink(options: LlmOptions, deps: DshLinkDeps = {}): DshLink {
    const now = deps.now ?? Date.now;
    const probeOptions: LlmOptions = {
        ...options,
        temperature: 0,
        maxTokens: Math.min(options.maxTokens, 8),
        extraBody: { ...options.extraBody, thinking: { type: 'disabled' } },
    };
    const adviseOptions: LlmOptions = {
        ...options,
        temperature: Math.min(options.temperature, 0.4),
        maxTokens: Math.min(options.maxTokens, 500),
        extraBody: { ...options.extraBody, thinking: { type: 'disabled' } },
    };
    return {
        model: options.model,
        async probe(): Promise<DshProbeResult> {
            const started = now();
            try {
                const reply = await chatCompletion(probeOptions, [{ role: 'system', content: PROBE_SYSTEM }, { role: 'user', content: 'ping' }], { ...deps, purpose: 'background' });
                if (!/^OK[.!。！]?$/i.test(reply.trim())) throw new Error(`探针返回异常：${reply.slice(0, 80)}`);
                return { ok: true, at: new Date(now()).toISOString(), model: options.model, latencyMs: Math.max(0, now() - started) };
            } catch (error) {
                return { ok: false, at: new Date(now()).toISOString(), model: options.model, latencyMs: Math.max(0, now() - started), error: error instanceof Error ? error.message : String(error) };
            }
        },
        async advise(request: DshAdviceRequest): Promise<string> {
            const question = sanitizeDshQuestion(request.question);
            if (!question) throw new Error('DSH 问题不能为空');
            const prompt = `问题：${question}\n\n${stateText(request.state)}\n\n${voiceText(request.voice)}\n\n${turnsText(request.recentTurns)}\n\n直接回复这一次 QQ 咨询，最多 5 个短气泡，每个不超过 80 字。`;
            return chatCompletion(adviseOptions, [{ role: 'system', content: ADVISOR_SYSTEM }, { role: 'user', content: prompt }], { ...deps, purpose: 'background' });
        },
    };
}

/** 给 CLI / 测试使用的最小依赖构造器，避免把环境变量或 key 写入日志。 */
export function dshOptionsFromLlm(llm: LlmOptions, overrides: Partial<Pick<LlmOptions, 'baseUrl' | 'model' | 'timeoutMs'>> = {}): LlmOptions {
    return { ...llm, ...overrides };
}

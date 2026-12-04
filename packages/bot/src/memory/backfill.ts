// 补回漏掉的消息：bot 停着或和 NapCat 断开期间的私聊，连上后从 NapCat 拉最近的记录补进聊天记录。
//
// 对照 vendor/NapCatQQ/packages/napcat-onebot/action/go-cqhttp/GetFriendMsgHistory.ts：
//   - 不带 message_seq 时取最新的 count 条，从旧到新
//   - message_id 是 md5(msgId|chatType|peerUid) 的前 31 位（napcat-common/src/message-unique.ts），
//     NapCat 重启后不变，和事件/ACK一致，但可能碰撞或重用；明确来源还要比较角色、源秒、real_seq。
//   - 小号自己发的消息 post_type 为 message_sent，sender.user_id 是小号自己
//
// 只补比本地最后一条更新的消息：漏掉的只会出现在最后一条之后。
// （bot 运行期间小号在手机上手动发的消息不会推给 bot，也不在这里补，它们比本地最后一条旧。）

import { sameMessage, sourceMessageSeq, type StoredMessage } from './history.ts';
import { isDesktopManualMessage, segmentsToText, type ForwardLookup, type QuoteLookup, type Segment } from '../platform/onebot.ts';
import { OPS_NOTICE_PREFIX } from '.././ops/alert-qq.ts';
import { stateObject, stateTimestamp } from './state-schema.ts';
import { catchUpParamsLogLine, loadCatchUpParams, type CatchUpParams, type CatchUpParamsResult } from '../../../../dsh-plugins/dsh-qqbot-services/catch-up-params.mjs';

// 一页几条、最多几页、翻页最多多久、多久以内还接话：补回预算表（硬编码改造第八批，dsh-plugins/dsh-qqbot-services/catch-up-params.mjs，
// 和 DSH 面板、手机桥同一张表、同一个环境变量 QQBOT_CATCH_UP_PARAMS；默认就是原来写死的 20 / 8 / 12 秒 / 3 小时）
export const CATCH_UP_PARAMS_RESULT: CatchUpParamsResult = loadCatchUpParams(process.env.QQBOT_CATCH_UP_PARAMS);
export const CATCH_UP_PARAMS: CatchUpParams = CATCH_UP_PARAMS_RESULT.values;
/** 调过或文件不对时那一行日志；全部默认时 undefined（不记） */
export const catchUpParamsLine = (): string | undefined => catchUpParamsLogLine(CATCH_UP_PARAMS_RESULT);
export const BACKFILL_COUNT = CATCH_UP_PARAMS.qqBackfillPageSize;

/** 最后一条没回的消息在这段时间内才回复，更早的只补记录（时间感知在 M3 之前，隔太久再接话会很怪） */
export const CATCH_UP_WINDOW_MS = CATCH_UP_PARAMS.qqCatchUpReplyMs;
const CATCH_UP_FUTURE_GRACE_MS = 60_000;

export interface HistoryMessage {
    message_id: number;
    /** 秒 */
    time: number;
    real_seq?: string;
    user_id?: number;
    sender?: { user_id?: number };
    message: Segment[] | string;
}

export interface HistoryCursor {
    before: number;
    reverse: boolean;
}

/** 只从 NapCat 本轮返回的消息翻页，避免重启前缓存的短 ID 已失效。 */
export async function readReconnectHistory(
    read: (count: number, cursor?: HistoryCursor) => Promise<HistoryMessage[]>,
    anchor: StoredMessage | undefined,
    selfId: number,
    stopped: () => boolean,
    budget: Pick<CatchUpParams, 'qqBackfillPageSize' | 'qqBackfillPages' | 'qqBackfillBudgetMs'> = CATCH_UP_PARAMS,
): Promise<{ rows: HistoryMessage[]; incomplete: boolean }> {
    const pageSize = budget.qqBackfillPageSize;
    const first = await read(pageSize);
    const oldestFirst = (rows: HistoryMessage[]) => rows.filter(validHistoryMessage).sort((a, b) => a.time - b.time);
    let rows = oldestFirst(first);
    if (!anchor || first.length < pageSize) return { rows, incomplete: false };
    const sender = (row: HistoryMessage) => row.sender?.user_id ?? row.user_id;
    const source = (row: HistoryMessage) => ({
        messageId: row.message_id, role: sender(row) === selfId ? 'assistant' as const : 'user' as const,
        time: new Date(row.time * 1000).toISOString(), sourceTime: row.time, messageSeq: sourceMessageSeq(row.real_seq),
    });
    const reached = () => rows.some(row => sameMessage(anchor, source(row)))
        || rows.some(row => row.time < Math.floor(Date.parse(anchor.time) / 1000));
    let reverse = false;
    const deadline = Date.now() + budget.qqBackfillBudgetMs;
    for (let page = 1; page < budget.qqBackfillPages && !reached() && !stopped(); page++) {
        const boundary = rows[0];
        if (!boundary?.message_id) break;
        const older = async (direction: boolean) => {
            const remaining = deadline - Date.now();
            if (remaining <= 0) return [];
            let timer: NodeJS.Timeout | undefined;
            const bounded = new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('历史补回分页超时')), remaining);
            });
            let batch: HistoryMessage[];
            try {
                batch = oldestFirst(await Promise.race([read(pageSize, { before: boundary.message_id, reverse: direction }), bounded]));
            } finally { clearTimeout(timer); }
            const index = batch.findIndex(row => sameMessage(source(boundary), source(row)) && sender(row) === sender(boundary));
            return index > 0 ? batch.slice(0, index) : [];
        };
        try {
            let prefix = await older(reverse);
            if (!prefix.length && page === 1 && !stopped()) {
                reverse = !reverse;
                prefix = await older(reverse);
            }
            if (!prefix.length || sameMessage(source(prefix[0]!), source(boundary))) break;
            rows = [...prefix, ...rows];
        } catch { break; }
    }
    return { rows, incomplete: !reached() };
}

/** QQ历史是外部输入。单条坏记录不能让完整补回在toISOString/map处中断。 */
function validHistoryMessage(value: unknown): value is HistoryMessage {
    if (!stateObject(value) || !Number.isSafeInteger(value.message_id) || Number(value.message_id) < 0 || !Number.isSafeInteger(value.time)) return false;
    const at = new Date(Number(value.time) * 1000);
    if (!Number.isFinite(at.getTime()) || !stateTimestamp(at.toISOString())) return false;
    if (value.user_id !== undefined && (!Number.isSafeInteger(value.user_id) || Number(value.user_id) < 0)) return false;
    if (value.sender !== undefined && (!stateObject(value.sender) || (value.sender.user_id !== undefined && (!Number.isSafeInteger(value.sender.user_id) || Number(value.sender.user_id) < 0)))) return false;
    return typeof value.message === 'string' || (Array.isArray(value.message) && value.message.every(segment => stateObject(segment)
        && typeof segment.type === 'string' && (segment.data === undefined || stateObject(segment.data))));
}

/**
 * NapCat 返回的记录里，本地还没有、且比本地最后一条新的，按时间从旧到新。
 * notBefore：换档的时间（tier-record.ts）。降档后旧记录归档了，本地是空的，不设下限会把 QQ 里换档前的消息又补回来。
 */
export function findMissed(stored: StoredMessage[], fetched: HistoryMessage[], selfId: number, notBefore?: Date): StoredMessage[] {
    return toStored(newerThanStored(stored, fetched, notBefore, selfId), selfId);
}

/** findMissed 的前一半：还没转成文字的原始记录（他发的语音、图片先听一听、看一看再转，ADR 0052） */
export function newerThanStored(stored: StoredMessage[], fetched: HistoryMessage[], notBefore?: Date, selfId?: number): HistoryMessage[] {
    const known = new Map<number, StoredMessage[]>();
    for (const message of stored) if (message.messageId !== undefined) { const rows = known.get(message.messageId) ?? []; rows.push(message); known.set(message.messageId, rows); }
    const last = stored.at(-1);
    const since = last ? Date.parse(last.time) : -Infinity;
    const fetchedIds = new Set<string>();
    return fetched
        .filter(validHistoryMessage)
        .filter(m => !isDesktopManualMessage(m.message, m.sender?.user_id ?? m.user_id, selfId))
        .filter(m => {
            const key = JSON.stringify([m.message_id, m.time, m.sender?.user_id ?? m.user_id, sourceMessageSeq(m.real_seq)]);
            if (fetchedIds.has(key)) return false;
            fetchedIds.add(key); return true;
        })
        .filter(m => !(known.get(m.message_id) ?? []).some(row => sameMessage(row, {
            messageId: m.message_id, role: selfId === undefined ? row.role : (m.sender?.user_id ?? m.user_id) === selfId ? 'assistant' : 'user',
            time: new Date(m.time * 1000).toISOString(), sourceTime: m.time, messageSeq: sourceMessageSeq(m.real_seq),
        })) && m.time * 1000 >= Math.floor(since / 1000) * 1000)
        // 运维提醒（外网断了 / 恢复了，用她的号发给用户，ops/alert-qq.ts）不是她说的话，不补进聊天记录
        .filter(m => !segmentsToText(m.message).trim().startsWith(OPS_NOTICE_PREFIX))
        .filter(m => !notBefore || m.time * 1000 >= notBefore.getTime())
        .sort((a, b) => a.time - b.time);
}

/** findMissed 的后一半：转成聊天记录里的一条（空的不要） */
export function toStored(messages: HistoryMessage[], selfId: number, quoted?: QuoteLookup, forwarded?: ForwardLookup): StoredMessage[] {
    return messages
        .filter(validHistoryMessage)
        .filter(m => !isDesktopManualMessage(m.message, m.sender?.user_id ?? m.user_id, selfId))
        .map((m): StoredMessage => ({
            time: new Date(m.time * 1000).toISOString(),
            role: (m.sender?.user_id ?? m.user_id) === selfId ? 'assistant' : 'user',
            content: segmentsToText(m.message, quoted, forwarded).trim(),
            messageId: m.message_id,
            ...((m.sender?.user_id ?? m.user_id) === selfId ? { sourceTime: m.time } : {}),
            ...(sourceMessageSeq(m.real_seq) ? { messageSeq: sourceMessageSeq(m.real_seq)! } : {}),
        }))
        .filter(m => m.content);
}

/** 最后一条她说的话之后还有对方的消息，且其中最新一条在窗口内 */
export function shouldCatchUp(stored: StoredMessage[], now: Date, windowMs = CATCH_UP_WINDOW_MS): boolean {
    const lastReply = stored.findLastIndex(m => m.role === 'assistant');
    const unanswered = stored.slice(lastReply + 1).filter(m => m.role === 'user');
    const latest = unanswered.at(-1);
    if (!latest) return false;
    const age = now.getTime() - Date.parse(latest.time);
    // NapCat 和本机允许一分钟校时偏差；明显未来的记录不能被当成“刚才没回”而触发回复。
    return Number.isFinite(age) && age >= -CATCH_UP_FUTURE_GRACE_MS && age <= windowMs;
}

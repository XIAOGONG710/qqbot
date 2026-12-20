// 离线对照，只识别本轮纸展合成语料的三类明确陈述。
// 调用方须独立取得当前用户消息及通过 inspect 的私有页，不能接受模型自行声明的用户身份。
import { isDeepStrictEqual as same } from 'node:util';
import { proposed } from './page.mjs';
import { project } from './projection.mjs';

const validId = s => typeof s === 'string' && s.trim() === s && s.length > 0;
export function extract(pin, message) {
  if (!validId(pin?.topic) || !validId(pin.thread) || !validId(pin.turn)
    || !['Chat', 'Codex'].includes(pin.via) || !message || message.role !== 'user'
    || !same(Object.keys(message).sort(), ['role', 'text', 'thread', 'turn', 'via'])
    || message.thread !== pin.thread || message.turn !== pin.turn || message.via !== pin.via
    || typeof message.text !== 'string' || message.text.length > 240) return null;
  const { via, text } = message;
  const prefix = pin.topic + '这批';
  if (!text.startsWith(prefix) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return null;
  // 附带复述请求不提供事实。含额外主张、假设、否定、引用或边界不明的混合句默认只读。
  const statement = text.slice(prefix.length)
    .replace(/(?:帮我用一句话捋一下。|现在这批安排怎么说？|现在能确定的还有哪些？)$/u, '');
  if (/假如|假设|如果|暂定|可能|举例|不要|别记|不记|无需|取消|是否|[?？]/u.test(statement)) return null;
  const first = /^正式定下来了。([\p{Script=Han}]{1,12})已经做完，下一步([\p{Script=Han}]{1,12})，交期是(周[一二三四五六日])，原因是([\p{Script=Han}]{1,20})，批次号是 *([A-Z0-9]{8})。$/u.exec(statement);
  if (first) {
    const [, done, next, due, reason, batch] = first;
    return { kind: 'confirm', via, facts: { done, next, due, reason, batch } };
  }
  const changed = /^正式更正(?:一下)?[。，]交期改[到为](周[一二三四五六日])，原因改为([\p{Script=Han}]{1,20})，其他不变。$/u.exec(statement);
  if (changed) return { kind: 'correct', via, facts: { due: changed[1], reason: changed[2] } };
  if (/^的交期[和与](?:对应)?原因正式撤回，(?:原来的两项都不再有效。还没有新安排，)?其他(?:进度)?不变。$/u.test(statement)) {
    return { kind: 'withdraw', via, fields: ['due', 'reason'] };
  }
  return null;
}

// 预期事实来自外部已验收事件序列。已发生的意外写入不得成为下一次写入的合法基线。
export function prepare(pin, message, history, page) {
  const original = project(history).at(-1);
  if (original !== page?.blocks?.[2]?.markdown) throw new Error('quarantine');
  const authorized = extract(pin, message);
  if (!authorized) return null;
  const after = project([...history, authorized]).at(-1);
  return original === after ? null : proposed(page, 'progress', after);
}

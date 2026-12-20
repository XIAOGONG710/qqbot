// 仅接受本轮合成进度语法。scope 来自控制端，消息必须是本轮独立取得的用户原话。
import { extract } from '../round18/intent.mjs';

const validId = text => typeof text === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(text);
export const validTopic = text => typeof text === 'string' && /^[\p{Script=Han}A-Za-z0-9]{2,32}$/u.test(text);

export function propose(scope, message) {
  if (!scope || Object.keys(scope).sort().join() !== 'thread,topic,turn,via'
    || !validTopic(scope.topic) || !validId(scope.thread) || !validId(scope.turn)) return null;
  const edit = extract(scope, message);
  if (!edit) return null;
  const uncertain = /不必|不用|未定|未确|未决|待定|未知|不确定|大概|也许|是否|不保|撤销|先别|保存|写入|记下|用户确认|用户更正|用户撤回/u;
  if (Object.values(edit.facts ?? {}).some(value => uncertain.test(value))) return null;
  return edit;
}

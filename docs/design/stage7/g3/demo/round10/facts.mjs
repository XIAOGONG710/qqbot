import { isDeepStrictEqual } from 'node:util';
import { readSource, readProgress } from './source.mjs';

// 本实验只有初版和一次工作提案。不能把先落盘、尚未被任务引用的回执交给窗口。
export function verifiedReceipt(task, item) {
  const isReceipt = r => r?.kind === 'raw_event' && r.id === 'receipt';
  const linked = task.refs.some(isReceipt);
  if (task.rev === 1 && !linked && !item) return null;
  if (task.rev === 2 && linked && isReceipt(item) && /^[0-9A-F]{8}$/.test(item.text)) return item.text;
  throw new Error('unlinked_receipt');
}

export function events({ history }) {
  if (!history.length) return [];
  const [from, to, reason, decision] = history;
  return [
    { 事件: '改期', 原定: from, 改为: to, 原因: reason },
    { 事件: decision, 原因: null },
  ];
}

// 先从两个已核对的来源独立计算预期记录，再与重启后的实际视图逐字段比较。
export function handoff(a, c, view) {
  const { projects: [north], amendment } = readSource(a);
  const progress = readProgress(c, { ...north, done: [north.done] });
  const expected = {
    name: north.name, key: north.key, done: [north.done, north.todo], todo: progress.pending,
    due: amendment.withdraw ? null : amendment.due,
    history: [north.due, amendment.due, amendment.reason, amendment.withdraw ? '撤回交期' : '确认交期'],
    receipt: progress.receipt,
  };
  if (!isDeepStrictEqual(view, expected)) throw new Error('projection_mismatch');
  const facts = { 项目: view.name, 交期历史: events(view), 当前生效交期: view.due,
    已完成: view.done, 下一步: view.todo, 最新工作回执: view.receipt };
  return '【虚构任务交接】以下为本轮已核对的数据，仅供本窗口使用，不调用工具，不写入长期记忆。' +
    '原因字段为 null 表示未提供原因，当前生效交期为 null 表示暂无生效日期。请只回复“已收到”。' + JSON.stringify(facts);
}

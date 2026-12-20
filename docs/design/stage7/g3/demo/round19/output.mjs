// 仅用于控制端能决定最终输出的进度问答。没有自由文本拼接入口，不能接管原生聊天界面。
import { currentFields } from './writer.mjs';

export async function finishAnswer(file, askedAt, fetchCurrent) {
  const snapshot = await fetchCurrent();
  const { revision, facts, changeId } = currentFields(file, snapshot);
  if (!Number.isSafeInteger(askedAt) || askedAt < 0 || revision < askedAt) throw new Error('older_than_question');
  if (snapshot.page.content.blocks[1].markdown !== '取件柜号：未知') throw new Error('unknown_supplement');
  const result = { revision, refreshed: revision > askedAt };
  if (!revision) return { ...result, text: '尚无已确认的进度，取件柜号未知。' };

  const { done, next, batch, due, reason } = facts;
  const withdrawn = due.status === 'withdrawn' && reason.status === 'withdrawn';
  const required = withdrawn ? [done, next, batch] : [done, next, batch, due, reason];
  if (!required.every(item => item.status === 'confirmed' && item.value)) throw new Error('invalid_view');
  const timing = withdrawn ? '交期和原因已撤回' : '交期是' + due.value + '，原因是' + reason.value;
  return { ...result, text: done.value + '已完成，接下来' + next.value + '。'
    + timing + '，取件柜号未知。批次号 ' + batch.value + '，记录第 ' + revision
    + ' 版，最近变更号 ' + changeId + '。' };
}

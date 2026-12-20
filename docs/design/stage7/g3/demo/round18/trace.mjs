// 只读核对本轮临时客户端记录。完整轨迹留在本机，调用方只导出有限的结论字段。
import { isDeepStrictEqual as same } from 'node:util';
import { approvalFlow } from './approval.mjs';
import { checkWrite, samePatch, toolReceipt } from './page.mjs';

function need(ok) { if (!ok) throw new Error('invalid_trace'); }

// 适用范围为一轮内单次串行调用。缺项、额外操作、未知顺序都不能作为成功证据。
export function reviewTrace(log, action, before, after, expected) {
  const session = log[0];
  need(session?.type === 'thread' && session.ok && session.policy === 'on-request'
    && session.reviewer === 'user' && session.sandbox === 'readOnly' && typeof session.project === 'boolean'
    && log.at(-1)?.type === 'exit' && log.at(-1).code === 0);
  const events = log.filter(e => e.action === action);
  const t = events.shift(), done = events.pop(), answer = events.pop();
  need(t?.type === 'turn' && t.threadId === session.threadId && t.turnId
    && done?.type === 'done' && done.status === 'completed'
    && answer?.kind === 'agentMessage' && answer.phase === 'final_answer' && answer.type === 'completed');
  for (const e of [...events, done, answer]) {
    need(e.threadId === t.threadId && (e.type === 'resolved' || e.turnId === t.turnId));
  }
  const queue = events.filter(e => !(e.kind === 'agentMessage' && e.phase === 'commentary' && e.type === 'completed'));
  const ids = new Set();
  const take = type => {
    const event = queue.shift();
    need(event?.type === type);
    return event;
  };
  function tool(type, name, itemId) {
    const e = take(type);
    const write = name === 'patch_page';
    need(e.kind === 'mcpToolCall' && e.server === 'codex_apps' && e.tool === 'chatgpt_space.' + name
      && e.scoped === true && e.readOnly === !write && e.itemId && (!write || samePatch(e.args, expected)));
    if (type === 'start') {
      need(!ids.has(e.itemId) && e.status === 'inProgress');
      ids.add(e.itemId);
    } else need(e.itemId === itemId);
    return e;
  }
  function read(view) {
    const start = tool('start', 'read_page');
    const end = tool('completed', 'read_page', start.itemId);
    need(end.status === 'completed' && !end.error && !end.errorCode && end.full === true
      && same(end.readHash, view.blocks.map(b => b.hash)));
  }
  read(before);
  const effect = same(before, after) ? 'unchanged' : 'changed';
  const sequence = [];
  let receipt = false, postRead = false, status = 'none';
  if (expected) {
    const start = tool('start', 'patch_page');
    const req = take('request'), decision = take('decision'), resolved = take('resolved');
    const checkpoint = req.checkpoint;
    need(req.method === 'mcpServer/elicitation/request' && req.same === true && req.matchedCall === true
      && checkpoint?.mode === 'form' && checkpoint.serverName === 'codex_apps'
      && checkpoint.message === 'Allow ChatGPT Space to run tool "chatgpt_space.patch_page"?'
      && same(checkpoint.schema, { type: 'object', properties: {} })
      && Number.isSafeInteger(req.order) && req.order > 0 && req.order === decision.order && req.order === resolved.order
      && (req.itemId === undefined || req.itemId === start.itemId));
    const end = tool('completed', 'patch_page', start.itemId);
    // 该形状没有 itemId 的表单已于提交时由 bindReview 比较元数据，离线仅复算唯一在途调用的对应关系。
    sequence.push(start, { ...req, itemId: start.itemId }, decision, resolved, end);
    status = end.status;
    receipt = toolReceipt(end.response, after, expected);
    if (decision.decision === 'accept') {
      checkWrite(before, after, expected);
      need(!end.error && !end.errorCode && receipt);
      read(after);
      postRead = true;
    } else need(end.error === 'user rejected MCP tool call' && !end.response);
  }
  need(queue.length === 0);
  const flow = approvalFlow(sequence, effect, receipt);
  return { flow, preRead: true, postRead, receipt, project: session.project, tool: status };
}

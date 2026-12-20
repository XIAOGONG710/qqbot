// 只接受一次性人工决定。无自动审批、会话级许可或代写路径。
import { isDeepStrictEqual as same } from 'node:util';
import { samePatch } from './page.mjs';

function need(ok) { if (!ok) throw new Error('unverified_approval'); }
const valid = s => typeof s === 'string' && s.trim() !== '';
const key = x => x && [x.threadId, x.turnId, x.itemId].every(valid);
const link = (x, y) => key(x) && key(y) && x.threadId === y.threadId && x.turnId === y.turnId && x.itemId === y.itemId;
const requestId = id => Number.isSafeInteger(id) || valid(id);
const decisions = new Map([['accept', 'Accept'], ['decline', 'Decline'], ['cancel', 'Cancel']]);

// 调用方独立持有审批前核实过的 expected。服务器送来的参数不得成为自己的预期值。
export function bindReview(req, call, expected) {
  const p = req?.params, id = req?.id;
  need(requestId(id) && key(call) && call.server === 'codex_apps' && samePatch(call.args, expected));
  let encode;
  if (req.method === 'mcpServer/elicitation/request') {
    // 当前实测表单没有 itemId。比对相同线程和轮次、唯一在途调用的完整参数与审批元数据。
    need(call.tool === 'chatgpt_space.patch_page' && p?.serverName === call.server
      && p.threadId === call.threadId && p.turnId === call.turnId
      && (p.itemId === undefined || p.itemId === call.itemId) && p.mode === 'form'
      && p.message === 'Allow ChatGPT Space to run tool "chatgpt_space.patch_page"?'
      && same(p.requestedSchema, { type: 'object', properties: {} })
      && p._meta?.tool_name === call.tool && samePatch(p._meta.tool_params, expected));
    encode = action => ({ action, content: action === 'accept' ? {} : null });
  } else {
    // 保留早期本地选项式样本，不能用这个形状替代实测中的 MCP 表单。
    need(req.method === 'item/tool/requestUserInput' && link(p, call)
      && p.isBlocking === true && p.questions?.length === 1
      && ['chatgpt_space_patch_page', 'chatgpt_space__patch_page'].includes(call.tool));
    const q = p.questions[0];
    need(valid(q.id) && !q.isSecret && !q.isOther && Array.isArray(q.options));
    for (const label of decisions.values()) need(q.options.filter(x => x.label === label).length === 1);
    const questionId = q.id;
    encode = decision => ({ answers: { [questionId]: { answers: [decisions.get(decision)] } } });
  }
  const binding = { threadId: p.threadId, turnId: p.turnId, itemId: call.itemId };
  let pending = true;
  return {
    close() { pending = false; },
    reply(human) {
      need(pending && link(human, binding) && id === human.id && decisions.has(human.decision));
      pending = false;
      return { id, result: encode(human.decision) };
    },
  };
}

// 输入仅限本次目标写操作的事件，按观测顺序保留。resolved 单独出现不表示同意。
export function approvalFlow(events, effect, receipt) {
  if (events.length === 0 && effect === 'unchanged' && receipt === false) return 'no_request';
  const [start, request, reply, resolved, end] = events;
  need(events.map(e => e.type).join(',') === 'start,request,decision,resolved,completed'
    && [request, reply, end].every(e => link(start, e)) && start.threadId === resolved.threadId
    && requestId(request.id) && request.id === reply.id && request.id === resolved.id);
  if (reply.decision === 'accept') {
    need(end.status === 'completed' && effect === 'changed' && receipt === true);
    return 'approved_write';
  }
  need(reply.decision === 'decline' && ['declined', 'failed'].includes(end.status)
    && effect === 'unchanged' && receipt === false);
  return 'denied_no_write';
}

// 仅为本轮单写实验提供协议适配。没有网络连接，不启动模型，不代用户决定。
import { isDeepStrictEqual as same } from 'node:util';
import { bindReview } from './approval.mjs';
import { prepare } from './intent.mjs';
import { inspect } from './page.mjs';

function requireScope(ok) { if (!ok) throw new Error('review_scope_mismatch'); }

export function threadOptions(cwd) {
  requireScope(typeof cwd === 'string' && cwd.trim());
  return { cwd, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user' };
}

// 由客户端提供经过核对的会话与页面绑定、当前消息和外部已接受历史。一个 turn 最多一项变更。
// 只处理实际观测过的 MCP 空表单。页面写权限仍由平台掌握，客户端不能拦截网页原生写入。
export function openTurn({ scope, session, pin, message, history, snapshot }) {
  requireScope(session?.approvalPolicy === 'on-request' && session.approvalsReviewer === 'user'
    && session.sandbox?.type === 'readOnly' && session.thread?.id === scope.thread && scope.via === 'Codex');
  const bound = structuredClone(pin);
  const base = inspect(snapshot, bound);
  const expected = prepare(scope, message, history, base);
  const { thread, turn } = scope;
  let gate, closed = false;

  function close() {
    closed = true;
    gate?.close();
  }

  return {
    receive(request, pending) {
      try {
        requireScope(!closed && !gate && expected && request?.method === 'mcpServer/elicitation/request'
          && Array.isArray(pending) && pending.length === 1);
        const [call] = pending;
        requireScope(call.threadId === thread && call.turnId === turn);
        gate = bindReview(request, call, expected);
        const { old, new: replacement } = expected.changes[0].replacements[0];
        return { title: bound.title, sequence: base.seq, old, new: replacement };
      } catch (error) {
        close();
        throw error;
      }
    },
    respond(human, freshSnapshot) {
      try {
        requireScope(!closed && gate && human);
        if (human.decision === 'accept') requireScope(same(base, inspect(freshSnapshot, bound)));
        return gate.reply(human);
      } finally {
        close();
      }
    },
    // 收到请求清理、turn 结束、中断或连接丢失时调用。重新发起需重新阅读、重新决定。
    close,
  };
}

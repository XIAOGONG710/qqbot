// 仅用于本轮 App Server 出口。工具能力以 thread/start 的实际返回为准。
const id = s => typeof s === 'string' && s.trim().length > 0;

export function bindThread(session) {
  if (!id(session?.thread?.id) || session.thread.ephemeral !== true || session.isolatedDynamicTools !== true
    || session.sandbox?.type !== 'readOnly' || session.sandbox.networkAccess !== false
    || session.approvalPolicy !== 'on-request' || session.approvalsReviewer !== 'user'
    || !Array.isArray(session.instructionSources) || session.instructionSources.length) {
    throw new Error('not_isolated');
  }
  return session.thread.id;
}

// entries 只收集 item/completed 的用户输入事件，计划发出的文本不单独作为用户输入证据。
export function bindTurn(scope, entries, original) {
  const entry = entries?.[0], input = entry?.item?.content?.[0];
  if (scope?.via !== 'Codex' || !id(scope.turn) || !id(scope.thread) || !Array.isArray(entries)
    || entries.length !== 1 || entry?.threadId !== scope.thread || entry.turnId !== scope.turn
    || entry.item?.type !== 'userMessage' || !id(entry.item.id) || !Array.isArray(entry.item.content)
    || entry.item.content.length !== 1 || input?.type !== 'text' || !id(original) || input.text !== original) {
    throw new Error('input_mismatch');
  }
  const { thread, turn, via } = scope;
  return { scope, message: { role: 'user', text: input.text, via, thread, turn } };
}

// 状态迁移白名单（与 state-transitions.md 逐条对应）
// 作用：Schema 只能校验「状态值合法」，不能校验「迁移合法」；这里补上迁移这一层，
// 供实验层与测试共用。未列出的迁移一律 invalid_transition。

const T = (from, to) => `${from}->${to}`;

export const ALLOWED = {
  claim: new Set([
    T('active', 'superseded'), T('active', 'disputed'), T('active', 'retracted'),
    T('active', 'sealed'), T('disputed', 'active'), T('disputed', 'retracted'),
    T('disputed', 'superseded'),
  ]),
  episode: new Set([T('active', 'superseded'), T('active', 'retracted')]),
  authorization: new Set([
    T('pending', 'active'), T('pending', 'revoked'),
    T('active', 'revoked'), T('active', 'expired'),
  ]),
  retraction: new Set([
    T('pending', 'revoking'), T('revoking', 'withdrawn'), T('revoking', 'destroying'),
    T('destroying', 'destroyed'), T('failed', 'destroying'),
  ]),
  task: new Set([
    T('open', 'leased'), T('leased', 'leased'), T('leased', 'running'),
    T('running', 'submitted'), T('leased', 'submitted'),
    T('submitted', 'accepted'), T('submitted', 'failed'),
  ]),
  external_action: new Set([
    T('proposed', 'sent'), T('sent', 'succeeded'), T('sent', 'failed'), T('sent', 'irreversible'),
  ]),
};

// 任意未完成 → failed 的例外：撤回事务
const ANY_TO_FAILED = new Set(['pending', 'revoking', 'destroying']);

export function checkTransition(kind, from, to) {
  if (!ALLOWED[kind]) return { ok: false, reason: 'unknown-kind' };
  if (kind === 'retraction' && to === 'failed' && ANY_TO_FAILED.has(from)) return { ok: true };
  if (ALLOWED[kind].has(T(from, to))) return { ok: true };
  return { ok: false, reason: 'invalid_transition' };
}

// 终态：不能再出发
export const TERMINAL = {
  claim: new Set(['retracted']),
  episode: new Set(['retracted']),
  authorization: new Set(['revoked', 'expired']),
  retraction: new Set(['withdrawn', 'destroyed']),
  task: new Set(['accepted', 'failed']),
  external_action: new Set(['succeeded', 'failed', 'irreversible']),
};

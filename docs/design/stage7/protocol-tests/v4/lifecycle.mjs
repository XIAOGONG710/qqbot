// 生命周期边表（第四轮）。与 records.schema.json 的 status/state 枚举一一对应。
// 每条边显式列出，不做「除了终态都允许」这类反推。

export const EDGES = {
  claim: {
    states: ['active', 'disputed', 'superseded', 'retracted', 'sealed'],
    edges: [
      ['active', 'disputed'],
      ['disputed', 'active'],
      ['active', 'superseded'],
      ['active', 'sealed'],
      ['disputed', 'superseded'],
      ['disputed', 'retracted'],
      ['active', 'retracted'],
    ],
  },
  episode: {
    states: ['active', 'superseded', 'retracted'],
    edges: [
      ['active', 'superseded'],
      ['active', 'retracted'],
    ],
  },
  identity: {
    states: ['active', 'archived'],
    edges: [['active', 'archived']],
  },
  authorization: {
    states: ['pending', 'active', 'revoked', 'expired'],
    edges: [
      ['pending', 'active'],
      ['pending', 'revoked'],
      ['active', 'revoked'],
      ['active', 'expired'],
    ],
  },
  retraction: {
    states: ['pending', 'revoking', 'withdrawn', 'failed', 'destroying', 'destroyed', 'superseded'],
    edges: [
      ['pending', 'revoking'],
      ['pending', 'failed'],
      ['pending', 'withdrawn'],
      ['revoking', 'destroying'],
      ['revoking', 'failed'],
      ['destroying', 'destroyed'],
      ['destroying', 'failed'],
      ['failed', 'revoking'],
      ['failed', 'withdrawn'],
      ['revoking', 'withdrawn'],
      ['withdrawn', 'superseded'],
    ],
  },
  task: {
    states: ['open', 'leased', 'running', 'submitted', 'accepted', 'failed'],
    edges: [
      ['open', 'leased'],
      ['leased', 'running'],
      ['leased', 'failed'],
      ['running', 'submitted'],
      ['running', 'failed'],
      ['submitted', 'accepted'],
      ['submitted', 'failed'],
      ['failed', 'leased'],
    ],
  },
  // 无状态字段的类型；op=create 只能建一次，op=update 只能走 append。
  stateless: {
    states: [],
    edges: [],
  },
};

export const STATELESS_KINDS = [
  'raw_event',
  'confirmation',
  'correction',
  'identity',
  'relation',
  'persona_delta',
  'stance',
  'source',
  'revision',
  'error_log',
  'entity',
  'external_action',
  'sync_ack',
  'device',
  'retraction',
];

export function canTransition(kind, from, to) {
  const row = EDGES[kind];
  if (!row) return false;
  return row.edges.some(([a, b]) => a === from && b === to);
}

export function allStates(kind) {
  return EDGES[kind]?.states ?? [];
}

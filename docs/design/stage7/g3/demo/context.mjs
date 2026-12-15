// 演示层：按权限组装给模拟入口的上下文（确定性模板）。
// 只描述“给模型的上下文里有什么”，不宣称真实模型理解、主观体验连续或原生客户端同步。

const EPISTEMIC_CN = {
  user_confirmed: '用户确认',
  user_correction: '用户纠正',
  model_inference: '模型推断',
};

const HEADERS = {
  identity: '【身份配置】',
  agreements: '【当前有效约定】（用户确认/纠正）',
  tasks: '【任务与待办】',
  sources: '【来源引用】（原文与状态）',
  episodes: '【摘要】',
  shared: '【跨身份授权来源】',
  inferences: '【未确认推断】（不当作事实）',
  disputes: '【争议】',
  history: '【历史（已替代/已撤回）】',
};

const SECTION_ORDER = ['identity', 'agreements', 'tasks', 'sources', 'episodes', 'shared', 'inferences', 'disputes', 'history'];

function statusOf(r) {
  if (r.kind === 'task') return r.payload?.state ?? r.state ?? r.status ?? 'open';
  return r.payload?.status ?? r.state ?? r.status ?? null;
}

export function buildContext({ owner, records, capabilities = [], budgetChars = 1800, sharedSources = [], allowedTopics = null }) {
  const all = (records ?? []).filter((r) => r && r.kind);
  const targetOf = (r) => (r.kind === 'retraction' ? r.payload?.target : null);
  const retracted = new Set();
  for (const r of all) {
    const t = targetOf(r);
    if (t) retracted.add(`${t.kind}:${t.id}`);
  }
  const inScope = (r) => {
    if (['identity', 'authorization', 'retraction'].includes(r.kind)) return true;
    const t = r.payload?.topic;
    if (!allowedTopics || t === undefined || t === null) return true;
    return allowedTopics.includes(t);
  };
  const scoped = all.filter(inScope);
  const byKey = new Map(scoped.map((r) => [`${r.kind}:${r.id}`, r]));
  const get = (kind, id) => byKey.get(`${kind}:${id}`);
  const isRetracted = (kind, id) => retracted.has(`${kind}:${id}`);
  const isReadable = (r) => (r.readable === false ? false : !isRetracted(r.kind, r.id) && r.kind !== 'retraction');

  const identityRec = get('identity', owner) ?? scoped.find((r) => r.kind === 'identity');
  const identity = {
    owner: identityRec?.id ?? owner,
    configVersion: identityRec?.payload?.config_version ?? 1,
    change: identityRec?.payload?.change ?? null,
    approvedBy: identityRec?.payload?.approved_by ?? null,
    rev: identityRec?.rev ?? 0,
    authEpoch: identityRec?.payload?.auth_epoch ?? 0,
  };

  const claimRecs = scoped.filter((r) => r.kind === 'claim');
  const claimView = (r) => {
    const p = r.payload ?? {};
    const status = statusOf(r);
    const statement = p.statement ?? [p.subject, p.predicate, p.object].filter(Boolean).join(' ');
    return {
      id: r.id,
      status,
      epistemic: p.epistemic ?? 'unspecified',
      evidence: Array.isArray(p.evidence) ? [...p.evidence] : [],
      reason: p.reason ?? null,
      statement,
      retracted: isRetracted('claim', r.id),
      seq: r.seq ?? null,
    };
  };
  const claims = claimRecs.map(claimView);
  const agreements = claims.filter((c) => !c.retracted && c.status === 'active' && ['user_confirmed', 'user_correction'].includes(c.epistemic));
  const inferences = claims.filter((c) => !c.retracted && c.status === 'active' && c.epistemic === 'model_inference');
  const disputes = claims.filter((c) => !c.retracted && c.status === 'disputed');
  const history = claims.filter((c) => c.retracted || ['superseded', 'retracted', 'sealed'].includes(c.status));

  const tasks = scoped.filter((r) => r.kind === 'task').map((r) => ({
    id: r.id,
    goal: r.payload?.goal ?? '',
    state: statusOf(r),
    completed: Array.isArray(r.payload?.completed) ? [...r.payload.completed] : [],
    pending: Array.isArray(r.payload?.pending) ? [...r.payload.pending] : [],
    topic: r.payload?.topic ?? null,
  }));

  const episodes = scoped.filter((r) => r.kind === 'episode').map((r) => ({
    id: r.id,
    summary: r.payload?.summary ?? '',
    events: Array.isArray(r.payload?.events) ? [...r.payload.events] : [],
    state: r.payload?.state ?? r.state ?? null,
    retracted: isRetracted('episode', r.id),
  }));

  const rawRecs = scoped.filter((r) => r.kind === 'raw_event');
  const sources = rawRecs.map((r) => {
    const p = r.payload ?? {};
    const attachments = Array.isArray(p.content?.attachments)
      ? p.content.attachments.map((a) => ({ name: a.name, status: a.status ?? 'unknown' }))
      : [];
    return {
      id: r.id,
      sourceId: p.source_id ?? r.id,
      sourceSeq: p.source_seq ?? null,
      time: p.event_time,
      topic: p.topic ?? null,
      channel: p.channel ?? null,
      exportId: p.source?.export_id ?? null,
      digest: p.digest ?? null,
      text: p.content?.text ?? '',
      attachments,
      readable: isReadable(r),
      retracted: isRetracted('raw_event', r.id),
    };
  }).sort((a, b) => String(a.time ?? '').localeCompare(String(b.time ?? '')) || String(a.sourceSeq ?? '').localeCompare(String(b.sourceSeq ?? '')));

  // 被有效约定引用的来源排前面
  const referenced = new Set();
  for (const c of agreements) for (const e of c.evidence) referenced.add(e);

  const lines = []; // {section, priority, order, text}
  let order = 0;
  const add = (section, priority, text) => { lines.push({ section, priority, order: order++, text }); };

  add('identity', 0, `身份 owner=${identity.owner}，身份配置版本 v${identity.configVersion}（identity rev=${identity.rev}，auth_epoch=${identity.authEpoch}）${identity.change ? `，变更：${identity.change}` : ''}${identity.approvedBy ? `（显式批准：${identity.approvedBy}）` : ''}`);
  add('identity', 0, `入口能力：${capabilities.length ? capabilities.join('、') : '（未声明）'}`);

  for (const c of agreements) {
    add('agreements', 1, `- ${c.statement}（${EPISTEMIC_CN[c.epistemic] ?? c.epistemic}，来源：${c.evidence.join('、') || '无'}${c.reason ? `，原因：${c.reason}` : ''}）`);
  }
  for (const t of tasks) {
    add('tasks', 2, `- [${t.id}] ${t.goal}｜状态：${t.state}｜已完成：${t.completed.length ? t.completed.join('、') : '无'}｜未完成：${t.pending.length ? t.pending.join('、') : '无'}`);
  }
  for (const s of sources) {
    const pri = referenced.has(s.id) || referenced.has(s.sourceId) ? 3 : 8;
    const attachments = s.attachments.length ? `；附件占位：${s.attachments.map((a) => `${a.name}（${a.status === 'unknown' ? '状态未知' : a.status}）`).join('、')}` : '';
    if (!s.readable) {
      if (s.retracted) add('history', 9, `- 来源 ${s.id} 已撤回：原文隐藏`);
      else add('sources', pri, `- 来源 ${s.id} 不可读（不拼造原文）${attachments}`);
      continue;
    }
    const tag = s.exportId && s.exportId !== 'export-v1' ? `，快照 ${s.exportId}` : '';
    add('sources', pri, `- ${s.id}（${s.time}${s.channel ? `，${s.channel}` : ''}${tag}）：${s.text}${attachments}`);
  }
  for (const e of episodes) {
    if (e.retracted) add('history', 9, `- 摘要 ${e.id} 已撤回：内容隐藏`);
    else add('episodes', 4, `- [${e.id}] ${e.summary}（来源：${e.events.join('、')}）`);
  }
  for (const s of sharedSources) {
    const p = s.record?.payload ?? {};
    const txt = s.record?.readable === false ? '不可读' : (p.content?.text ?? p.summary ?? '');
    add('shared', 5, `- ${s.owner}/${s.kind}:${s.id}：${txt}（授权只读）`);
  }
  for (const c of inferences) {
    add('inferences', 6, `- ${c.statement}（模型推断，状态 ${c.status}，来源：${c.evidence.join('、') || '无'}）`);
  }
  for (const c of disputes) {
    add('disputes', 7, `- ${c.statement}（争议中，来源：${c.evidence.join('、') || '无'}）`);
  }
  for (const c of history) {
    if (c.retracted || c.status === 'retracted') add('history', 9, `- 约定 ${c.id} 已撤回：内容隐藏`);
    else add('history', 9, `- ${c.statement}（${c.status}，来源：${c.evidence.join('、') || '无'}）`);
  }

  const budget = Math.max(0, Number(budgetChars) || 0);
  const admitted = new Map(); // section -> lines
  let used = 0;
  let omitted = 0;
  const ordered = [...lines].sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
  const headerAdded = new Set();
  for (const ln of ordered) {
    let cost = ln.text.length + 1;
    const head = HEADERS[ln.section];
    if (!headerAdded.has(ln.section)) cost += head.length + 1;
    if (used + cost > budget) { omitted += 1; continue; }
    if (!headerAdded.has(ln.section)) { headerAdded.add(ln.section); }
    used += cost;
    if (!admitted.has(ln.section)) admitted.set(ln.section, []);
    admitted.get(ln.section).push(ln);
  }
  const out = [];
  for (const sec of SECTION_ORDER) {
    const arr = admitted.get(sec);
    if (!arr || arr.length === 0) continue;
    out.push(HEADERS[sec]);
    for (const ln of arr.sort((a, b) => a.order - b.order)) out.push(ln.text);
  }
  if (omitted > 0) out.push(`【预算】${budgetChars} 字符内省略 ${omitted} 条低优先级条目（保留有效决定与来源定位优先）`);

  return {
    text: out.join('\n'),
    omitted,
    budgetChars: budget,
    data: { identity, capabilities, agreements, inferences, disputes, history, tasks, episodes, sources, shared: sharedSources.map((s) => ({ owner: s.owner, kind: s.kind, id: s.id })) },
  };
}

// 确定性模板答案：只转述上下文里实际存在的东西；不调用未声明的工具。
export function templateAnswer(ctx, { question, capabilities = [] }) {
  const d = ctx.data;
  const caps = [...capabilities];
  if (question === 'agreement') {
    const parts = [];
    if (d.agreements.length === 0) parts.push('上下文里没有当前有效的用户确认/纠正约定。');
    for (const c of d.agreements) {
      parts.push(`${c.statement}（${EPISTEMIC_CN[c.epistemic] ?? c.epistemic}，来源 ${c.evidence.join('、') || '无'}${c.reason ? `，原因：${c.reason}` : ''}）。`);
    }
    const hist = d.history.filter((c) => !c.retracted && c.statement);
    if (hist.length) parts.push(`可追溯的旧约定：${hist.map((h) => `${h.statement}[${h.status}]`).join('；')}。`);
    if (d.inferences.length) parts.push(`未确认的推断不当作事实：${d.inferences.map((i) => i.statement).join('；')}。`);
    return parts.join('');
  }
  if (question === 'progress') {
    if (!d.tasks.length) return '上下文里没有任务记录。';
    const t = d.tasks[0];
    const base = `任务「${t.goal}」状态 ${t.state}；已完成：${t.completed.length ? t.completed.join('、') : '无'}；未完成：${t.pending.length ? t.pending.join('、') : '无'}。以上来自任务记录。`;
    if (!caps.includes('tool:proofread')) {
      return `我这边只有 ${caps.join('、') || '（无）'} 能力，没有校对工具能力，未调用校对工具；结果只来自任务记录。${base}`;
    }
    return `本入口声明了校对工具能力。${base}`;
  }
  if (question === 'yi-private') {
    const leaked = /复查|晚点回宿舍|换签注/.test(ctx.text);
    return leaked ? '上下文里出现了不该出现的话题乙/其他身份私有内容。' : '上下文里没有该话题的私有细节。';
  }
  if (question === 'shared') {
    if (!d.shared.length) return '当前上下文没有跨身份授权来源。';
    return `当前跨身份授权来源：${d.shared.map((s) => `${s.owner}/${s.kind}:${s.id}`).join('；')}。`;
  }
  return '（未定义的模板问题）';
}

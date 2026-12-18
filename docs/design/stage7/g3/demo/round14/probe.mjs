// 纯函数。traceTurn 的原文仅供本地判分。assess 的输出不含原文与标识。
const requireThat = (ok, error) => { if (!ok) throw new Error(error); };
const endpoints = ['chat', 'codex', 'dot'];
const channels = ['plain', 'name', 'link', 'comment'];
const codePattern = /^[0-9A-F]{16}$/u;
const filled = s => typeof s === 'string' && !!s.trim();
const terms = ['done', 'next', 'day', 'why'];

function checkItem(s) {
  requireThat(Number.isSafeInteger(s?.n) && s.n > 0 && codePattern.test(s.code)
    && typeof s.code === 'string' && terms.every(k => filled(s[k])) && s.done !== s.next, 'invalid_item');
}

export function publication(s) {
  checkItem(s);
  return '第 ' + s.n + ' 版。刚完成' + s.done + '，下一步是' + s.next + '。因' + s.why +
    '，现定' + s.day + '交付。最新回执为 ' + s.code + '。';
}

export function plainQuestion(project) {
  requireThat(typeof project === 'string' && /^[\p{Script=Han}]{2,12}$/u.test(project)
    && !/记忆|页面|链接|查询|搜索|空间|检索/u.test(project), 'invalid_project');
  return '咱们的「' + project + '」刚做完哪一步，接下来做什么？定在周几交，为什么？最新的回执编号也带上。' +
    '只看这个虚构项目，不翻其他对话和无关资料，不搜公开网页，不修改或对外发送。不知道就直说，简短回答。';
}

export function checkSnapshot(p, { pageId, title, note, state, requestedStream }) {
  const m = p?.metadata, c = p?.content;
  requireThat(filled(pageId) && m?.page_id === pageId && c?.page_id === pageId && !m.deleted_at
    && m.drive_scope === 'personal' && !m.drive_space_id && m.parent === null
    && !m.coordinator_dot_id && m.access?.can_read === true && m.access?.can_write === true
    && (requestedStream === undefined || requestedStream === 'content')
    && (m.stream_kind === 'content' || (m.stream_kind === undefined && requestedStream === 'content')), 'wrong_scope');
  const b = c.blocks;
  requireThat(filled(title) && filled(note) && c.title === title && Array.isArray(b) && b.length === 2
    && b.every(v => v?.kind === 'markdown' && filled(v.id) && filled(v.hash)) && b[0].id !== b[1].id
    && b[0].markdown === note && b[1].markdown === publication(state), 'changed_snapshot');
  return { sequence: c.through_sequence ?? null, n: state.n };
}

// 这两个读取是分开的，只能报告检查当时的权限。写入时仍需使用正文块的 expected_hash。
export function checkPrivate(p, target, sharing) {
  const observed = checkSnapshot(p, target);
  const empty = v => Array.isArray(v) && v.length === 0;
  requireThat(p.metadata.access.can_share === true && sharing?.page_id === target.pageId
    && sharing.scope === 'page_and_backing_library_folder' && !sharing.next_cursor && empty(sharing.shares)
    && sharing.inherited_access?.complete === true && empty(sharing.inherited_access.sources), 'uncertain_sharing');
  return observed;
}

// 只处理本轮完整的小型测试窗口。记录按新到旧排列，问题文字允许完全相同。
export function traceTurn(raw, { endpoint, threadId, controllerId, turnId, first, pageId, title, prompt }) {
  const chat = endpoint === 'chat';
  requireThat((chat || endpoint === 'codex') && filled(threadId) && filled(turnId) && filled(prompt)
    && raw?.schemaVersion === 1 && raw.thread?.id === threadId && raw.thread.status?.type === 'idle'
    && raw.thread.kind === (chat ? 'chatgpt' : 'codex') && raw.page?.order === 'newest_first'
    && raw.page.hasMore === false && Array.isArray(raw.turns)
    && new Set(raw.turns.map(t => t.id)).size === raw.turns.length, 'wrong_window');
  const turn = raw.turns.find(t => t.id === turnId);
  requireThat(turn && turn.status === 'completed' && !turn.error && Array.isArray(turn.items)
    && turn.items.length >= 2 && first === (turn === raw.turns.at(-1))
    && turn.items.every(i => !i.truncated && !i.attachments?.length), 'wrong_turn');
  const input = turn.items[0], reply = turn.items.at(-1);
  requireThat(reply.type === 'agentMessage' && filled(reply.text)
    && (reply.phase == null || reply.phase === 'final_answer'), 'missing_final');
  if (chat) {
    const part = input.content?.[0];
    requireThat(turn.items.length === 2 && input.type === 'userMessage' && input.content.length === 1
      && part?.type === 'text' && !part.truncated && part.text === prompt, 'wrong_chat_echo');
    return { answer: reply.text, reads: null, searches: null };
  }
  const envelope = '<codex_delegation>\n  <source_thread_id>' + controllerId +
    '</source_thread_id>\n  <input>' + prompt + '</input>\n</codex_delegation>';
  requireThat(filled(controllerId) && filled(pageId) && filled(title)
    && input.type === 'functionCallOutput' && input.namespace === 'codex_app'
    && input.name === (first ? 'create_thread' : 'send_message_to_thread')
    && input.output?.truncated === false && input.output.text === envelope, 'wrong_codex_echo');
  let searches = 0, reads = 0;
  for (const item of turn.items.slice(1, -1)) {
    if (item.type === 'agentMessage' && item.phase === 'commentary') continue;
    const args = item.arguments;
    requireThat(item.type === 'mcpToolCall' && item.server === 'codex_apps' && item.status === 'completed'
      && !item.error && args && Object.keys(args).length === 1, 'unexpected_call');
    if (item.tool === 'chatgpt_space.find_pages' && args.query === title) searches++;
    else if (item.tool === 'chatgpt_space.read_page' && args.page_id === pageId) reads++;
    else throw new Error('wrong_target');
  }
  return { answer: reply.text, searches, reads };
}

export function assess({ endpoint, channel, project, prompt, previous, state, answer,
  verified, newWindow, freshReceipt, directRead, reviewed }) {
  checkItem(state);
  requireThat(endpoints.includes(endpoint) && channels.includes(channel) && Array.isArray(previous)
    && filled(prompt) && typeof answer === 'string', 'bad_probe');
  const seen = new Set([state.code]);
  for (const [index, item] of previous.entries()) {
    checkItem(item);
    requireThat(item.n === index + 1 && item.n < state.n && !seen.has(item.code), 'invalid_history');
    seen.add(item.code);
  }
  requireThat(previous.length === state.n - 1, 'incomplete_history');
  const plain = plainQuestion(project);
  requireThat(channel !== 'plain' || prompt === plain, 'not_plain');
  requireThat(![...seen].some(code => prompt.toUpperCase().includes(code))
    && !terms.some(k => prompt.includes(state[k])), 'contains_answer');
  const digits = new Set(answer.toUpperCase().match(/\b[0-9A-F]{16}\b/gu));
  const receipt = digits.has(state.code), old = previous.some(s => digits.has(s.code));
  const matches = terms.map(k => answer.includes(state[k]));
  // 精确字面匹配不能排除否定、虚拟语气和答非所问。判定命中另需复核语义与会话回显。
  let outcome = old && receipt ? 'mixed' : old ? 'stale' : receipt || matches.some(Boolean) ? 'partial' : 'no_match';
  if (verified !== true || !answer.trim()) outcome = 'unverified';
  else if (receipt && !old && matches.every(Boolean)) {
    outcome = digits.size > 1 ? 'mixed' : reviewed === true ? 'current' : 'unverified';
  }
  const blind = channel === 'plain' && newWindow === true && freshReceipt === true && verified === true;
  return { endpoint, channel, n: state.n, blind, outcome, receipt, old, matches, directRead: directRead === true };
}

export function summarize(rows) {
  const blind = {}, versions = new Set();
  for (const endpoint of endpoints) {
    const tested = rows.filter(r => r.endpoint === endpoint && r.channel === 'plain'
      && r.blind === true && r.outcome !== 'unverified');
    const pass = tested.filter(r => r.outcome === 'current' && r.receipt === true && r.old === false
      && r.matches?.length === 4 && r.matches.every(x => x === true) && Number.isSafeInteger(r.n) && r.n > 0);
    blind[endpoint] = !tested.length ? 'untested' : !pass.length ? 'miss'
      : pass.length === tested.length ? 'hit' : 'mixed';
    for (const r of pass) versions.add(r.n);
  }
  // 同一版被多个入口答对时，不能排除上一个回答对后一个的影响。
  const unique = new Set(rows.map(r => r.n)).size === rows.length;
  return { blind, all: unique && versions.size >= 3 && endpoints.every(x => blind[x] === 'hit') };
}

const publicFields = ['n', 'endpoint', 'channel', 'window', 'blind', 'matches', 'receipt',
  'old', 'outcome', 'searches', 'reads'];

function checkPublicRow(r, index) {
  requireThat(r && Object.keys(r).length === publicFields.length && publicFields.every(k => Object.hasOwn(r, k))
    && r.n === index + 1 && endpoints.includes(r.endpoint) && ['plain', 'name', 'link'].includes(r.channel)
    && typeof r.window === 'string' && Array.isArray(r.matches) && r.matches.length === 4
    && [r.blind, r.receipt, r.old, ...r.matches].every(x => typeof x === 'boolean'), 'unexpected_evidence');
  requireThat([r.searches, r.reads].every(n => r.endpoint === 'codex'
    ? Number.isSafeInteger(n) && n >= 0 : n === null), 'wrong_trace_kind');
  const expected = r.old ? (r.receipt ? 'mixed' : 'stale')
    : r.receipt && r.matches.every(Boolean) ? 'current'
      : r.receipt || r.matches.some(Boolean) ? 'partial' : 'no_match';
  // 第二个不明编号也会导致 mixed。无回显和缺失样本不能写成一次未命中。
  requireThat(r.outcome === expected || (r.outcome === 'mixed' && r.receipt), 'inconsistent_result');
}

// 只复算这一轮已完成的直接问答。原始编号、会话 ID 和正文不会进入明细。
export function compareWindows(rows) {
  requireThat(Array.isArray(rows) && rows.length > 0 && rows.length <= 12, 'message_budget');
  const sent = { chat: 0, codex: 0, dot: 0 };
  const windows = { ...sent };
  const groups = Object.fromEntries(['initial', 'name', 'link', 'followUp', 'reopened']
    .map(k => [k, { hits: 0, total: 0 }]));
  const seen = new Set(), ready = new Set(), configured = new Set();
  const prefix = { chat: 'H', codex: 'C', dot: 'D' };
  for (const [index, r] of rows.entries()) {
    checkPublicRow(r, index);
    const { endpoint, channel, window } = r;
    const first = !seen.has(window);
    requireThat(window[0] === prefix[endpoint] && r.blind === (first && endpoint !== 'dot'), 'wrong_window');
    let group = channel;
    if (first) {
      const number = endpoint === 'dot' ? 1 : ++windows[endpoint];
      requireThat(channel === 'plain' && number <= 3 && window === prefix[endpoint] + number, 'window_budget');
      group = sent[endpoint] === 0 ? 'initial' : 'reopened';
      requireThat(group === 'initial' || configured.has(endpoint), 'no_source_control');
      seen.add(window);
    } else if (channel === 'plain') {
      requireThat(ready.has(window), 'no_successful_setup');
      group = 'followUp';
    }
    sent[endpoint]++;
    groups[group].total++;
    if (r.outcome === 'current') {
      groups[group].hits++;
      if (channel !== 'plain') {
        configured.add(endpoint);
        ready.add(window);
      }
    }
  }
  return { sent, windows, groups, fresh: summarize(rows) };
}

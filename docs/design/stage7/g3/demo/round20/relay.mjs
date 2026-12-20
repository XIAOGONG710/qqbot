// 同一函数可在 Node 测试和拥有 Pages 连接器的宿主调用。页面正文只在宿主内存中核对。
// claim 只取得定位信息与摘要。它在受信的本地进程核对 Git、运行测试、登记派发，再交出公开进度。
export async function syncProgress(binding, io) {
  const { id, title, owner, fixed } = JSON.parse(JSON.stringify(binding));
  const empty = x => Array.isArray(x) && x.length === 0;
  const clear = x => x?.complete === true && empty(x.sources);
  const valid = x => typeof x === 'string' && x.trim().length > 0;
  function need(ok, reason) { if (!ok) throw new Error(reason); }
  need([id, owner, title].every(valid) && Array.isArray(fixed) && fixed.length > 0, 'missing_binding');

  async function read() {
    const { page, share } = await io.observe(id);
    const m = page?.metadata, c = page?.content, blocks = c?.blocks;
    need(m?.page_id === id && c?.page_id === id && m.title === title && c.title === title
      && m.creator_account_user_id === owner && m.drive_scope === 'personal'
      && m.drive_space_id === null && m.owner_workspace_id === null && m.parent === null
      && m.deleted_at === null && !m.coordinator_dot_id && (m.stream_kind ?? 'content') === 'content'
      && m.access?.can_read === true && m.access.can_write === true && m.access.can_share === true, 'wrong_target');
    need(share?.page_id === id && share.scope === 'page_and_backing_library_folder'
      && share.sharing_available === true && share.owner?.principal_type === 'user'
      && share.owner.principal_id === owner && share.page_owner?.principal_id === owner
      && share.space_id === null && share.workspace_id === null && !share.next_cursor && empty(share.shares)
      && clear(share.inherited_access) && clear(share.inherited_access_summary)
      && clear(share.inherited_workspace_link_access), 'not_private');
    const seq = m.current_sequence, guard = c.through_sequence;
    need(Number.isSafeInteger(seq) && seq >= 0 && m.projection_through_sequence === seq
      && (guard == null || guard === seq), 'stale');
    need(Array.isArray(blocks) && [fixed.length, fixed.length + 1].includes(blocks.length)
      && new Set(blocks.map(b => b.id)).size === blocks.length
      && blocks.every(b => b.kind === 'markdown' && [b.id, b.hash, b.markdown].every(valid))
      && fixed.every((b, i) => b.id === blocks[i].id && b.hash === blocks[i].hash
        && !/第二十轮|第\s*20\s*轮/.test(blocks[i].markdown)), 'unexpected_content');
    const tail = blocks.at(-1);
    const exists = blocks.length > fixed.length;
    if (exists) need(tail.markdown.startsWith('记忆联通工程进度 · 第二十轮 · '), 'unexpected_tail');
    const body = blocks.map(b => [b.id, b.hash, b.markdown, b.metadata]);
    return { tail: { id: tail.id, hash: tail.hash, markdown: tail.markdown }, exists, seq, guard, body,
      key: { key: owner, page: id, sequence: seq, ids: blocks.map(b => b.id), hashes: blocks.map(b => b.hash) } };
  }

  const start = await read();
  const offer = await io.claim(start.key);
  if (offer.action === 'unchanged') {
    need(start.exists, 'missing_previous');
    return { action: 'unchanged', revision: offer.revision };
  }
  const { revision, previous, markdown } = offer;
  need(offer.action === 'dispatch' && valid(offer.id) && [1, 2, 3].includes(revision)
    && valid(markdown) && markdown.startsWith('记忆联通工程进度 · 第二十轮 · 第 ' + revision + ' 版。')
    && !/[\r\n]/.test(markdown) && (revision === 1 ? !start.exists && previous === null
      : start.exists && previous === start.tail.markdown), 'wrong_offer');
  const before = await read();
  need(start.seq === before.seq && start.guard === before.guard
    && JSON.stringify(start.body) === JSON.stringify(before.body), 'concurrent_edit');
  const append = revision === 1, b = before.tail;
  const payload = { page_id: id, stream_kind: 'content' };
  if (append && before.guard != null) payload.base_sequence = before.guard;
  if (append) {
    payload.operations = [{ op: 'insert_markdown', markdown,
      at: { kind: 'between_blocks', preceding_block_id: b.id, following_block_id: null } }];
  } else {
    payload.changes = [{ block_id: b.id, expected_hash: b.hash, replacements: [{ old: previous, new: markdown }] }];
  }
  let receipt;
  try { receipt = await io.send(append ? 'append' : 'replace', payload); }
  catch { /* 超时也要独立读取，不允许重发或推测结果。 */ }
  const after = await read();
  const now = after.tail;
  need(after.exists && after.seq === before.seq + 1 && now.markdown === markdown
    && (append || (now.id === b.id && now.hash !== b.hash))
    && JSON.stringify(after.body.slice(0, -1)) === JSON.stringify(before.body.slice(0, fixed.length)),
  'unexpected_change');
  const op = receipt?.operation_results?.[0], changed = op?.affected_blocks;
  need(!receipt?.error && !receipt?.recovery && (receipt?.commit_status === undefined || receipt.commit_status === 'committed')
    && receipt?.new_sequence === after.seq && (receipt.through_sequence === undefined || receipt.through_sequence === after.seq)
    && (receipt.page_id === undefined || receipt.page_id === id)
    && (receipt.stream_kind === undefined || receipt.stream_kind === 'content')
    && receipt.operation_results?.length === 1 && (op?.operation_index === undefined || op.operation_index === 0)
    && (op?.status === undefined || op.status === 'applied') && !op?.ignored_reason && !op?.error_code && !op?.rejection_reason
    && changed?.length === 1 && changed[0].block_id === now.id && changed[0].hash === now.hash
    && (append ? op.created_block_ids?.length === 1 && op.created_block_ids[0] === now.id
      : op.created_block_ids === undefined || empty(op.created_block_ids)), 'missing_receipt');
  await io.finish(offer.id, after.key);
  return { action: 'verified', revision, sequence: after.seq };
}

// 工具端只提供单页的四个连接器调用。request 在可信宿主内转交给 gate.route。
// 写入工具若报告失败，仍由 syncProgress 回读检查，绝不重发。
export async function publishFromTools({ bind, commit }, api, request) {
  async function value(call) {
    const result = await call;
    if (result?.isError || !result?.structuredContent || result.structuredContent.error) {
      throw new Error('tool_failed');
    }
    return result.structuredContent;
  }
  return syncProgress(bind, {
    async observe(id) {
      const page = await value(api.readPage({ page_id: id, stream_kind: 'content' }));
      if (page.content?.page_id !== id || !page.metadata?.access?.can_share) throw new Error('unknown_target');
      const share = await value(api.getPageSharing({ page_id: page.content.page_id }));
      return { page, share };
    },
    claim: key => request({ action: 'claim', commit, key }),
    finish: (id, key) => request({ action: 'finish', id, key }),
    send: (type, payload) => value(type === 'append' ? api.editPage(payload) : api.patchPage(payload)),
  });
}

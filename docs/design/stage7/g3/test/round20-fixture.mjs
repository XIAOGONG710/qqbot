import { location, fixture as oldPage } from './round19-fixtures.mjs';
import { initialize, reserve, confirm, stamp, state } from '../demo/round20/queue.mjs';

const hash = n => String(40 + n).repeat(20);

export function laboratory(t) {
  const file = location(t);
  const { snapshot, pin: prior } = oldPage('lab-page');
  const blocks = snapshot.page.content.blocks;
  blocks[2].markdown = '第十九轮工程进度。';
  const bind = { id: prior.id, title: prior.title, owner: prior.owner,
    fixed: blocks.map(({ id, hash }) => ({ id, hash })) };
  function keyOf() {
    return { key: bind.owner, page: bind.id, sequence: snapshot.page.metadata.current_sequence,
      ids: blocks.map(b => b.id), hashes: blocks.map(b => b.hash) };
  }
  initialize(file, hash(0), stamp(keyOf()));
  const sends = [];
  let reads = 0;
  const io = {
    async observe() { reads++; return structuredClone(snapshot); },
    async claim(key) {
      const n = io.version;
      return reserve(file, { parent: hash(n - 1), data: { round: 20, revision: n, samples: [], instruction: 'unchanged' },
        checks: { commit: hash(n), passed: 20, failed: 0, skipped: 0 } }, stamp(key));
    },
    async send(type, payload) {
      sends.push({ type, payload: structuredClone(payload) });
      const meta = snapshot.page.metadata;
      const seq = ++meta.current_sequence;
      meta.projection_through_sequence = seq;
      const op = { created_block_ids: [], affected_blocks: [], operation_index: 0 };
      if (type === 'append') {
        blocks.push({ kind: 'markdown', id: 'new', metadata: {}, hash: 'inserted', markdown: payload.operations[0].markdown });
        op.created_block_ids.push('new');
      } else {
        const b = blocks.at(-1);
        Object.assign(b, { hash: 'hash-' + seq, markdown: payload.changes[0].replacements[0].new });
      }
      op.affected_blocks.push({ block_id: blocks.at(-1).id, hash: blocks.at(-1).hash });
      return { new_sequence: seq, through_sequence: seq, operation_results: [op] };
    },
    async finish(id, key) { confirm(file, id, stamp(key)); },
    version: 1,
  };
  return { file, snapshot, bind, io, sends, blocks, keyOf, state: () => state(file), reads: () => reads };
}

// 由已获本轮许可的可信宿主调用。允许拆为两端，连接器端保留正文，本机端只收定位和版本摘要。
import { collect, repository } from './source.mjs';
import { reserve, confirm, state, stamp } from './queue.mjs';
import { syncProgress } from './relay.mjs';

export function route(file, request, source = repository()) {
  const shape = Object.keys(request).sort().join(' ');
  if (request.action === 'claim' && shape === 'action commit key') {
    if (state(file).pending) throw new Error('pending');
    const before = stamp(request.key);
    return reserve(file, collect(request.commit, source), before);
  }
  if (request.action === 'finish' && shape === 'action id key') {
    confirm(file, request.id, stamp(request.key));
    return state(file);
  }
  throw new Error('unsupported_request');
}

export async function publishChecked({ file, commit, bind }, pages, source = repository()) {
  return syncProgress(bind, {
    observe: id => pages.observe(id),
    send: (type, payload) => pages.send(type, payload),
    claim: key => route(file, { action: 'claim', commit, key }, source),
    finish: (id, key) => route(file, { action: 'finish', id, key }, source),
  });
}

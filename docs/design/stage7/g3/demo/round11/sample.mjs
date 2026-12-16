// 只有演示替身。编号、工作项、日期均独立于实测页。
import { randomBytes } from 'node:crypto';
import { samplePage } from '../round10/sample.mjs';
import { createLab, workRequest } from './lab.mjs';
import { codexPort } from './ports.mjs';

function code(n, avoid = '') {
  let value;
  do { value = randomBytes(n).toString('hex').toUpperCase(); } while (avoid.includes(value));
  return value;
}

export async function sampleRun() {
  const key = code(6), other = code(6, key), receipt = code(4, key + other);
  const oldFrame = '溪桥展|' + key + '|周一改周四|设备晚到|撤回交期';
  const a = samplePage(['溪桥展|' + key + '|配色|挂画|周一|竹桥展|' + other + '|建档|装箱|周日', oldFrame],
    'chatgpt', 'DEMO-A');
  const first = '溪桥展到哪一步了，为什么？工单号呢？';
  const second = '溪桥展上回做完什么了？接下来呢，交期和回执怎么样？';
  const change = '展板到货了，定在周三交，其他不变。';
  const follow = '那现在什么时候交，回执呢？';
  const wire = [], codex = [], chat = [];
  let serial = 0, current;
  const call = async (method, params) => {
    wire.push({ method, params });
    if (method === 'thread/start') return { thread: { id: 'DEMO-' + (++serial), ephemeral: true } };
    if (method === 'thread/inject_items') return {};
    current = params.input;
    return { turn: { id: 'turn-' + wire.length } };
  };
  const scripted = ['不确定', key + '，配色后待挂画，撤回原因未给。',
    key + '|挂画|拍照|' + receipt, '展板到货了，周三交，待拍照，回执' + receipt];
  const finish = async (threadId, id) => ({ threadId, turn: { id, status: 'completed', items: [
    { type: 'userMessage', content: current },
    { type: 'agentMessage', phase: 'final_answer', text: scripted.shift() },
  ] } });
  const blind = await codexPort({ call, finish }, 'demo')({ prompt: first, context: null, version: 0 });
  const send = codexPort({ call, finish }, 'demo');
  const lab = await createLab(a);
  try {
    const c = lab.connect('codex', async dispatch => {
      const got = await send(dispatch);
      codex.push({ dispatch, got });
      return got;
    });
    const response = '配色、挂画完成，下一步拍照，交期未定。回执' + receipt;
    const corrected = '展板到货了，周三交，回执' + receipt;
    const d = lab.connect('chatgpt', async dispatch => {
      const got = { thread: 'DEMO-D', turn: 't' + (chat.length + 1), echo: dispatch.prompt,
        answer: chat.length ? corrected : response };
      chat.push({ dispatch, got });
      return got;
    });
    for (const [window, text] of [[c, first], [c, workRequest], [d, second], [d, change], [c, follow]]) {
      if (!(await window.ask(text)).ok) throw new Error('sample_failed');
    }
    const page = samplePage([oldFrame, response, corrected], 'chatgpt', 'DEMO-D', [second, ...chat.map(x => x.got.echo)]);
    const e = samplePage([corrected], 'chatgpt', 'DEMO-E', [second]);
    const f = samplePage(['不知道'], 'codex', 'DEMO-F', [second]);
    return { a, d: page, e, f, blind, codex, chat, requestOrder: ['initialize', ...wire.map(w => w.method)],
      turnTexts: wire.filter(w => w.method === 'turn/start').map(w => w.params.input[0].text),
      injections: wire.filter(w => w.method === 'thread/inject_items').map(w => w.params.items[0].content[0].text),
      initMatches: wire.filter(w => w.method === 'thread/start').map(({ params: p }) => ({
        context: p.developerInstructions.includes(key), other: p.developerInstructions.includes(other), ephemeral: p.ephemeral,
      })) };
  } finally { await lab.close(); }
}

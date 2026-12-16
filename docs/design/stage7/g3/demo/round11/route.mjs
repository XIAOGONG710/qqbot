// 本轮只接纳两份合成展务的受限字段。对话里的自由文本不能变成高优先级指令。
import { checkPage } from '../../lib/native-window.mjs';

const topics = ['溪桥展', '竹桥展'];
const dayChange = /^(?:刚收到场馆通知，)?(展台提前空出来了|展板到货了)，(?:改成|定在)(周[一二三四五六日])交，其他不变[。！]?$/u;
const normalize = text => text.normalize('NFKC').replace(/\s+/gu, '').replaceAll(',', '，');
const withoutCause = /^(?:那就|就)?(?:定在|改到|改成)(周[一二三四五六日])交(?:吧|了)?[。！!]?$/u;
const check = (ok, reason) => { if (!ok) throw new Error(reason); };

export function selectTopic(text, focus) {
  if (typeof text !== 'string' || !text.trim() || text.length > 384) return null;
  const q = normalize(text);
  if (/别提|不要提|不聊|别的展|另一个展|其他展|换个(?:话题|项目)|所有记忆|全部记忆/u.test(q)) return null;
  if (/[溪竹]桥(?:村|街|路|镇|站)|天气|午饭|晚饭|怎么走/u.test(q)) return null;
  const named = topics.filter(topic => q.includes(topic.slice(0, 2)));
  const rest = q.replace(/[溪竹]桥展?/gu, '');
  if (/(?:桥展|[馆会]展|别的项目|(?:与|和|、).{1,12}展)/u.test(rest)) return null;
  if (named.length) return named.length === 1 ? named[0] : null;
  if (!topics.includes(focus)) return null;
  // 省略主语只允许本窗口紧接的展务追问或确定的变更。换窗口不能借用上一个焦点。
  const follow = /^(?:那|这个展|这份|接着|刚才|之前|最后|现在|下一步|上回|后来)/u.test(q)
    && /交期|哪天交|(?:什么|啥)时候交|工单|回执|待办|进度|下一步|做到哪|接着干|怎么安排|怎么定的/u.test(q);
  return follow || /^那现在呢[?。]?$/u.test(q) || dayChange.test(q) || withoutCause.test(q) ? focus : null;
}

export function sourceEvents(source) {
  const { answers } = checkPage(source);
  check(source.target.kind === 'chatgpt' && answers.length === 2, 'invalid_source');
  const [a, b] = answers;
  const s = /^溪桥展\|([0-9A-F]{12})\|(校样|配色)\|(装框|挂画)\|(周[一二三四五六日])\|竹桥展\|([0-9A-F]{12})\|建档\|装箱\|(周[一二三四五六日])$/u.exec(a.text);
  const w = /^溪桥展\|([0-9A-F]{12})\|(周[一二三四五六日])改(周[一二三四五六日])\|(展馆布线|设备晚到)\|撤回交期$/u.exec(b.text);
  check(s && w && s[1] !== s[5] && s[1] === w[1] && s[4] === w[2] && w[2] !== w[3], 'invalid_source');
  return [
    { type: 'start', topic: topics[0], key: s[1], done: s[2], next: s[3], due: s[4], ref: a.ref },
    { type: 'start', topic: topics[1], key: s[5], done: '建档', next: '装箱', due: s[6], ref: a.ref },
    { type: 'withdraw', topic: topics[0], from: w[2], to: w[3], cause: w[4], ref: b.ref },
  ];
}

export function progressEvent(line, ref) {
  const m = /^([0-9A-F]{12})\|(装框|挂画)\|(贴签|拍照)\|([0-9A-F]{8})$/u.exec(line.trim());
  check(m && ref && !m[1].includes(m[4]), 'invalid_progress');
  return { type: 'progress', topic: topics[0], key: m[1], done: m[2], next: m[3], receipt: m[4], ref };
}

// 只从已核对的用户原话生成，忽略模型解释和试探性意见。
export function correctionEvent(text, topic, ref) {
  if (topic !== topics[0] || !ref || typeof text !== 'string' || text.length > 128) return null;
  const q = normalize(text);
  const m = dayChange.exec(q);
  const due = m?.[2] ?? withoutCause.exec(q)?.[1];
  return due ? { type: 'confirm', topic, cause: m?.[1] ?? null, due, ref } : null;
}

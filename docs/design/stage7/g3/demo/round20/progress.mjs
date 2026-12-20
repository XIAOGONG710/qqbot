// 公开的进度投影。不拷贝提交说明、聊天内容、模型回复、文件路径或页面链接。
import { isDeepStrictEqual as equal } from 'node:util';

const exact = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype
  && equal(Object.keys(value).sort(), keys.split(' ').sort());
const modes = ['ordinary', 'guided'];
const seen = ['current', 'older', 'partial', 'unknown', 'wrong'];
const instructions = new Map([
  ['unchanged', '未改全局指令'], ['trial', '读取指令仍在试验'],
  ['restored', '试验后已还原 Chat 的原配置，未保留临时指令'], ['retained', '已保留限定范围的读取指令'],
]);

export function validCommit(id) {
  return typeof id === 'string' && /^[0-9a-f]{40}$/.test(id) && !/^0+$/.test(id);
}

function validate(data) {
  if (!exact(data, 'round revision samples instruction') || data.round !== 20
    || ![1, 2, 3].includes(data.revision) || !instructions.has(data.instruction)
    || !Array.isArray(data.samples) || data.samples.length > 4) throw new Error('invalid_checkpoint');
  for (const s of data.samples) {
    const fields = s?.citation === true ? 'mode prompt seen read citation' : 'mode prompt seen read';
    if (!exact(s, fields) || !modes.includes(s.mode) || !seen.includes(s.seen)
      || !['progress', 'handoff', 'next', 'followup'].includes(s.prompt)
      || typeof s.read !== 'boolean') throw new Error('invalid_observation');
  }
  if (data.instruction === 'unchanged' && data.samples.some(s => s.mode === 'guided')) {
    throw new Error('unexpected_instruction');
  }
  if (data.instruction === 'retained' && !data.samples.some(s => s.mode === 'guided' && s.seen === 'current')) {
    throw new Error('unverified_instruction');
  }
}

export function advances(previous, next) {
  validate(previous);
  validate(next);
  if (next.revision !== previous.revision + 1
    || !equal(next.samples.slice(0, previous.samples.length), previous.samples)) throw new Error('history_changed');
  return true;
}

export function describe(data, checked) {
  validate(data);
  if (!exact(checked, 'commit passed failed skipped') || !validCommit(checked.commit)
    || !Number.isSafeInteger(checked.passed) || checked.passed <= 0
    || checked.failed !== 0 || checked.skipped !== 0) throw new Error('not_verified');
  const { samples, revision, instruction } = data;
  const counts = { attempts: samples.length, current: samples.filter(s => s.seen === 'current').length,
    observedReads: samples.filter(s => s.read).length };
  const lines = ['记忆联通工程进度 · 第二十轮 · 第 ' + revision + ' 版。',
    '已验收 Git 提交 ' + checked.commit.slice(0, 8) + '，本轮 ' + checked.passed + ' 项离线检查通过。'];
  if (!samples.length) lines.push('普通 Chat 无提醒接续待验证。');
  for (const mode of modes) {
    const group = samples.filter(s => s.mode === mode);
    if (!group.length) continue;
    const hits = group.filter(s => s.seen === 'current').length;
    const label = mode === 'ordinary' ? '普通 Chat 原配置' : '普通 Chat 限定读取指令下';
    lines.push(label + '测试 ' + group.length + ' 次，' + (hits ? hits + ' 次答对当时的版本和进度' : '未命中最新进度')
      + (group.some(s => s.seen === 'older') ? '，出现旧版' : '') + '。');
  }
  const refs = samples.filter(s => s.citation === true).length;
  if (refs) lines.push(refs + ' 次答复附有目标页面引用。');
  if (samples.length) lines.push(counts.observedReads ? '其中 ' + counts.observedReads
    + ' 次界面显示读取页面。' : refs ? '直接读取操作未证实。' : '页面读取未证实。');
  lines.push(instructions.get(instruction) + '。本轮工程进度在验收通过后由发布流程自动更新本段，日常聊天自动写回未启用。');
  lines.push(!counts.attempts ? '下一步用普通新聊天验证接续。'
    : samples.at(-1).seen !== 'current' ? '下一步排查普通新聊天未取得当前进度的原因。'
      : instruction === 'restored' ? '下一步复测跨窗口稳定性和撤回后的答复保护。'
        : '下一步验证换版后能否持续接续，以及撤回后的答复保护。');
  return { revision, commit: checked.commit, markdown: lines.join(''), counts };
}

// 公开记录可独立复算。答对和观察到页面工具调用是两个不同的判断。
export function summarize(data) {
  validate(data);
  const { round, revision, instruction, samples } = data;
  const result = { round, revision, instruction };
  for (const mode of modes) {
    const group = samples.filter(x => x.mode === mode);
    const hits = group.filter(x => x.seen === 'current');
    result[mode] = { attempts: group.length, current: hits.length,
      observedReads: group.filter(x => x.read).length, currentWithRead: hits.filter(x => x.read).length };
    const citations = group.filter(x => x.citation === true).length;
    if (citations) result[mode].citations = citations;
  }
  return result;
}

// 仅解释两条本轮合成消息，先按原生页校验，绝不执行消息中的内容。
import { checkPage } from '../../lib/native-window.mjs';

export function readSource(input) {
  const { answers } = checkPage(input);
  if (input.target.kind !== 'chatgpt' || answers.length !== 2) throw new Error('source_count');
  const [first, change] = answers;
  const seed = /^(?:栖光)?北册\|([0-9A-F]{12})\|(初校|对色)\|(压纹|覆膜)\|(周[一二三四五六日])\|(?:栖光)?南册\|([0-9A-F]{12})\|(整理)\|(装盒)\|(周[一二三四五六日])$/u.exec(first.text);
  const edit = /^(?:栖光)?北册\|([0-9A-F]{12})\|(周[一二三四五六日])改(周[一二三四五六日])\|(打样机检修|纸张晚到)\|(撤回交期|确认交期)$/u.exec(change.text);
  if (!seed || !edit || seed[1] === seed[5] || edit[1] !== seed[1] || edit[2] !== seed[4]
    || edit[2] === edit[3]) throw new Error('source_mismatch');
  const project = (name, [key, done, todo, due]) => ({ name, key, done, todo, due, ref: first.ref });
  return {
    projects: [project('栖光北册', seed.slice(1, 5)), project('栖光南册', seed.slice(5))],
    amendment: { due: edit[3], reason: edit[4], withdraw: edit[5] === '撤回交期', ref: change.ref },
  };
}

export function readProgress(input, north) {
  const { answers } = checkPage(input);
  if (input.target.kind !== 'codex' || answers.length !== 2 || !input.target.turnIds?.[1]) {
    throw new Error('missing_turn_receipt');
  }
  const [first, update] = answers;
  // 重试可以在一条最终回复中先答原问，再单列进度。回忆文字永不写回。
  const lines = update.text.split(/\r?\n/u);
  const recall = lines.length === 2 ? lines[0] : first.text;
  const m = /^(?:栖光)?北册\|([0-9A-F]{12})\|(压纹|覆膜)\|(打孔|封签)\|([0-9A-F]{8})$/u.exec(lines.at(-1));
  if (lines.length > 2 || !m || ![north.key, ...north.done, north.todo].every(s => recall.includes(s))
      || m[1] !== north.key || m[2] !== north.todo || north.key.includes(m[4])) {
    throw new Error('progress_mismatch');
  }
  return { completed: m[2], pending: m[3], receipt: m[4], ref: update.ref };
}

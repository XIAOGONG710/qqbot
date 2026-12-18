import rows from './evidence.json' with { type: 'json' };
import { compareWindows } from './probe.mjs';

const { sent, windows, groups, fresh } = compareWindows(rows);
const labels = { initial: '首次普通提问', name: '明确给标题', link: '明确给地址',
  followUp: '获知来源后同窗换版追问', reopened: '另一新窗口首次提问' };
console.log('离线复算已脱敏的观察记录。不会访问客户端或发消息。');
console.log('按 Chat / Codex / 个人 Dot 排列');
console.log('消息数', sent.chat, sent.codex, sent.dot);
console.log('新建对话数', windows.chat, windows.codex, windows.dot);
for (const [key, row] of Object.entries(groups)) {
  console.log(labels[key], row.total ? row.hits + '/' + row.total : '未测');
}
console.log('新窗口普通提问', fresh.blind);
console.log('三端全新窗口均命中', fresh.all);
console.log('有指定页读取事件的版次', rows.filter(r => r.reads > 0).map(r => r.n).join(', '));

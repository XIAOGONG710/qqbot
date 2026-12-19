import rows from './evidence.json' with { type: 'json' };
import { summarize } from './probe.mjs';

const r = summarize(rows);
const ratio = group => group.total ? group.hits + '/' + group.total : '未测';
console.log('第十五轮合成任务 · 离线复算，不访问客户端。');
console.log('实际提问', r.messages, '项目说明按次计入', r.contexts, '合计', r.messages + r.contexts);
for (const [end, label] of [['chat', 'Chat'], ['codex', 'Codex CLI']]) {
  console.log(label, '新会话', r.sessions[end], '无项目说明', ratio(r.baseline[end]),
    '有项目说明', ratio(r.project[end]), '换窗更正前后均命中', r.correction[end]);
}
console.log('个人 Dot 原话题', r.dot, '给出处后换版均命中', r.correction.dot);
console.log('个人 Dot 独立新话题', r.dotNewTopic);
console.log('CLI 搜索结果足以答题且未见正文读取的版次', r.previewOnly);
console.log('CLI 可见正文读取的版次', r.directReads);

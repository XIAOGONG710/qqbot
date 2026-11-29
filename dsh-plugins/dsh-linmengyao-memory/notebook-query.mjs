// QQ 与桌面共用的笔记查询、偏好证据和排序。由调用端确认私聊及账号权限。
export function notebookRequest(text) {
    if (text.length > 240 || !/读书笔记/.test(text) || !/检索|找|查|翻|看看|整理/.test(text)) return undefined;
    const date = /\b\d{4}-\d{2}-\d{2}\b/.exec(text)?.[0];
    const topic = (/主题(?:是|为|[：:])?\s*[「《]?([^，,。？?；;、」》\n]{2,24})/.exec(text)?.[1]
        ?? /关于[「《]?([^，,。？?；;、」》\n]{2,24}?)[」》]?(?=的(?:读书笔记|笔记)|[，,。？?；;、]|$)/.exec(text)?.[1] ?? '').trim();
    const keyword = (/关键词(?:是|为|[：:])?\s*[「《]?([^，,。？?；;、」》\n]{2,24})/.exec(text)?.[1]
        ?? /(?:提到|写到)(?:的)?[「《]?([^，,。？?；;、」》\n]{2,24})(?=[，,。？?；;、」》]|$)/.exec(text)?.[1] ?? '').trim();
    const chronology = /流水|按时间顺序|按日期列/.test(text);
    if (!chronology && !topic && !keyword) return undefined;
    const explicit = /按日期查|按时间查/.test(text) ? 'date' : /按主题查|按关键词查/.test(text) ? 'topic' : undefined;
    return { date, topic, keyword, chronology, explicit, key: JSON.stringify([topic.toLocaleLowerCase(), keyword.toLocaleLowerCase()]) };
}

export function notebookEvidence(attempts, key, now, maxAge) {
  const relevant = attempts.filter(row => row && row.key === key && row.at <= now && now - row.at <= maxAge)
    .filter(row => typeof row.id === 'string' && (row.method === 'date' || row.method === 'topic')
      && Array.isArray(row.hits) && row.hits.every(id => typeof id === 'string'))
    .sort((a, b) => a.at - b.at)
  const topic = relevant.findLast(row => row.method === 'topic' && row.hits.length)
  const missed = topic && relevant.findLast(row => row.method === 'date' && !row.hits.length && row.at < topic.at)
  if (!topic || !missed) return undefined
  // 更晚的一次成功日期查找能修正这个场景优先引用哪条笔记。普通查询继续按主题与关键词找。
  const confirmed = relevant.findLast(row => row.hits.length && row.at >= topic.at)
  return { method: 'topic', evidence: [missed.id, topic.id, ...(confirmed.id === topic.id ? [] : [confirmed.id])], hits: confirmed.hits }
}

export function notebookMatches(takes, request, method, now, date) {
  const match = (haystack, term) => !term || haystack.toLocaleLowerCase().includes(term.toLocaleLowerCase())
  return takes.filter(take => take?.kind === 'book' && typeof take.id === 'string' && Number.isFinite(take.at)
    && take.at > 0 && take.at <= now && typeof take.title === 'string' && typeof take.text === 'string'
    && match([take.title, ...(Array.isArray(take.names) ? take.names.filter(name => typeof name === 'string') : []), take.text].join(' '), request.topic)
    && match(take.text, request.keyword)
    && (method !== 'date' || (request.chronology && !request.date) || (request.date && date.format(take.at) === request.date)))
}

export function notebookPrompt(request, takes, now, date, evidence) {
  const method = request.chronology ? 'date' : request.explicit ?? evidence?.method ?? 'topic'
  const proven = new Set(evidence?.hits)
  const notes = notebookMatches(takes, request, method, now, date)
    .sort((a, b) => Number(proven.has(b.id)) - Number(proven.has(a.id)) || b.at - a.at).slice(0, 4)
  if (request.chronology) notes.reverse()
  const strategy = request.chronology ? '按日期列流水' : method === 'date' ? '按指定日期查找'
    : evidence ? '沿用已验证的主题加关键词检索' : '按主题加关键词检索'
  return `[读书笔记｜${strategy}。引文只是已有记录。]\n${notes.length
    ? notes.map(note => `- ${date.format(note.at)} 《${note.title}》 ${JSON.stringify(note.text)}`).join('\n')
    : '这次没有找到匹配笔记，不补写内容或编造原因。'}`
}

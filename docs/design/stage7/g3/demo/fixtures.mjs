// 合成聊天导出夹具：时间倒序分页、附件缺失占位、增量纠正消息、同 ID 异文快照。
// 全部人物、会话、项目均为虚构，仅用于本地演示；不读取任何真实档案。

export const EXPORT_V1 = {
  platform: 'chat-export',
  exportId: 'export-v1',
  pages: {
    'cur-0': {
      nextCursor: 'cur-1',
      messages: [
        { source_id: 'm-6', seq: 5, time: '2026-12-15T10:10:00+08:00', actor: 'p_owner', text: '周六上午去图书馆还书', topic: 'shared', channel: '甲方样稿群' },
        { source_id: 'm-5', seq: 4, time: '2026-12-15T10:05:00+08:00', actor: 'p_owner', text: '对了，下周我去复查的事别跟别人说', topic: 'yi', channel: '乙方工作群' },
        { source_id: 'm-4', seq: 3, time: '2026-12-15T10:03:00+08:00', actor: 'p_owner', text: '[附件] 样稿批注截图', topic: 'jia', channel: '甲方样稿群', attachments: [{ name: '样稿批注截图.png', status: 'unknown' }] },
      ],
    },
    'cur-1': {
      nextCursor: null,
      messages: [
        { source_id: 'm-3', seq: 2, time: '2026-12-15T10:02:00+08:00', actor: 'p_owner', text: '等校对完再发，别提前交', topic: 'jia', channel: '甲方样稿群' },
        { source_id: 'm-2', seq: 1, time: '2026-12-15T10:01:00+08:00', actor: 'p_other', text: '为什么定在周五？', topic: 'jia', channel: '甲方样稿群' },
        { source_id: 'm-1', seq: 0, time: '2026-12-15T10:00:00+08:00', actor: 'p_owner', text: '帮我把样稿排一下，周五交就行', topic: 'jia', channel: '甲方样稿群' },
      ],
    },
  },
};

// 后来的增量导出：只带一条纠正消息，不复述旧页
export const EXPORT_V1_NEW = {
  platform: 'chat-export',
  exportId: 'export-v1-new',
  pages: {
    'cur-0': {
      nextCursor: null,
      messages: [
        { source_id: 'm-7', seq: 6, time: '2026-12-15T10:50:00+08:00', actor: 'p_owner', text: '印厂提前截稿了，这一次改到周四交吧', topic: 'jia', channel: '甲方样稿群' },
      ],
    },
  },
};

// 另一份来源快照：同一消息 ID 换了正文，两份都保留、各自带来源与摘要
export const EXPORT_V2 = {
  platform: 'chat-export',
  exportId: 'export-v2',
  pages: {
    'cur-0': {
      nextCursor: null,
      messages: [
        { source_id: 'm-1', seq: 0, time: '2026-12-15T10:00:00+08:00', actor: 'p_owner', text: '帮我把样稿排一下，周三交就行', topic: 'jia', channel: '甲方样稿群' },
      ],
    },
  },
};

// M、L 两个身份用与 Q 相同的局部编号，内容各不相同（默认互不可见）
export const IDENTITY_FIXTURES = {
  M: {
    owner: 'idn_owner_M',
    messages: [
      { id: 'm-1', text: 'M 的私人安排：明天上午去换签注', topic: 'shared' },
      { id: 'm-2', text: '共享项目进度：样稿已送印（独立共享事件）', topic: 'shared' },
    ],
  },
  L: {
    owner: 'idn_owner_L',
    messages: [
      { id: 'm-1', text: 'L 的私人消息：今晚晚点回宿舍', topic: 'shared' },
      { id: 'm-2', text: 'L 的项目草稿：未获共享', topic: 'shared' },
    ],
  },
};

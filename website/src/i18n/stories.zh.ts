// The three short stories on the homepage. `ui` repeats the WebUI's own Chinese wording (packages/webui/src/i18n/zh-CN).
export const storiesZh = {
  title: '派出去，走得开，找得回。',
  more: { body: '用久了，还会想知道：', all: '看全部功能' },
  play: '播放',
  pause: '暂停',
  note: '界面示意，Tidepool 是虚构项目。',
  demo: '在演示里看类似的会话',
  ui: {
    sidebar: ['管理', '提案', '节点'], search: '搜索', pinned: '置顶',
    session: '会话', placeholder: '向此会话发送消息 · Ctrl+Enter 发送', answerPlaceholder: '输入你的回答', effort: '高',
    to: '发给', from: '来自', answered: '已回答问题', requesting: '正在请求模型…',
    questionWaiting: '等待回答', answerBelow: '在下方作答', waiting: '等待你的回答', openQuestion: '1 个待回答问题',
    forYou: '向你提问', outcome: '已回答', skip: '跳过', submit: '提交', tokens: 'token', waitingReply: '等待会话回复',
    running: (tool: string, node?: string) => `正在执行 ${tool}${node ? ` · ${node}` : ''}`
  },
  handOff: {
    tab: '把活派到另一台机器',
    body: '开一个子会话，让命令在构建机上跑。随时可以点进去看，做完了它自己回来汇报。',
    description: '动画：在“修复抵扣计算”会话里发出“抵扣多算了半天。去 build-box 上改好，测试全过了再告诉我。”侧栏里出现一个在 build-box 上运行的子会话。光标点进子会话，看到命令正在 build-box 上执行，然后它发回汇报。回到原来的会话，结果已经在那里：6 项测试全部通过。',
    session: '修复抵扣计算', child: '修复 prorate() 取整',
    others: ['客服工单', '搭建 CI 机器', '准备 0.5.0'],
    where: ['在 build-box 上'],
    ask: '抵扣多算了半天。去 build-box 上改好，测试全过了再告诉我。',
    started: '工作 3 秒 · 1 次调用 · 1 个子会话 · 已发送 1',
    brief: '在 build-box 上修好 prorate() 的取整，按实际剩余时间算。测试全部通过后汇报，先不要提交。',
    worked: '工作 13 秒 · 4 次调用 · 已发送 1',
    report: '改好了，只动了 src/proration.js。6 项测试全部通过，没有提交。',
    finished: '工作 2 秒',
    reply: '抵扣改好了，现在按实际剩余时间算。build-box 上 6 项测试全部通过，改动还没提交，等你看过。'
  },
  away: {
    tab: '离开以后，在手机上回答',
    body: '会话接上 Telegram 等聊天后，要你拿主意的问题会发过去。回个编号，它就接着做。',
    description: '动画：会话在整理 0.5.0 的更新日志，你已经离开。它遇到一个要你决定的问题，停下来等，同一个问题也发到了手机上的 Telegram。你回复“1”，会话记下回答，继续把更新日志写完，结果也发回手机。',
    session: '0.5.0 更新日志',
    where: ['你出门了', '接着做'], phone: 'Telegram',
    ask: '整理 0.5.0 的更新日志，拿不准的先问我。',
    checking: '工作 48 秒 · 6 次调用',
    question: '更新日志里要写抵扣算错的修复吗？',
    options: [['写，归到“问题修复”', '客户的账单会有变化'], ['不写', '只当内部改动']],
    chat: 'Tidepool', bot: '机器人', typing: '正在输入…', chatPlaceholder: '消息',
    answer: '1',
    finished: '工作 21 秒 · 3 次调用',
    reply: '更新日志写好了，抵扣的修复放在“问题修复”里。'
  },
  recall: {
    tab: '几周后，找回当时的决定',
    body: '会话再长，旧消息也留在归档里。问一句，它去翻，再点编号就回到那句原话。',
    description: '动画：11 月 3 日，你在“客服工单”会话里定下，抵扣按实际剩余时间算。三周后你问当时是怎么定的，Agent 查了历史，引用了那句话并附上消息编号。光标点击编号，会话滚回 11 月 3 日的那条消息并高亮。',
    session: '客服工单',
    others: ['修复抵扣计算', '搭建 CI 机器', '准备 0.5.0'],
    where: ['11 月 3 日', '三周后', '回到 11 月 3 日'],
    then: '11月3日 14:20', now: '11月24日 09:12',
    decision: '工单 4823：客户中午换的套餐，多抵了半天的钱。以后按实际剩余时间算，别再凑整天。',
    decided: ['工作 6 秒 · 2 次调用', '明白，以后不凑整天。这一单应抵 $14.50，不是 $15。'],
    between: [
      ['11月9日 10:05', '工单 4837：发票上的税差了一分钱？', '工作 9 秒 · 3 次调用', '是逐行取整造成的，总额没有错。'],
      ['11月17日 16:40', '这周还有几张没回的？', '工作 4 秒 · 1 次调用', '两张，都在等客户补发票号。']
    ],
    ask: '抵扣怎么算，当时是怎么定的？我要原话。',
    searched: '工作 5 秒 · 1 次调用',
    reply: ['11 月 3 日定的，你的原话是“按实际剩余时间算，别再凑整天”。见 ', 'msg#15', '。']
  }
};

export type StoriesStrings = typeof storiesZh;

import { blogPath, demoLinks, docsPath } from './home';

const docs = (page: string) => docsPath('zh', page);

export type Speaker = 'you' | 'agent' | 'tool';
export type RawLine = { who: Speaker; text: string };

export const featuresZh = {
  meta: {
    title: '功能 — Foxwarm',
    description: '一个会话用上几个月会怎样，它忙着的时候怎么插话，没人看着的时候谁来盯：Foxwarm 日常使用中的几项设计。'
  },
  title: ['用上几个月，', '才会在意的事。'],
  lede: '一个项目做上几个月，早先的决定去哪儿查？任务跑到一半怎么改口？半夜的测试谁来盯？',
  toc: {
    label: '本页内容',
    items: [
      { id: 'long-sessions', label: '聊得久' }, { id: 'watch', label: '不用守着' }, { id: 'fork', label: '分头做' },
      { id: 'redo', label: '少返工' }, { id: 'more', label: '日常用法' }
    ]
  },
  speakers: { you: '你', agent: 'Agent', tool: '工具' },

  history: {
    id: 'long-sessions',
    title: '一个会话，从三月聊到十二月。',
    lede: '开发 Foxwarm 的同一个会话，从三月到十二月积累了约十万条消息。一次压缩前后，模型要读的内容从约 26.7 万 token 降到 11.6 万。要找当时怎么说的，还能顺着摘要翻回原文。',
    figure: '拿一段发票讨论，演示摘要怎么长',
    rule: '每一级最多留三块。再多一块，最老的两块就合成上一级的一块。',
    rounds: [
      ['快满了。', '原文越聊越长，默认到 85% 开始压缩。'],
      ['边压边聊。', '较早的一段在后台写成摘要，会话不停。'],
      ['接着聊。', '换上摘要，空出一大截。下面的归档只增不减。']
    ],
    phases: { rest: '刚压缩完', grow: '原文越来越长', write: '后台在写摘要，会话照常继续', swap: '摘要写好，换上去', merge: '这一级超过三块，最老的两块合成一块', fast: '一轮又一轮' },
    pending: '正在写成摘要', free: '还没用', line: '85% 开始压缩', zoom: '摘要放大看', strip: '这次发给模型的摘要 · 数字是层级',
    ask: { question: '还剩半天，抵扣怎么算？', find: '找回当时的原话' },
    contextLabel: '模型的上下文，整条就是上限',
    recent: '最近的原文',
    archiveLabel: '归档 · 点开看来源',
    oldest: '最早',
    newest: '现在',
    legend: { fixed: '系统提示和工具说明', live: '上下文里的摘要', old: '已被合并，留在归档', recent: '最近的原文', raw: '归档里的原始消息，一条不少' },
    controls: { play: '从头演示', pause: '暂停', step: '再压缩一次', slider: '压缩次数', jump: '跳到' },
    count: ['压缩 ', ' 次，摘要 ', ' 块'],
    growth: '按每级最多三块的规则推演，压缩 100 次时有 13 块，1,000 次时有 22 块。',
    curve: '摘要块数随压缩次数的变化',
    open: {
      hint: '点一个块，看它是由什么合成的，一直翻到原文。',
      whole: '整个会话',
      covers: '第 {a}–{b} 次压缩',
      coversOne: '第 {a} 次压缩',
      made: '由两个更细的块合成，它们都还在归档里：',
      raw: '这一段的原文（节选）',
      summary: '摘要',
      block: '打开 B#{id}，{level} 级摘要块'
    },
    // Fictional Tidepool exchanges behind level-1 blocks: the summary, then the original words.
    samples: [
      { summary: '换套餐的抵扣改为按实际剩余时间计算，不再取整成天。', raw: [
        { who: 'you', text: '工单 482：客户中午换成年付，少抵了半天的钱。' },
        { who: 'tool', text: 'prorate() 先把剩余时间四舍五入成整天，再算比例' },
        { who: 'you', text: '那就按实际剩的时间算，一小时也算，别再凑整天了。' }
      ] },
      { summary: '发票逐行取整到分，再求和。', raw: [
        { who: 'agent', text: '两种算法差一分钱：先加后取整，或者先取整后加。' },
        { who: 'you', text: '先取整再加。客户会拿计算器一行行对的。' }
      ] },
      { summary: '续费日期遇到短月时，取当月最后一天。', raw: [
        { who: 'agent', text: '1 月 31 日开的月付，2 月没有 31 日，续费落在哪天？' },
        { who: 'you', text: '月底那天。3 月再回到 31 日，别一路漂到 28 日去。' }
      ] },
      { summary: '0.5.0 推迟到周四发布，等税率表更新。', raw: [
        { who: 'you', text: '周二先别发，新税率表周三才定稿。' },
        { who: 'agent', text: '改到周四上午。更新日志已经写好，到时只补一行税率。' }
      ] }
    ] as { summary: string; raw: RawLine[] }[],
    own: {
      body: '较早的部分写成了 15 块摘要，约 2.2 万 token。',
      bars: [['压缩前，约 26.7 万 token', 267], ['压缩后，约 11.6 万 token', 116]],
      levels: [8, 6, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 1, 1, 1],
      label: '15 个摘要块，从老到新依次为：'
    },
    why: [
      { id: 'decay', title: '越久远的事，越少再用到', body: '上周的决定，按天找；几个月前的决定，先找那一段，再往下翻。' },
      { id: 'merge', title: '每级限量，总数就涨得很慢', body: '会话越长，老的部分合得越紧，模型要读的摘要只多出几块。' }
    ],
    links: [
      { label: '看我们怎样用 222 个会话回放这套规则', href: blogPath('zh', 'context-timeline') },
      { label: '在演示中看一个压缩过的会话', href: demoLinks.memory },
      { label: '压缩和回溯的文档', href: docs('history-search/') }
    ]
  },

  keep: {
    id: 'keep-going',
    title: '一个会话聊上几个月，还靠这五件小事。',
    items: [
      { id: 'append', title: '新消息接在后面，前文尽量不动', body: '新消息尽量接在末尾，让支持缓存的模型服务复用相同的开头。压缩会改写其中一段，改完再从那里接着往后写。' },
      { id: 'async', title: '压缩的时候，它没停下', body: '默认情况下，摘要在后台写，会话接着干活。写好以后，在两步之间换上去，这期间新来的内容原样留着，不会丢。' },
      { id: 'images', title: '截图发多了，旧的成批退场', body: '用 OpenAI 类接口时，截图快到上限，就一次移出一批旧图，少改几次前文。移出的图留着标记，需要时再打开。' },
      { id: 'trim', title: '一万行日志，看过就裁短', body: '上下文快满时，先裁旧的工具输出，留下开头、结尾和取回原文的编号。这一步不调用模型。省得够多才真的裁，不然就直接去写摘要。' },
      { id: 'switch', title: '聊到一半换模型，前面的话都还在', body: '对话和工具结果照样交给新模型。上一个模型的思考内容别家用不了，发送时滤掉就行，记录里一直留着，换回来还能用。' }
    ],
    art: {
      working: '会话', writing: '写摘要', merged: '换上', reused: '相同的开头', added: '新加', after: '压缩之后', oneByOne: '来一张，挪一张', batch: '攒一批再换', edits: ['改动前文 8 次', '改动前文 1 次'],
      cut: '略去 9,640 行', recall: '原文在 msg#482', record: '完整记录', sent: '发给新模型', talk: '对话', thinking: '思考', result: '工具结果'
    }
  },

  interrupt: {
    id: 'interrupt',
    title: '它在忙，你照样能插话。',
    lede: '想起一件事就直接说。消息先排队，等手上这一步做完，它会带着你的话继续，正在跑的命令不会被打断。不急的事，可以等它忙完再送到，或者先放着、不叫醒它。只要它还没读到，在 WebUI 里就能把消息撤回来。',
    points: '这个会话正在修测试。挑一句发给它：',
    sends: [
      { id: 'now', text: '顺便看看欧元发票的取整对不对。', how: '直接发送', note: '这一步做完就读到' },
      { id: 'idle', text: '都弄好以后，把更新日志补上。', how: '空闲时发送', note: '等整件事做完再送达' },
      { id: 'quiet', text: '记一下，客户周五要看账单。', how: '发送但不唤醒', note: '它闲着时先放着，下次醒来再读' },
      { id: 'btw', text: '/btw 抵扣按天算还是按小时算？', how: '问句旁的', note: '另外回答，不影响手上的活' }
    ],
    restart: '从头再来',
    ui: {
      title: '修复发票测试', session: 'session tidepool/invoice', node: 'build-box',
      placeholder: '给这个会话发消息', queued: '排队 {n} 条', stop: '停止',
      manage: '排队消息选项', sendNow: '立即发送', whenIdle: '空闲时发送', noWake: '发送但不唤醒', remove: '移出队列',
      heldIdle: '空闲时发送', heldNoWake: '不唤醒', sentIdle: '已在空闲时发送', sentNoWake: '发送时未唤醒',
      running: '运行中', log: '会话内容'
    },
    script: {
      ask: '发票测试挂了三个，修一下。',
      read: '查看失败的测试', test: '在 build-box 上跑发票测试', edit: '修改 src/invoice.js', retest: '再跑一遍发票测试',
      heard: '好，欧元的取整也一起看。', euro: '检查欧元发票的取整',
      done: '修好了，18 项测试全部通过。', doneEuro: '修好了，18 项测试全部通过。欧元发票的取整也查过，没有问题。',
      noted: '记下了，客户周五要看账单。',
      changelog: '更新 CHANGELOG.md', changelogDone: '更新日志补好了，加在 0.5.0 下面。',
      btw: '按实际剩余时间算，精确到毫秒，不会凑成整天。'
    },
    status: {
      start: '正在跑发票测试',
      queued: { now: '已排队 · 这一步跑完就读', 'when-idle': '已排队 · 整件事做完再送到', 'no-wake': '已排队 · 这一步跑完就读，不另外叫醒' },
      read: { now: '已读 · 接着查欧元发票', idle: '已读 · 接着补更新日志', quiet: '已读 · 记下了周五看账单' },
      asked: '问出去了 · 手上的活照常做', answered: '答好了 · 手上的活没停',
      removed: '已撤回 · 它不会读到这句', asleep: '先放着 · 会话没有被叫醒', done: '做完了'
    }
  },

  background: {
    id: 'background',
    title: '命令要跑一小时，会话先去睡。',
    lede: '打包要一小时，会话就等一小时。命令结束，退出码和末尾输出一起回来。安装包大了 2.6 MB，要不要发？在手机上回一句。',
    art: {
      session: '会话', command: '命令', awake: '交代完了', asleep: '睡着，没有模型请求', again: '接着做',
      doneTitle: '后台命令结束', doneMeta: '退出码 0 · 1 小时 1 分', tailNote: '最后 40 行，随结果一起送到',
      tail: ['  ✓ billing      412 项测试', '  ✓ invoices      96 项测试', '  ! bundle: 11.8 MB（上次 9.2 MB）', 'dist/tidepool-0.5.0.tgz'],
      waiting: '1 个待回答问题', question: '安装包比上次大了 2.6 MB，照样发布吗？',
      options: [{ label: '先查哪来的', note: '晚半小时左右', recommended: true }, { label: '照样发布', note: '在更新日志里说明' }],
      recommended: '推荐', submit: '提交', skip: '跳过'
    }
  },

  watch: {
    id: 'watch',
    title: '一天查了 288 次 CI，只叫醒会话一次。',
    lede: '定时器可以只跑一段脚本。拿这一天举例：脚本每五分钟看一眼 CI，正常就安静退出，不调用模型，也不往会话里写一个字。有一次机器没分到，脚本自己重跑。直到测试真的失败，它才叫醒会话去查、去修、回来汇报。',
    ours: '我们自己的 CI 也是这样盯着的。',
    grid: '一天 288 次检查，每格五分钟',
    slider: '选择检查的时间',
    legend: { quiet: '没有模型请求', rerun: '也没有模型请求', wake: '会话醒来干活' },
    totals: ['286 次正常退出', '1 次脚本重跑', '1 次交给 Agent 排查'],
    jump: '看看 {time}',
    states: {
      quiet: { script: 'CI 正常，退出。', title: '会话在睡觉', body: '没有消息，也没有模型请求。' },
      rerun: { script: '运行 1840 没分到机器，已重跑。', title: '会话还在睡', body: '脚本自己处理了，没有花 token。' },
      wake: { script: '运行 1842 有测试失败，已通知会话。', title: '会话醒了' }
    },
    chat: {
      event: 'CI 运行 1842 失败：test/proration.test.js',
      worked: '工作 12 分钟 · 9 次调用',
      reply: '查到了。昨晚合并的改动把时区写死成了 UTC，跨零点的抵扣少算一天。我在分支上改好了，测试已通过，等你早上看过再合并。'
    },
    link: { label: '定时器怎么设', href: docs('timers/') }
  },

  review: {
    id: 'review',
    title: '一家写，另一家挑错。',
    lede: '每个子会话可以用不同厂商的模型，待在不同的机器上。让一个模型改代码，再请另一家的模型从头看一遍，一家看漏的，另一家常常会指出来。任务做完，发起的会话自动收到结果。',
    art: {
      writer: '一家的模型在写', reviewer: '另一家的模型在看', from: '来自', session: '审核抵扣改动',
      finding: 'changedAt 晚于 end 时，left 会变成负数，客户反而要倒贴钱。', fixed: '写的那边改好了'
    }
  },

  transfer: {
    id: 'transfer',
    title: '传个安装包，不用把 SSH 密钥交给模型。',
    lede: '机器接上 Foxwarm 以后，一条命令就能把文件从一台传到另一台，机器之间不用互相配 SSH。模型只下指令、收回执，几百 MB 的安装包不用它读一遍再写一遍，不占上下文，也不会抄错。谁能传、从哪台传到哪台，都可以用规则定：放行、拒绝，或者先问你。',
    art: { allow: '放行', ask: '先问你', model: '模型这边', command: '命令', result: '回执' }
  },

  fork: {
    id: 'fork',
    lead: { body: '几个 Agent 在同一台 Foxwarm 服务器上协作，改代码、跑测试可以分到不同机器。', link: '看看它们怎么连起来' },
    title: '分身以后，两边都知道自己是谁。',
    lede: '在这里分出一个子会话，它带着此刻的上下文，之前压成摘要的部分也能沿着归档查回去。巧在同一次调用会返回两回：这边收到「你是父会话」，那边收到「你是子会话」，于是各做各的。这个办法学自操作系统里的进程 fork。',
    art: {
      ask: '发票和更新日志都要改，分头做吧。', reply: '两件事互不相干，我分一个出去。', call: '创建子会话 · 分叉',
      parent: '你是父会话', child: '你是子会话', parentNext: '那我来改发票。', childNext: '那我来写更新日志。'
    }
  },

  sandbox: {
    id: 'sandbox',
    title: '想要什么样的沙箱，让 Agent 去搭。',
    lede: '让有权限的 Agent 开一个临时容器，只挂载项目目录，不放密钥。容器的网络只通测试站；工具规则另行决定谁能在里面跑命令。测完拆掉。',
    art: { network: '网络：只通测试站', files: '文件：只有 /work', secrets: '密钥：不放进来', life: '做完就拆', alt: '一只狐狸拿着铅笔画图纸，图纸上是一间小屋，另一只狐狸在里面安睡。' }
  },

  redo: {
    id: 'redo',
    title: '小差错当场化解，不用从头再来。',
    items: [
      { id: 'patch', title: '引号弯了直了，补丁照样贴得上', body: '模型常把弯引号、长横线写成键盘上的样子。找位置时，Foxwarm 把它们当成同一个字；找到以后，原文里没要改的地方一个字符都不动。' },
      { id: 'write', title: '文件没写成，几百行不用重写', body: '文件夹不存在，或者同名文件已经在了，写好的内容会先替它留一会儿。马上再试，只要报个编号，换个路径也行。' },
      { id: 'guard', title: '结果太长，先缩正文', body: '退出码、路径这些小字段照样看得见，只把最长的正文缩短，全文另存成文件。这样还放不下，才换成一份概要。' }
    ],
    art: { model: '模型写的', file: '文件里的', lines: '412 行', missing: '没有 docs/ 文件夹', ticket: '编号', second: '第二次只发这个', saved: '全文另存' }
  },

  moreTitle: '查日志、看趋势、改记忆。',
  more: {
    script: {
      title: '翻四十份日志，只说一句结论。', body: 'Agent 可以写一小段脚本，循环调用工具、筛选、汇总，最后只把结论带回对话。中间的输出不占上下文，也省下几十次来回。',
      link: { label: '在演示中看一段脚本', href: demoLinks.automation },
      logs: '40 份日志', answer: '40 份里有 3 份超时，都在凌晨三点备份的时候。'
    },
    artifacts: {
      title: '要一张图，它给你能动手调的。', body: '数据可以变成能筛选、能调平滑程度的图表，算法可以做成能拖动的小演示，就放在回复的两段话之间。',
      before: '这是最近 60 天的结账耗时，单位毫秒：', smooth: '平滑', days: '{n} 天', after: '第 38 天发布 0.5.0 以后，明显快了。', chart: '60 天的结账耗时，发布之后从约 420 毫秒降到约 300 毫秒'
    },
    memory: {
      title: '它记住了什么，打开文件就能看。', body: '记忆是 Agent 文件夹里的 Markdown 文件，记错了，你直接改。常用流程写成 Skill，平时只占一行说明，用到时才读全文。',
      link: { label: '工具、Skill 与 MCP', href: docs('tools-skills-mcp/') },
      heading: 'Tidepool', keep: ['发票先逐行取整，再求和', '测试在 build-box 上跑'], wrong: '每周二发布', right: '每周四发布，等税率表',
      skills: 'Skill', list: [['release', '发布新版本'], ['invoice-check', '核对账单'], ['db-restore', '恢复数据库']], steps: ['停掉写入', '恢复到新库', '对账后再切换']
    }
  },

  close: { title: '装一个，慢慢用。', download: '下载 Foxwarm', docs: '阅读文档' },
  home: { title: '用上几个月，才会在意的事。', all: '看全部功能', questions: ['聊了十万条，还能翻到当时的原话吗？', '测试在跑，能再交代一件事吗？', '谁在半夜盯着 CI？'] }
};

export type FeaturesStrings = typeof featuresZh;

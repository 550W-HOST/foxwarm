import { blogPath, demoSession, docsPath } from './home';

const docs = (page: string) => docsPath('zh', page);

export type Speaker = 'you' | 'agent' | 'tool';
export type RawLine = { who: Speaker; text: string };

export const featuresZh = {
  meta: {
    title: '功能 — Foxwarm',
    description: '一个会话用上几个月会怎样，它忙着的时候怎么插话，没人看着的时候谁来盯：Foxwarm 日常使用中的几项设计。'
  },
  title: ['用上几个月，', '才会在意的事。'],
  lede: '安装和接设备，首页讲过了。这一页讲之后的日子：对话越聊越长怎么办，它忙着的时候怎么插话，夜里谁来盯着。',
  toc: {
    label: '本页内容',
    items: [
      { id: 'long-sessions', label: '聊得久' }, { id: 'interrupt', label: '不用守着' }, { id: 'review', label: '分头做' },
      { id: 'redo', label: '少返工' }, { id: 'more', label: '还有' }
    ]
  },
  speakers: { you: '你', agent: 'Agent', tool: '工具' },

  history: {
    id: 'long-sessions',
    title: '一个会话，从三月聊到十二月。',
    lede: '我们开发 Foxwarm 的主会话，从 2026 年三月一直用到十二月，约十万条消息，一直是同一个会话。近处的事，模型看原文；越久远的，看越概括的摘要。需要当时的原话，就顺着摘要回归档里取。',
    figure: '会话变长时，摘要怎么长',
    rule: '每一级最多留三块。再多一块，最老的两块就合成上一级的一块。',
    rounds: [
      ['快满了。', '原文越聊越长，到 85% 就开始压缩。'],
      ['边压边聊。', '较早的一段在后台写成摘要，会话不停。'],
      ['接着聊。', '换上摘要，空出一大截。下面的归档只增不减。']
    ],
    phases: { rest: '刚压缩完', grow: '原文越来越长', write: '后台在写摘要，会话照常继续', swap: '摘要写好，换上去', merge: '这一级超过三块，最老的两块合成一块', fast: '一轮又一轮' },
    pending: '正在写成摘要', free: '还没用', line: '85% 开始压缩', zoom: '摘要放大看',
    contextLabel: '模型的上下文，整条就是上限',
    recent: '最近的原文',
    archiveLabel: '归档里完整的记录',
    oldest: '最早',
    newest: '现在',
    legend: { fixed: '系统提示和工具说明', live: '上下文里的摘要', old: '已被合并，留在归档', recent: '最近的原文', raw: '归档里的原始消息，一条不少' },
    controls: { play: '播放', pause: '暂停', step: '再压缩一次', slider: '压缩次数', jump: '跳到' },
    count: ['压缩 ', ' 次，摘要 ', ' 块'],
    growth: '从 100 次压缩到 1000 次，会话长到十倍，摘要块只从 13 个变成 22 个。',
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
      title: '我们自己的会话，现在是这样',
      body: '约十万条消息，前面的部分是 15 块摘要，约 2.2 万 token，压缩前占上下文的 8%。',
      bars: [['压缩前，约 26.7 万 token', 267], ['压缩后，约 11.6 万 token', 116]],
      levels: [8, 6, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 1, 1, 1],
      label: '15 个摘要块，从老到新依次为：'
    },
    why: [
      { id: 'decay', title: '越久远的事，越少再用到', body: 'Anderson 和 Schooler（1991）发现，一条信息再被用到的概率，大致随时间按幂律下降。所以细节也按远近来分。' },
      { id: 'merge', title: '每级限量，总数就涨得很慢', body: '满了便合并最老的两个，这个办法来自数据流算法里的指数直方图（Datar 等，2002）。一个块大约覆盖它自己年龄的四分之一。' }
    ],
    tested: '图里的窗口和块大小是示意。上线前，我们拿 222 个真实会话的摘要结构回放过这套规则。',
    limits: '摘要会丢细节。模型要意识到缺了什么，才会去归档里取；你也可以在详细视图里自己逐层展开。按编号和按字面查找随装随用，按意思搜索旧会话需要另配一个向量服务，默认关闭。',
    links: [
      { label: '这套规则是怎么来的', href: blogPath('zh', 'context-timeline') },
      { label: '在演示中看一个压缩过的会话', href: demoSession('tidepool/support') }
    ]
  },

  keep: {
    id: 'keep-going',
    title: '聊这么久，还靠这五件小事。',
    items: [
      { id: 'append', title: '说过的部分，不用每次重新算', body: '每次请求都接着上一次往后写，前面的内容原样不动，服务商就能复用已经算过的部分。压缩会改写其中一段，改完又从那里接着往后写。' },
      { id: 'async', title: '压缩的时候，它没停下', body: '摘要在后台写，会话接着干活。写好以后，在两步之间换上去，这期间新来的内容原样留着，不会丢。', limits: '默认开启，可以按模型关掉，关掉后会等压缩做完再继续。摘要还没写好，上下文就超过了模型上限，也会先等它。' },
      { id: 'images', title: '截图发多了，旧的成批退场', body: '图片快到上限时，一次换下一批旧图，腾出一大块余量。要是每来一张就挪走一张，前面的内容次次都变，缓存也次次作废。换下的图留着标记，需要时再打开。', limits: '用于 OpenAI 类接口，Anthropic 接口不走这套。' },
      { id: 'trim', title: '一万行日志，看过就裁短', body: '上下文快满时，先裁旧的工具输出，留下开头、结尾和取回原文的编号。这一步不调用模型。省得够多才真的裁，不然就直接去写摘要。' },
      { id: 'switch', title: '聊到一半换模型，前面的话都还在', body: '对话和工具结果照样交给新模型。上一个模型的思考内容别家用不了，发送时滤掉就行，记录里一直留着，换回来还能用。' }
    ],
    art: {
      working: '会话', writing: '写摘要', merged: '换上', reused: '沿用缓存', added: '新加', after: '压缩之后', oneByOne: '来一张，挪一张', batch: '攒一批再换', misses: '作废 {n} 次',
      cut: '略去 9,640 行', recall: '原文在 msg#482', record: '完整记录', sent: '发给新模型', talk: '对话', thinking: '思考', result: '工具结果'
    }
  },

  interrupt: {
    id: 'interrupt',
    title: '它在忙，你照样能插话。',
    lede: '想起一件事就直接说。消息先排队，等手上这一步做完，它会带着你的话继续，正在跑的命令不会被打断。不急的事，可以等它忙完再送到，或者先放着、不叫醒它。还没读到之前，你随时可以把消息撤回来。',
    points: '这个会话正在修测试。挑一句发给它：',
    sends: [
      { id: 'now', text: '顺便看看欧元发票的取整对不对。', how: '直接发送', note: '这一步做完就读到' },
      { id: 'idle', text: '都弄好以后，把更新日志补上。', how: '空闲时发送', note: '等整件事做完再送达' },
      { id: 'quiet', text: '记一下，客户周五要看账单。', how: '发送但不唤醒', note: '它闲着时先放着，下次醒来再读' },
      { id: 'btw', text: '/btw 抵扣是按天算还是按小时算？', how: '问句旁的', note: '另外回答，不影响手上的活' }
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
    announce: { queued: '消息已排队', read: '会话读到了你的消息', removed: '消息已移出队列', done: '会话做完了', asleep: '消息先放着，会话没有被叫醒', btw: '旁边的问题有回答了' },
    example: '可以操作的示意，界面照 Foxwarm WebUI 重画，内容是虚构的。',
    limits: '撤回和改发送方式用于你在 WebUI 里发出的消息。/btw 只回答问题，不会动手调用工具。'
  },

  background: {
    id: 'background',
    title: '命令要跑一小时，会话先去睡。',
    lede: '跑得久的命令会转到后台，会话停下来等，不用模型反复查看进度。命令一结束，结果带着最后几十行输出一起送到，它醒来就能接着做，多半不用再翻日志。Foxwarm 重启以后，对话和正在等的事都还在。需要你拿主意时，它会停下来问，用手机打开就能答；问题也会发到接好的聊天软件里，直接回复就行。',
    limits: '机器本身关机，命令会中断。等你批准的操作在 WebUI 里处理，QQ 里也能直接点按钮；Foxwarm 重启后，这类操作要重新发起。',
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
    title: '一夜查了 CI 上百次，只叫醒模型一回。',
    lede: '定时器可以只跑一段脚本。每五分钟看一眼 CI，没事就安静退出，不调用模型，也不往会话里写一个字。机器没分到，脚本自己重跑；测试真的失败，才叫醒会话去查、去修、回来汇报。',
    ours: '我们自己的 CI 就是这样盯着的。',
    grid: '一天 288 次检查，每格五分钟',
    slider: '选择检查的时间',
    legend: { quiet: '脚本看完就退出', rerun: '脚本自己处理', wake: '只有这次用到模型' },
    totals: ['286 次没事', '1 次自己重跑', '1 次叫醒会话'],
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
    example: '示意数据，Tidepool 是虚构项目。',
    limits: '能主动推送的服务，比如 GitHub，也可以用 Webhook 在出事时直接叫醒会话。',
    link: { label: '定时器', href: docs('timers/') }
  },

  review: {
    id: 'review',
    title: '一家写，另一家挑错。',
    lede: '每个子会话可以用不同厂商的模型，待在不同的机器上。让一个模型改代码，再请另一家的模型从头看一遍，一家看漏的，另一家常常会指出来。任务做完，发起的会话自动收到结果；构建好的文件从一台机器传到另一台，不用经过对话。',
    limits: '需要先接入两家的模型。',
    art: {
      writer: '一家的模型在写', reviewer: '另一家的模型在看', from: '来自', session: '审核抵扣改动',
      finding: 'changedAt 晚于 end 时，left 会变成负数，客户反而要倒贴钱。', fixed: '写的那边改好了',
      file: 'tidepool-0.5.0.zip', moved: '不经过对话'
    }
  },

  fork: {
    id: 'fork',
    title: '分身以后，两边都知道自己是谁。',
    lede: '会话可以在当前位置分出一个子会话，之前的对话它全都带着，不用重新交代背景。巧在同一次调用会返回两回：这边收到「你是父会话」，那边收到「你是子会话」，于是各做各的。这个办法学自操作系统里的进程 fork。',
    limits: '只能从会话当前的位置分出。分开以后，两边的对话各记各的。',
    art: {
      ask: '发票和更新日志都要改，分头做吧。', reply: '两件事互不相干，我分一个出去。', call: '创建子会话 · 分叉',
      parent: '你是父会话', child: '你是子会话', parentNext: '那我来改发票。', childNext: '那我来写更新日志。'
    }
  },

  sandbox: {
    id: 'sandbox',
    title: '想要什么样的沙箱，让 Agent 去搭。',
    lede: '有的活只该碰一个文件夹，有的要联网但不能带密钥，有的用完就该拆掉。你说清楚要求，权限高的 Agent 就能给干活的 Agent 搭一间合适的。Foxwarm 提供零件：接入机器的节点、按需开出环境的 Provider，还有限制工具的规则。',
    limits: 'Foxwarm 不带现成的沙箱。登记 Provider 要管理员授权；隔离有多牢，取决于搭出来的环境，规则本身不是隔离。',
    art: { network: '网络：只通测试站', files: '文件：只有 /work', secrets: '密钥：不放进来', life: '做完就拆', alt: '一只狐狸拿着铅笔画图纸，图纸上是一间小屋，另一只狐狸在里面安睡。' }
  },

  redo: {
    id: 'redo',
    title: '小差错当场化解，不用从头再来。',
    items: [
      { id: 'patch', title: '引号弯了直了，补丁照样贴得上', body: '模型常把弯引号、长横线写成键盘上的样子。找位置时，Foxwarm 把它们当成同一个字；找到以后，原文里没要改的地方一个字符都不动。' },
      { id: 'write', title: '文件没写成，几百行不用重写', body: '文件夹不存在，或者同名文件已经在了，写好的内容会先留着。再试一次只要报个编号，换个路径也行。', limits: '只保留一小会儿，只在同一个会话里能用。' },
      { id: 'guard', title: '结果太长，先缩正文', body: '退出码、路径这些小字段照样看得见，只把最长的正文缩短，全文另存成文件。这样还放不下，才换成一份概要。' }
    ],
    art: { model: '模型写的', file: '文件里的', lines: '412 行', missing: '没有 docs/ 文件夹', ticket: '编号', second: '第二次只发这个', saved: '全文另存' }
  },

  moreTitle: '还有几样，用着用着会喜欢上。',
  more: {
    script: {
      title: '翻四十份日志，只说一句结论。', body: 'Agent 可以写一小段脚本，循环调用工具、筛选、汇总，最后只把结论带回对话。中间的输出不占上下文，也省下几十次来回。',
      logs: '40 份日志', answer: '40 份里有 3 份超时，都在凌晨三点备份的时候。'
    },
    artifacts: {
      title: '要一张图，它给你能动手调的。', body: '数据可以变成能筛选、能调平滑程度的图表，算法可以做成能拖动的小演示，就放在回复的两段话之间。',
      before: '这是最近 60 天的结账耗时，单位毫秒：', smooth: '平滑', days: '{n} 天', after: '第 38 天发布 0.5.0 以后，明显快了。', chart: '60 天的结账耗时，发布之后从约 420 毫秒降到约 300 毫秒', limits: '示意数据。'
    },
    memory: {
      title: '它记住了什么，打开文件就能看。', body: '记忆是 Agent 文件夹里的 Markdown 文件，记错了，你直接改。常用流程写成 Skill，平时只占一行说明，用到时才读全文。',
      heading: 'Tidepool', keep: ['发票先逐行取整，再求和', '测试在 build-box 上跑'], wrong: '每周二发布', right: '每周四发布，等税率表',
      skills: 'Skill', list: [['release', '发布新版本'], ['invoice-check', '核对账单'], ['db-restore', '恢复数据库']], steps: ['停掉写入', '恢复到新库', '对账后再切换']
    }
  },

  close: { title: '装一个，慢慢用。', download: '下载 Foxwarm', docs: '阅读文档' },
  home: { title: '用上几个月，才会在意的事。', all: '看全部功能', items: ['long-sessions', 'interrupt', 'watch'] }
};

export type FeaturesStrings = typeof featuresZh;

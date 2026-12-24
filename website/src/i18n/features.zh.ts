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
  speakers: { you: '你', agent: 'Agent', tool: '工具' },

  history: {
    id: 'long-sessions',
    title: '一个会话，从三月聊到十二月。',
    lede: '我们开发 Foxwarm 的主会话，从 2026 年三月一直用到十二月，约十万条消息，一直是同一个会话。近处的事，模型看原文；越久远的，看越概括的摘要。需要当时的原话，就顺着摘要回归档里取。',
    figure: '会话变长时，摘要怎么长',
    rule: '上下文快满时，Foxwarm 把较早的原文写成一个摘要块。每一级最多留三个；再多一个，最老的两个就合成上一级的一个。',
    contextLabel: '模型现在看到的',
    recent: '最近原文',
    archiveLabel: '归档里完整的记录',
    oldest: '最早',
    newest: '现在',
    legend: { live: '在上下文里', old: '已被合并，留在归档', raw: '原始消息，一条不少' },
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
      body: '约十万条消息，在上下文里是 15 个摘要块，加上最近的原文。',
      levels: [8, 6, 5, 5, 4, 4, 4, 3, 3, 3, 2, 2, 1, 1, 1],
      label: '15 个摘要块，从老到新依次为：'
    },
    why: [
      { id: 'decay', title: '越久远的事，越少再用到', body: 'Anderson 和 Schooler（1991）发现，一条信息再被用到的概率，大致随时间按幂律下降。所以细节也按远近来分。' },
      { id: 'merge', title: '每级限量，总数就涨得很慢', body: '满了便合并最老的两个，这个办法来自数据流算法里的指数直方图（Datar 等，2002）。一个块大约覆盖它自己年龄的四分之一。' }
    ],
    tested: '上线前，我们拿 222 个真实会话的摘要结构回放过这套规则。',
    limits: '摘要会丢细节。模型要意识到缺了什么，才会去归档里取；你也可以在详细视图里自己逐层展开。按编号和按字面查找随装随用，按意思搜索旧会话需要另配一个向量服务，默认关闭。',
    links: [
      { label: '这套规则是怎么来的', href: blogPath('zh', 'context-timeline') },
      { label: '在演示中看一个压缩过的会话', href: demoSession('tidepool/support') }
    ]
  },

  interrupt: {
    id: 'interrupt',
    title: '它在忙，你照样能插话。',
    lede: '想起一件事就直接说。消息先排队，等手上这一步做完，它会带着你的话继续，正在跑的命令不会被打断。还没读到之前，你随时可以把消息撤回来。',
    points: '这个会话正在修测试。挑一句发给它：',
    sends: [
      { id: 'now', text: '顺便看看欧元发票的取整对不对。', how: '直接发送', note: '这一步做完就读到' },
      { id: 'idle', text: '都弄好以后，把更新日志补上。', how: '空闲时发送', note: '等整件事做完再送达' },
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
      changelog: '更新 CHANGELOG.md', changelogDone: '更新日志补好了，加在 0.5.0 下面。',
      btw: '按实际剩余时间算，精确到毫秒，不会凑成整天。'
    },
    announce: { queued: '消息已排队', read: '会话读到了你的消息', removed: '消息已移出队列', done: '会话做完了', btw: '旁边的问题有回答了' },
    example: '可以操作的示意，界面照 Foxwarm WebUI 重画，内容是虚构的。',
    limits: '撤回和改发送方式用于你在 WebUI 里发出的消息。/btw 只回答问题，不会动手调用工具。'
  },

  background: {
    id: 'background',
    title: '命令要跑一小时，会话先去睡。',
    lede: '跑得久的命令会转到后台，会话停下来等，不用模型反复查看进度。命令一结束，它自己醒来接着做。Foxwarm 重启以后，对话和正在等的事都还在。需要你拿主意时，它会停下来问，用手机打开就能答；问题也会发到接好的聊天软件里，直接回复就行。',
    limits: '机器本身关机，命令会中断。等你批准的操作在 WebUI 里处理，QQ 里也能直接点按钮；Foxwarm 重启后，这类操作要重新发起。',
    sketch: '一条时间线：会话醒着、睡着、被叫醒，中间横着一条跑了一小时的命令；手机上有一张提问卡片。'
  },

  watch: {
    id: 'watch',
    title: '一夜查了 CI 上百次，只叫醒模型一回。',
    lede: '定时器可以只跑一段脚本。每五分钟看一眼 CI，没事就安静退出，不调用模型，也不往会话里写一个字。机器没分到，脚本自己重跑；测试真的失败，才叫醒会话去查、去修、回来汇报。',
    ours: '我们自己的 CI 就是这样盯着的。',
    grid: '一天 288 次检查，每格五分钟',
    slider: '选择检查的时间',
    legend: { quiet: '脚本看完就退出', rerun: '脚本自己处理', wake: '叫醒会话' },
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
    sketch: '一份改动在两张桌子之间来回：左边是写的模型，右边是另一家的模型，在改动上圈出一处；下面两台机器之间传着一个安装包。'
  },

  moreTitle: '还有几样，用着用着会喜欢上。',
  more: [
    { id: 'script', title: '翻四十份日志，只说一句结论。', body: 'Agent 可以写一小段脚本，循环调用工具、筛选、汇总，最后只把结论带回对话。中间的输出不占上下文，也省下几十次来回。', sketch: '四十条细线汇进一段脚本，出来一行字。' },
    { id: 'channels', title: '电脑上聊到一半，路上用 Telegram 接着说。', body: '聊天软件可以接到一个已有的会话上，网页里和 Telegram、微信里说的是同一段对话。在 QQ 群里被 @ 时，它还能看到前面几句群聊，知道大家在说什么。', limits: '渠道需要先配置。带上群聊前文目前是 QQ 渠道的功能。', sketch: '同一段对话，左半截在电脑窗口里，右半截在手机里，气泡首尾相接。' },
    { id: 'artifacts', title: '要一张图，它给你能动手调的。', body: '数据可以变成能筛选、能调平滑程度的图表，算法可以做成能拖动的小演示，就放在回复的两段话之间。', sketch: '一段回复里嵌着折线图，手指正在拖平滑滑块。' },
    { id: 'previews', title: '网站跑在那台机器的 localhost，你在自己的浏览器里打开。', body: 'Agent 在构建机上起了开发服务器，你点一下就能看到页面。那台机器不用对外开放端口，只有登录你的 Foxwarm、并且有完整权限的人才看得到。', limits: '需要给预览配一个单独的域名和证书。', sketch: '机器里亮着一扇小窗，拉一条线，在你的浏览器里变成一整页。' },
    { id: 'memory', title: '它记住了什么，打开文件就能看。', body: '记忆是 Agent 文件夹里的 Markdown 文件，记错了，你直接改。常用流程写成 Skill，平时只占一行说明，用到时才读全文。', sketch: '一页打开的 Markdown，有一行被划掉重写；旁边一排合着的小册子，只有一本翻开。' },
    { id: 'waterfall', title: '这一小时花在哪了，摊开看。', body: '瀑布图把每次模型请求和工具调用画在同一条时间轴上，子会话排在下面，附上时间、token 和估算费用。', sketch: '真实瀑布图的局部放大，最长的一条旁边标着用时和费用。' }
  ] as { id: string; title: string; body: string; limits?: string; sketch: string }[],
  sketchLabel: '草图',

  close: { title: '装一个，慢慢用。', download: '下载 Foxwarm', docs: '阅读文档' },
  home: { title: '用上几个月，才会在意的事。', all: '看全部功能', items: ['long-sessions', 'interrupt', 'watch'] }
};

export type FeaturesStrings = typeof featuresZh;

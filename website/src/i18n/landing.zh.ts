import { githubUrl } from './home';

const docs = (page = '') => `/zh/docs/${page}`;

export const landingZh = {
  meta: {
    title: 'Foxwarm — 从一台电脑，到你自己的 AI 云',
    description: 'Foxwarm 是开源的 AI Agent 平台：可以作为桌面应用在一台电脑上运行，可以部署在服务器上，连接你的电脑、手机、聊天软件和各种设备，也可以为团队或客户搭建多租户服务。'
  },
  nav: { features: '工作方式', collaboration: '协作', devices: '设备', permissions: '权限' },
  hero: {
    eyebrow: '开源 AI Agent 平台',
    title: ['从一台电脑，', '到你自己的 ', 'AI 云。'],
    lede: '在电脑上运行 Agent，或部署到服务器，用手机调度多台设备。你还可以为团队和客户搭建自己的多租户平台。',
    actions: { desktop: '下载桌面版', server: '部署服务器', demo: '浏览在线演示' },
    facts: ['MIT 许可', '自选模型', '自管权限'], demoNote: '演示工作区为只读回放，可查看会话和工具调用。'
  },
  scale: {
    label: '选择规模',
    pause: '暂停动画',
    play: '播放动画',
    states: [
      {
        id: 'solo',
        name: '单机',
        title: '一台电脑就够了。',
        body: '安装桌面版，接入模型，Agent 就能访问本机文件、运行命令。',
        description: '示意图：一台笔记本电脑里运行着 Foxwarm，它连接模型服务，并使用这台电脑上的文件和命令。'
      },
      {
        id: 'multi',
        name: '多设备',
        title: '一条消息，两台机器一起开工。',
        body: '手机发来任务，服务器分给 Linux 和 Windows，再把结果发回手机。',
        description: '示意图：Foxwarm 运行在一台常开的服务器上。电脑、手机、聊天软件和 Webhook 向它发来任务；Linux、Windows、Mac、Android、浏览器和 NAS 作为节点执行工作。一条消息从手机发出，服务器把任务分给 Linux 和 Windows，再把结果送回手机。'
      },
      {
        id: 'cloud',
        name: '云平台',
        title: '运营你自己的 Agent 服务。',
        body: '每个租户都有自己的空间和子域名。你统一管理账户、模型和每周预算。',
        description: '示意图：Foxwarm 部署成一个平台，里面有三个租户空间，各自带着子域名、Agent 和每周模型预算；平台统一管理账户、模型和预算，数据存放在 PostgreSQL 和对象存储里。每个空间连接自己的执行节点。'
      }
    ],
    art: {
      laptop: '你的电脑',
      phone: '手机',
      chat: '聊天软件',
      webhook: 'Webhook',
      server: '常开的服务器',
      model: '模型 API',
      skills: 'Skill · MCP',
      files: '本机文件',
      commands: '命令行',
      linux: 'Linux',
      windows: 'Windows',
      mac: 'Mac',
      android: 'Android',
      browser: '浏览器',
      nas: 'NAS · 路由器',
      coreChips: ['Agent', '记忆', '规则'],
      platformChips: ['账户与邀请', '平台模型', '每周预算'],
      storage: ['PostgreSQL', '对象存储'],
      spaces: [
        { name: '空间 A', host: 'a.example.com', budget: 0.42 },
        { name: '空间 B', host: 'b.example.com', budget: 0.7 },
        { name: '空间 C', host: 'c.example.com', budget: 0.24 }
      ],
      budget: '本周预算'
    }
  },
  strip: [
    { label: '模型', items: ['OpenAI 兼容 API', 'Anthropic', '本地网关'] },
    { label: '渠道', items: ['微信', '企业微信', 'QQ', 'Telegram', 'Matrix'] },
    { label: '接入', items: ['MCP', 'Webhook'] },
    { label: '平台', items: ['Windows', 'macOS', 'Linux', 'Android', 'Docker'] }
  ],
  reach: {
    eyebrow: '入口与执行',
    title: '在习惯的地方说，在合适的机器上做。',
    lede: '任选一个入口，再选一个执行环境。换了机器，会话和记忆依然留在 Foxwarm 服务器上。',
    ask: '从哪里使用',
    run: '在哪里执行',
    coreItems: ['Agent', '会话', '记忆', 'Skill', '规则'],
    coreFoot: '集中配置模型和 MCP',
    entries: [
      { id: 'wechat', name: '微信', via: '在微信里给机器人发消息' },
      { id: 'webui', name: '电脑 WebUI', via: '在电脑浏览器里打开会话' },
      { id: 'desktop', name: '桌面应用', via: '在桌面应用里切换到服务器实例' },
      { id: 'phone', name: '手机 WebUI', via: '在手机上继续同一个会话' },
      { id: 'telegram', name: 'Telegram', via: '在绑定的 Telegram 群里提问' },
      { id: 'work', name: '企业微信 · QQ · Matrix', via: '把团队群聊接到已有会话' },
      { id: 'webhook', name: 'Webhook', via: '外部事件触发预先配置的会话' }
    ],
    targets: [
      { id: 'linux', name: 'Linux 服务器', say: '网页一直报 502，帮我找找原因。', result: 'Agent 在服务器上检查日志和服务状态，把原因和修复建议发回会话。' },
      { id: 'windows', name: 'Windows 电脑', say: '把季度报表导出成 PDF 发给我。', result: '通过 Windows 上的 Node 应用看屏幕、点击菜单，导出报表后发回 PDF。' },
      { id: 'mac', name: 'Mac', say: '帮我构建一个新版的 macOS 应用。', result: '在 Mac 上调用本机的开发工具，构建完成后把产物发回会话。' },
      { id: 'browser', name: '浏览器标签页', say: '把后台这周的新工单整理成一张表。', result: '通过浏览器扩展查看你共享的标签页，利用已有的登录状态整理工单。' },
      { id: 'docker', name: 'Docker 容器', say: '给新版本跑一遍安装测试。', result: '在单独的容器节点上安装发布包，运行测试并汇总结果。' },
      { id: 'shell', name: 'NAS · Shell 节点', say: 'NAS 的硬盘还剩多少空间？', result: '通过 Shell 节点运行磁盘检查命令，列出剩余空间最少的分区。' },
      { id: 'android', name: 'Android 手机', say: '在测试机上走一遍新版应用的注册流程。', result: 'Android Node 应用让 Agent 读屏、点按和输入。手机既能用来发任务，也能接任务。' },
      { id: 'matrix', name: '三台构建机', say: '在 Linux、Windows 和 macOS 上各跑一遍测试。', result: 'Agent 开三个子会话，在三台机器上并行测试，最后汇总结果。' }
    ],
    example: '任务示例',
    presets: [
      { name: '远程查服务器', entry: 'wechat', target: 'linux' },
      { name: '用手机操作电脑', entry: 'phone', target: 'windows' },
      { name: '三端并行构建', entry: 'desktop', target: 'matrix' },
      { name: '自动测试新版本', entry: 'webhook', target: 'docker' }
    ]
  },
  team: {
    eyebrow: '多 Agent 协作',
    title: '交给它一个项目，看看它如何完成。',
    lede: '一个 Agent 负责协调，其他 Agent 分头设计、实现和测试。打开任意一个子会话，都能看到进展，也能随时追加要求。',
    badge: '场景示意',
    windowTitle: '深色模式',
    request: '给这个项目加上深色模式，分别在 Windows、macOS 和 Linux 上验证，最后把结果发到项目群。',
    requestFrom: '你 · WebUI',
    progress: '项目进度',
    pickLabel: '选择一个会话，查看它的记录',
    play: '播放',
    pause: '暂停',
    replay: '重播',
    status: { wait: '等待中', run: '进行中', done: '已完成' },
    steer: { from: '你 · 手机', text: '顺便支持跟随系统主题。' },
    rows: [
      {
        id: 'lead',
        name: '项目负责人',
        where: 'Foxwarm 服务器',
        start: 0,
        done: 6,
        log: [
          { at: 0, text: '收到任务，拆成设计、实现、三平台测试和评审。' },
          { at: 1, text: '开了两个子会话：界面设计、前端实现。' },
          { at: 3, text: '收到手机上的新要求，转给了前端实现。' },
          { at: 4, text: '实现完成，开始在 Windows 和 macOS 上测试。' },
          { at: 5, text: '三个平台全部通过，交给评审 Agent。' },
          { at: 6, text: '把总结发到了「项目群」。' }
        ]
      },
      {
        id: 'design',
        name: '界面设计',
        where: '浏览器',
        start: 1,
        done: 2,
        log: [
          { at: 1, text: '在你共享的设计稿标签页里取色，整理深色配色。' },
          { at: 2, text: '配色和组件样式已交给前端实现。' }
        ]
      },
      {
        id: 'frontend',
        name: '前端实现',
        where: 'Linux 容器',
        start: 1,
        done: 4,
        log: [
          { at: 1, text: '开始实现深色主题。' },
          { at: 3, text: '负责人转来新要求：跟随系统主题。' },
          { at: 4, text: '实现完成，Linux 上的测试全部通过。' }
        ]
      },
      {
        id: 'windows',
        name: 'Windows 测试',
        where: 'Windows 电脑',
        start: 4,
        done: 5,
        log: [
          { at: 4, text: '安装新构建，在应用里逐页切换主题。' },
          { at: 5, text: '界面检查通过，附上了截图。' }
        ]
      },
      {
        id: 'mac',
        name: 'macOS 测试',
        where: 'Mac mini',
        start: 4,
        done: 5,
        log: [
          { at: 4, text: '拉取分支，运行构建和单元测试。' },
          { at: 5, text: 'macOS 上全部通过。' }
        ]
      },
      {
        id: 'review',
        name: '代码评审',
        where: '评审 Agent',
        start: 5,
        done: 6,
        log: [
          { at: 5, text: '读取改动和三个平台的测试结果。' },
          { at: 6, text: '评审通过，另提了一处对比度建议。' }
        ]
      }
    ],
    summary: {
      title: '已发到「项目群」',
      items: ['实现完成', 'Windows 通过', 'macOS 通过', 'Linux 通过', '评审通过']
    },
    real: {
      eyebrow: '真实界面',
      title: '走进真实的工作区。',
      body: '打开另一段真实录制：修复计费问题的子会话在 build-box 上跑测试，文档 Agent 同时撰写客户说明。展开左侧的会话树，可以分别查看两边的记录。',
      link: '在演示中打开这个会话',
      caption: 'Foxwarm WebUI 截图 · 虚构项目 · 只读回放',
      alt: '一个会话并行启动两个子会话：一个在 build-box 节点上，一个在单独的文档 Agent 下；等两者完成后汇总它们的汇报。'
    }
  },
  devices: {
    eyebrow: '设备与节点',
    demo: '在演示中查看 Agent 如何使用构建节点',
    title: '让 Agent 用上你手边的设备。',
    lede: '把设备作为节点接到服务器。模型和 MCP 在服务器上配置，接入新节点时无需再填模型密钥。',
    items: [
      { id: 'windows', name: 'Windows', guide: docs('installing/#node-app-windows'), via: 'Foxwarm Node 应用、命令行客户端', can: '文件和命令；Node 应用还能截屏、点击和输入，操作桌面应用。' },
      { id: 'mac', name: 'Mac', guide: docs('installing/#node-app-macos'), via: 'Foxwarm Node 应用、命令行客户端', can: '文件、命令和开发工具。' },
      { id: 'linux', name: 'Linux', via: '原生命令行客户端', can: '文件、命令、构建和部署。x64 上不需要额外的运行时。' },
      { id: 'android', name: 'Android', guide: docs('installing/#android-node'), via: 'Android Node 应用', can: '读取屏幕、点按、输入、打开应用。' },
      { id: 'browser', name: '浏览器', via: '浏览器扩展', can: '操作你共享的标签页和窗口，用的是你已登录的账号。' },
      { id: 'container', name: '容器', via: 'Docker', can: '给任务一个单独的执行环境，数据通过挂载目录保留。' },
      { id: 'nas', name: 'NAS · 路由器', guide: `${githubUrl}/blob/main/docs/node-client.md#shell-only-node`, via: 'Shell 节点', can: '运行 Shell 命令。' },
      { id: 'provider', name: '自定义环境', via: 'Node Provider', can: '按需创建执行环境，能力取决于你的适配器。' }
    ],
    shell: {
      eyebrow: 'Shell 节点',
      title: '甚至不用装运行时。',
      body: '只要有 POSIX sh、curl 和几样基础命令，一台设备就能接入 Foxwarm，让 Agent 在上面运行命令。不需要 Node.js、Python 或其他语言运行时，也不会安装服务。',
      needs: '需要的命令',
      tools: ['sh', 'curl', 'mktemp', 'mkfifo', 'dd', 'wc', 'head', 'tail', 'cat', 'mv', 'rm', 'mkdir', 'chmod', 'sleep', 'date', 'sed', 'tr'],
      note: 'BusyBox 通常带齐这些命令，但不同固件可能有删减，启动时会列出缺少的命令。Windows 也有独立的 PowerShell 客户端。',
      link: { label: 'Shell 节点说明（英文）', href: `${githubUrl}/blob/main/docs/node-client.md#shell-only-node` },
      art: ['NAS', '树莓派', '路由器', '旧电脑']
    },
    link: { label: '配置节点', href: docs('nodes/') }
  },
  rules: {
    eyebrow: '权限与规则',
    title: '你的 Agent。你的机器。你的规则。',
    lede: '哪些工具可以直接用，哪些操作需要你批准？给每个 Agent 分别设定。下级 Agent 的权限受上级约束。',
    agentLabel: '选择 Agent',
    example: '规则示例',
    nodeLabel: '在哪个节点上',
    tool: 'exec · 运行命令',
    admin: '你（管理员）',
    dev: '开发',
    agents: [
      { id: 'frontend', name: '前端', parent: 'dev' },
      { id: 'qa', name: '测试', parent: 'dev' },
      { id: 'support', name: '客服', parent: 'admin' }
    ],
    nodes: [
      { id: 'dev-sandbox', name: '开发容器' },
      { id: 'test-win', name: '测试用 Windows' },
      { id: 'production', name: '生产服务器' }
    ],
    results: { allow: '允许', ask: '先问你', deny: '拒绝' },
    reasons: {
      'frontend/dev-sandbox': '前端 Agent 可以在开发容器里运行命令。',
      'frontend/test-win': '测试机只开放给测试 Agent。',
      'frontend/production': '命令会先停下来，等你在 WebUI 里批准或拒绝。',
      'qa/dev-sandbox': '测试可以在开发容器上运行命令。',
      'qa/test-win': '测试 Agent 已获准在这台机器上运行命令。',
      'qa/production': '测试 Agent 无权在生产服务器上运行命令。',
      'support/dev-sandbox': '客服只能用工单系统的 MCP 工具，没有节点命令权限。',
      'support/test-win': '客服只能用工单系统的 MCP 工具，没有节点命令权限。',
      'support/production': '客服只能用工单系统的 MCP 工具，没有节点命令权限。'
    },
    approval: { reason: '理由：生产服务器上的命令' },
    note: '工具规则决定能否发起调用。获准执行的命令能访问哪些文件和网络资源，由节点的操作系统和网络配置决定。',
    link: { label: '访问控制', href: docs('access-control/') }
  },
  capabilities: {
    eyebrow: '平台能力',
    title: '搭起自己的 Agent 工作台。',
    memory: {
      title: '会话可以跑上好几天',
      body: '服务重启后接着进行。上下文快满时，较早的内容压缩成分层摘要，原文留在归档里，需要时再取回。',
      alt: '压缩后的 Foxwarm 会话：用户要求给出某个工单背后的原始输出，Agent 用 recall 工具检索归档，并引用了之前命令打印的那一行。',
      docs: { label: '压缩和回溯', href: docs('history-search/') },
      demo: '在演示中打开'
    },
    items: [
      { id: 'skills', href: docs('tools-skills-mcp/'), title: 'Skill 与 MCP', body: '把工作流程写成 Skill，需要时才加载。接入外部 MCP 工具，也可以把 Foxwarm 作为 MCP 服务开放给其他程序。' },
      { id: 'toolscript', href: '/demo/#session/gallery%2Fautomation', title: 'ToolScript', body: '用一段小脚本串起多次工具调用，省去一来一回。' },
      { id: 'timers', href: docs('timers/'), title: '定时器与 Webhook', body: '按时检查和汇报；外部系统发来事件时，唤醒对应的会话。' },
      { id: 'models', href: docs('model-options/'), title: '模型随你选', body: 'OpenAI 兼容接口、Anthropic 和本地网关，不同 Agent、不同会话可以用不同模型。' },
      { id: 'code', href: docs('webui/'), title: 'Code 与终端', body: '把终端放在对话旁边，还可以启用基于 VS Code 的编辑器。' }
    ]
  },
  download: {
    eyebrow: '下载与部署',
    title: '从一台电脑开始，按需扩展。',
    desktop: '桌面版', server: '服务器', cloudName: '云平台', android: 'Android 节点',
    cloud: {
      title: '多租户服务',
      body: '为团队或客户提供独立的 Agent 工作空间。',
      name: '自行部署和运营',
      items: ['每个租户有自己的空间和子域名', '账户和成员邀请', '运营方提供模型，按周设置预算', '数据存放在 PostgreSQL 和对象存储', '用 Docker Compose 或 Helm 部署'],
      note: '在自己的基础设施上运行，由你管理租户、成员和用量。',
      link: { label: '在 GitHub 上查看源代码', href: githubUrl }
    }
  },
  close: {
    title: '开源，MIT 许可。',
    sub: '从今天的一台电脑开始。',
    steps: [
      { title: '安装', body: '下载桌面版，或在服务器上运行一行安装命令。' },
      { title: '添加模型', body: '打开 Setup → Models，填写服务商、模型 ID 和 API Key。' },
      { title: '开始会话', body: '和默认 Agent 对话；需要时再添加节点、渠道和更多 Agent。' }
    ],
    actions: { download: '下载 Foxwarm', docs: '阅读文档', github: 'GitHub' }
  }
};

export type LandingStrings = typeof landingZh;

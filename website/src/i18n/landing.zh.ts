import { docsPath, featuresPath, githubUrl, hostedGuide } from './home';

const docs = (page: string) => docsPath('zh', page);

export const landingZh = {
  meta: {
    title: 'Foxwarm — 出门前交代一句，几台机器接着干',
    description: 'Foxwarm 是开源、自部署的 AI Agent 平台。一台电脑就能跑，也能接上你的几台机器；用手机派活，Agent 在各台机器上动手，你设为需要批准的操作会停下来等你。'
  },
  nav: { swarm: '分工', features: '工作方式', devices: '设备', permissions: '权限', secrets: '密钥' },
  hero: {
    eyebrow: '开源、自部署的 AI Agent 平台',
    title: ['出门前交代一句，', '几台机器', '接着干。'],
    lede: '一台电脑就能跑。接上几台机器，就能从手机发一句：“查查网站为什么报 502，顺便在构建机上跑测试。”你设为需要批准的操作，比如重启服务，会先停下来问你。',
    actions: { desktop: '下载桌面版', server: '部署服务器', demo: '看演示回放' },
    facts: ['MIT 许可', '自选模型', '自管权限'], demoNote: '在线演示是只读回放，可查看会话和工具调用。'
  },
  recording: {
    beats: ['手机上交代一句', '两台机器同时开工', '重启线上服务，先问你', '结果发回手机'],
    play: '播放',
    pause: '暂停',
    note: '真实运行，等待部分已加速。Tidepool 是虚构项目。',
    description: '录屏：在手机上发出“官网报 502，查一下原因。顺便在构建机上把 1.8 的测试跑一遍。”Foxwarm 开了两个子会话，一个在 web-server 上查日志和配置，另一个同时在 build-box 上跑测试。查到原因后，需要在线上服务器运行重启命令，会话停下来等批准；在手机上点“批准”后，命令执行，手机收到原因、处理结果和测试结果。'
  },
  swarm: {
    title: '任务可以层层分，权限也能越分越小。',
    lede: 'Foxwarm 的名字来自 fox swarm，一群狐狸。一台电脑、一个 Agent 就能开工。可假如有一百个 Agent 同时干活，你不可能盯着每一条命令。所以分工也能往下交：你授权后，Agent 可以创建子 Agent，给它任务，指定它能用的机器。往下每一层，都得遵守上面定的工具规则。',
    ask: '比如，测试脚本清错了目录。你愿意让它碰到哪些文件？',
    release: { title: '准备发布', agent: '发布 Agent', where: '构建机、测试机', stamp: '上线前先问我' },
    pack: { title: '打包', agent: '构建 Agent', where: '构建机', may: '运行构建命令' },
    verify: { title: '验证安装包', agent: '测试 Agent', where: '测试机', may: '创建临时容器' },
    install: { title: '试装', agent: '试装 Agent', where: '临时容器', may: '只放一份测试副本' },
    original: '原始安装包', copy: '测试副本', safe: '还在', wrong: '清理脚本误删了测试副本',
    play: '看一次误删过程', again: '再看一次',
    close: '工具规则决定谁能在哪儿运行命令。容器里只放副本，清理脚本就碰不到外面的原件。',
    link: '看看工具规则怎么判'
  },
  scale: {
    heading: ['从一台电脑，', '到你自己的 AI 云。'],
    lede: '在电脑上运行 Agent，或部署到服务器，用手机调度多台设备。你还可以为团队和客户搭建自己的多租户平台。',
    label: '选择规模',
    pause: '暂停动画',
    play: '播放动画',
    states: [
      {
        id: 'solo',
        name: '单机',
        title: '一台电脑就够了。',
        body: '安装桌面版，接入模型，Agent 就能访问本机文件、运行命令。',
        action: '下载桌面版',
        description: '示意图：一台笔记本电脑里运行着 Foxwarm，它连接模型服务，并使用这台电脑上的文件和命令。'
      },
      {
        id: 'multi',
        name: '多设备',
        title: '一条消息，两台机器一起开工。',
        body: '手机发来任务，服务器分给 Linux 和 Windows，再把结果发回手机。',
        action: '部署服务器',
        description: '示意图：Foxwarm 运行在一台常开的服务器上。电脑、手机、聊天软件和 Webhook 向它发来任务；Linux、Windows、Mac、Android、浏览器和 NAS 作为节点执行工作。一条消息从手机发出，服务器把任务分给 Linux 和 Windows，再把结果送回手机。'
      },
      {
        id: 'cloud',
        name: '云平台',
        title: '运营你自己的 Agent 服务。',
        body: '每个租户都有自己的空间和子域名。你统一管理账户、模型和每周预算。',
        action: '自建 Cloud 模式',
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
      spaces: ['空间 A', '空间 B', '空间 C'],
      budget: '本周预算'
    }
  },
  hands: {
    title: '多接一台机器，不用再装一个 Agent。',
    lede: 'Agent 都在你的 Foxwarm 服务器上。给新机器装好节点程序，配对后就能派活，模型密钥不用拷过去。换台机器接着干，消息和工具调用还在原来的会话里。谁能在哪台机器上做什么，也在服务器上统一设。',
    link: { label: '接入第一台机器', href: docs('nodes/') },
    art: {
      usual: '每台机器各跑一个 Agent', ours: 'Foxwarm：Agent 在一处，机器分头干活',
      machines: ['开发机', '构建机'], layers: ['Agent', '模型与 MCP 配置', '本机会话记录'],
      proxy: '可选：模型与 MCP 代理', ties: '另接消息和文件传输',
      server: '你的 Foxwarm 服务器', agents: ['开发 Agent', '审核 Agent'], config: '模型与 MCP 配置', rules: '工具规则与审批',
      result: '构建机 · 21 项测试通过', builtin: '发消息、传文件，Foxwarm 都能办', node: '节点', work: ['改代码', '跑测试'],
      alt: '左图：开发机和构建机里各有一个 Agent、一份模型与 MCP 配置和一份会话记录，密钥想留在外面可以另设代理，消息和文件传输也要另接。右图：两个 Agent、模型与 MCP 配置、工具规则与审批都在 Foxwarm 服务器上，两台机器里各只有一个节点，一台改代码，一台跑测试，21 项测试通过的结果回到服务器上的会话里。'
    }
  },
  reach: {
    eyebrow: '入口与执行',
    title: '在习惯的地方说，在合适的机器上做。',
    lede: '任选一个入口，再选一个执行环境。换了机器，会话和记忆依然留在 Foxwarm 服务器上。',
    ask: '从哪里使用',
    run: '在哪里执行',
    coreItems: ['Agent', '会话', '记忆', 'Skill', '规则'],
    coreFoot: '集中配置模型和 MCP',
    entries: [
      { id: 'webui', name: '电脑 WebUI', via: '在电脑浏览器里打开会话' },
      { id: 'desktop', name: '桌面应用', via: '在桌面应用里切换到服务器实例' },
      { id: 'phone', name: '手机 WebUI', via: '在手机上继续同一个会话' },
      { id: 'wechat', name: '微信', via: '在微信里给机器人发消息' },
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
    presets: ['远程查服务器', '用手机操作电脑', '三端并行构建', '自动测试新版本'],
    more: {
      body: '别的程序也能派活：外部系统发来事件，用 Webhook 唤醒会话；支持 MCP 的客户端，可以直接调用 Foxwarm。',
      links: [{ label: 'Webhook', href: docs('webhooks/') }, { label: '外部 MCP 客户端', href: docs('mcp-inbound/') }]
    }
  },
  team: {
    eyebrow: '多 Agent 协作',
    title: '一个 Agent 协调，几个会话分头做。',
    lede: '协调的 Agent 把任务拆成几部分，交给子会话去做，再汇总结果。每个子会话都是完整的会话，有自己的记录，重启后也还在。',
    points: [
      { title: '分给谁', body: '协调的 Agent 给每个子会话写一份说明，也可以让它带着当前对话的副本开始。有专长的活，就交给另一个有自己记忆和规则的 Agent。' },
      { title: '在哪儿跑', body: '每个子会话都能选机器，也能选模型：测试放到构建机上跑，不同的活用不同的模型。', links: [{ label: '模型选项', href: docs('model-options/') }] },
      { title: '结果回哪儿', body: '子会话做完，向协调的会话汇报，由它汇总后回复你。做到一半也可以打开看看，直接补一句。想自己动手，对话旁边就能开终端，或者启用基于 VS Code 的编辑器。', links: [{ label: 'Code 与终端', href: docs('webui/') }] }
    ] as { title: string; body: string; links?: { label: string; href: string }[] }[],
    shot: {
      caption: '演示中的一个会话：一个子会话在 build-box 上修复计费问题，另一个交给文档 Agent 写客户说明，两份汇报都回到了这里。',
      note: 'Foxwarm WebUI 截图 · 虚构项目 · 只读回放',
      link: '在演示中打开这个会话',
      alt: '一个会话并行启动两个子会话：一个在 build-box 节点上，一个在单独的文档 Agent 下；等两者完成后汇总它们的汇报。'
    },
    docs: { label: '委派与协作', href: docs('delegation/') }
  },
  devices: {
    label: '选择设备',
    connect: '接入方式',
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
      { id: 'nas', name: 'NAS · 路由器', guide: `${githubUrl}/blob/main/docs/node-client.md#shell-only-node`, via: 'Shell 节点', can: '有 POSIX sh、curl 和常用系统工具，就能接入并执行命令。' },
      { id: 'provider', name: '自定义环境', via: 'Node Provider', can: '按需创建执行环境，能力取决于你的适配器。' }
    ],
    link: { label: '配置节点', href: docs('nodes/') }
  },
  rules: {
    eyebrow: '权限与规则',
    title: '同一条命令，谁能直接跑？',
    lede: '录屏里重启线上服务，为什么要等你点头？重启也是在机器上运行命令。下面这组示例规则只看两件事：谁在运行，在哪台机器上运行。',
    presets: ['录屏里的重启', '网页夹带的命令', '在容器里跑测试'],
    agentLabel: '选择 Agent',
    example: '规则示例',
    nodeLabel: '在哪个节点上',
    tool: 'exec · 运行命令',
    admin: '你（管理员）',
    dev: '开发',
    agents: [
      { id: 'frontend', name: '前端', parent: 'dev' },
      { id: 'qa', name: '测试', parent: 'dev' },
      { id: 'research', name: '调研', parent: 'admin' }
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
      'frontend/production': '前端 Agent 在生产服务器上运行命令，要你批准。换到开发容器试试。',
      'qa/dev-sandbox': '测试可以在开发容器上运行命令。',
      'qa/test-win': '测试 Agent 已获准在这台机器上运行命令。',
      'qa/production': '测试 Agent 无权在生产服务器上运行命令。',
      'research/dev-sandbox': '调研 Agent 只管上网查资料，没有节点命令权限。',
      'research/test-win': '调研 Agent 只管上网查资料，没有节点命令权限。',
      'research/production': '查资料时，网页让它去生产机跑命令。这个 Agent 没有权限，调用被拒绝。'
    },
    approval: { reason: '理由：生产服务器上的命令' },
    note: 'Foxwarm 按规则决定工具能不能调用。命令在那台机器上以节点账户的权限运行，文件和网络能访问到哪儿，由执行环境决定。',
    link: { label: '访问控制', href: docs('access-control/') },
    sessions: { body: '同一个 Agent 也能开几个会话分头做，沿用同一套工具规则。', label: '看一次真实的分工', href: `${featuresPath('zh')}#collaboration` }
  },
  secrets: {
    eyebrow: '密钥与脱敏',
    title: '密钥交给 Foxwarm 保管，不进对话。',
    lede: 'API Key 和令牌加密保存在 Foxwarm 里，Agent 按名称使用，看不到值。万一值出现在输出里，也会被自动遮住。',
    points: [
      { title: '配置里只写名称', body: '在「管理 › 密钥」里保存 API Key 和令牌。模型、渠道和 MCP 的配置里只引用名称，不写明文。' },
      { title: '命令通过环境变量使用', body: 'Agent 运行命令时，可以把密钥作为环境变量交给命令。值只进入这条命令的环境，不出现在对话里。' },
      { title: '缺 key 时向你要', body: 'Agent 需要某个 key 时，可以请你填写。你在 WebUI 里输入，值直接存进密钥库，不经过对话。' },
      { title: '出现时自动遮盖', body: '已知的密钥值出现在工具输出、会话记录、发给模型的请求或日志里时，会被换成它的名称，防止意外泄露。' },
      { title: '可选：发给模型前替换个人信息', body: '接上一个检测服务，发给模型服务商的邮箱、电话、地址等会先换成占位符；模型回复里出现占位符时，再还原成原文。本地记录不变。' }
    ],
    sample: {
      note: '示例中的数据都是虚构的。',
      cards: [
        {
          title: '密钥遮盖', state: '始终开启', optional: false, mono: true,
          rows: [
            { kind: 'before', label: '命令打印出的原文', text: ['DEPLOY_TOKEN=', { mark: 'sk-demo-not-a-real-key-0000' }] },
            { kind: 'after', label: 'Agent 和会话记录里看到的', text: ['DEPLOY_TOKEN=', { mark: '[[FW_SECRET:deploy-token]]' }] }
          ]
        },
        {
          title: '文本脱敏', state: '可选 · 默认关闭', optional: true, mono: false,
          rows: [
            { kind: 'before', label: '你的消息，本地记录保持原样', text: ['把合同发到 ', { mark: 'wang.fang@example.com' }, '，有问题打 ', { mark: '138 0000 0000' }, '。'] },
            { kind: 'after', label: '发给模型服务商的', text: ['把合同发到 ', { mark: '[[PRIVATE_a07b…]]' }, '，有问题打 ', { mark: '[[PRIVATE_93d2…]]' }, '。'] },
            { kind: 'restored', label: '模型回复里的占位符，还原后显示给你', text: ['好的，合同会发到 ', { mark: 'wang.fang@example.com' }, '。'] }
          ]
        }
      ]
    },
    link: { label: '密钥与隐私', href: docs('secrets/') }
  },
  download: {
    eyebrow: '下载与部署',
    desktop: '桌面版', server: '服务器', cloudName: '云平台', android: 'Android 节点',
    cloud: {
      title: '多租户服务',
      body: '为团队或客户提供独立的 Agent 工作空间。',
      name: '自行部署和运营',
      items: ['每个租户有自己的空间和子域名', '账户和成员邀请', '运营方提供模型，按周设置预算', '数据存放在 PostgreSQL 和对象存储', '用 Docker Compose 或 Helm 部署'],
      note: '在自己的基础设施上运行，由你管理租户、成员和用量。',
      link: { label: '查看自建部署指南（英文）', href: hostedGuide }
    }
  },
  close: {
    title: '开源，MIT 许可。',
    sub: '从今天的一台电脑开始。',
    steps: [
      { title: '安装', body: '下载桌面版，或在服务器上运行一行安装命令。' },
      { title: '添加模型', body: '首次打开时选择服务商并填写 API Key。OpenAI 兼容 API、Anthropic 和本地网关都能接，之后可在「管理 › 模型」中修改。' },
      { title: '开始会话', body: '和默认 Agent 对话；需要时再添加节点、渠道和更多 Agent。' }
    ],
    actions: { download: '下载 Foxwarm', docs: '阅读文档', github: 'GitHub' }
  }
};

export type LandingStrings = typeof landingZh;

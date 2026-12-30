import type { HomeStrings } from './home';

const docs = (page = '') => `/zh/docs/${page}`;

export const zh: HomeStrings = {
  htmlLang: 'zh-CN',
  path: '/zh/',
  nav: { features: '功能', docs: '文档', demo: '演示', blog: '博客', download: '下载', github: 'GitHub', theme: '切换配色', language: 'English', languageLabel: 'Switch to English', languageMenu: '选择语言', skip: '跳到正文' },
  install: {
    tabs: { linux: 'Linux / macOS', windows: 'Windows' },
    copy: '复制',
    copied: '已复制'
  },
  downloads: {
    download: '下载',
    current: '本机',
    desktop: {
      title: '桌面版',
      body: '在 Windows 或 Mac 上直接运行。本地实例只接受本机连接；桌面应用也能打开你部署的远程实例。',
      windows: {
        name: 'Windows',
        detail: 'x64',
        note: '为当前 Windows 账户安装，不需要管理员权限；便携版 ZIP 解压即用。两者都需要 WebView2 运行时，Windows 10 和 11 通常已自带。',
        alternative: '便携版 ZIP',
        guide: { label: 'Windows 桌面版说明', href: docs('installing/#windows-桌面版') }
      },
      mac: {
        name: 'macOS',
        detail: 'Apple Silicon',
        note: '需要 macOS 15 或更新版本。应用未经公证，打开前需要先移除下载文件的隔离标记。',
        guide: { label: 'macOS 桌面版说明', href: docs('installing/#macos-桌面版') }
      }
    },
    server: {
      title: '服务器',
      body: '在一台常开的机器上后台运行 Foxwarm：合上笔记本后任务照常进行，手机、其他电脑和节点也都能连接它。',
      installers: {
        name: 'Linux、macOS、Windows',
        note: '下载对应平台的安装包并在后台启动 Foxwarm，支持 Linux x64 和 WSL、Apple Silicon 上的 macOS 15 或更新版本，以及 Windows x64（在 PowerShell 中运行）。',
        guide: { label: '安装包和环境要求', href: docs('installing/') }
      },
      docker: {
        name: 'Docker',
        detail: 'Linux x64',
        note: '运行已发布的镜像，内含 Chromium 和 Node.js；数据保存在 foxwarm-data。',
        guide: { label: 'Docker 说明', href: docs('installing/#docker') }
      },
      packages: { label: '各平台的服务器安装包', href: docs('installing/#安装包') }
    },
    android: {
      title: 'Android Node 应用',
      body: '把 Android 手机作为节点接入你的服务器，让 Agent 能读取屏幕、点按、输入和打开应用；它需要一台服务器，本身不运行 Foxwarm。',
      app: {
        name: 'Android',
        detail: '11 或更新版本',
        note: '打开下载的 APK 完成安装，再到服务器 WebUI 的 System → Nodes 中配对。',
        guide: { label: 'Android Node 说明', href: docs('installing/#android-node') }
      }
    },
    release: '最新 Release 的全部文件和校验和',
    attribution: 'Android 是 Google LLC 的商标。Android 机器人图案复制或修改自 Google 创作并分享的作品，依据知识共享署名 3.0 许可协议使用。'
  },
  diagram: {
    brain: '大脑',
    brainSub: '你的 Foxwarm 服务器',
    brainItems: [
      { text: '会话运行器' },
      { text: '记忆与历史' },
      { text: '模型', key: true },
      { text: 'MCP 服务器', key: true },
      { text: 'Skill' }
    ],
    hands: '手',
    handsSub: '节点',
    nodes: [
      { name: 'build-box', kind: 'Linux 服务器' },
      { name: 'dana-laptop', kind: 'Windows' },
      { name: 'sandbox', kind: 'Docker' },
      { name: 'browser', kind: 'Browser Node' }
    ],
    wire: '指令 ⇄ 结果',
    noKeys: '节点上没有 API Key'
  },
  footer: { tagline: '开源 AI Agent 平台，MIT 许可。', docs: '文档', download: '下载', blog: '博客', github: 'GitHub', license: '许可证' }
};

import type { HomeStrings } from './home';

const docs = (page = '') => `/docs/${page}`;

export const en: HomeStrings = {
  htmlLang: 'en',
  path: '/',
  nav: { features: 'Features', docs: 'Docs', demo: 'Demo', blog: 'Blog', download: 'Download', github: 'GitHub', theme: 'Switch color theme', language: '中文', languageLabel: '切换到中文', languageMenu: 'Select language', skip: 'Skip to content' },
  install: {
    tabs: { linux: 'Linux / macOS', windows: 'Windows' },
    copy: 'Copy',
    copied: 'Copied'
  },
  downloads: {
    download: 'Download',
    current: 'This device',
    desktop: {
      title: 'Desktop app',
      body: 'Run Foxwarm on Windows or Mac. Only this computer can connect to the local instance. The app can also open your remote servers.',
      windows: {
        name: 'Windows',
        detail: 'x64',
        note: 'Installs for your Windows account without administrator rights; the portable ZIP runs without installing. Both need the WebView2 Runtime, which Windows 10 and 11 normally include.',
        alternative: 'Portable ZIP',
        guide: { label: 'Windows app guide', href: docs('installing/#windows-desktop-app') }
      },
      mac: {
        name: 'macOS',
        detail: 'Apple Silicon',
        note: 'Needs macOS 15 or later. The app isn’t notarized, so remove the quarantine flag from the download before you open it.',
        guide: { label: 'macOS app guide', href: docs('installing/#macos-desktop-app') }
      }
    },
    server: {
      title: 'Server',
      body: 'Runs Foxwarm in the background on a machine that stays on, so work continues after you close your laptop, and your phone, other computers and Nodes can connect.',
      installers: {
        name: 'Linux, macOS, Windows',
        note: 'Downloads the package for Linux x64 or WSL, macOS 15 or later on Apple Silicon, or Windows x64 (run it in PowerShell), and starts Foxwarm in the background.',
        guide: { label: 'Packages and requirements', href: docs('installing/') }
      },
      docker: {
        name: 'Docker',
        detail: 'Linux x64',
        note: 'Runs the published image, with Chromium and Node.js included; your data stays in foxwarm-data.',
        guide: { label: 'Docker guide', href: docs('installing/#docker') }
      },
      packages: { label: 'Server packages for each platform', href: docs('installing/#packages') }
    },
    android: {
      title: 'Android Node app',
      body: 'Connects an Android phone to your server as a Node, so agents can read its screen, tap, type and open apps; it needs a server and doesn’t run Foxwarm by itself.',
      app: {
        name: 'Android',
        detail: '11 or later',
        note: 'Open the downloaded APK to install it, then pair it in your server’s WebUI under System → Nodes.',
        guide: { label: 'Android app guide', href: docs('installing/#android-node') }
      }
    },
    release: 'All files of the latest release, with checksums',
    attribution: 'Android is a trademark of Google LLC. The Android robot is reproduced or modified from work created and shared by Google and used according to terms described in the Creative Commons 3.0 Attribution License.'
  },
  diagram: {
    brain: 'Brain',
    brainSub: 'Your Foxwarm server',
    brainItems: [
      { text: 'Session runner' },
      { text: 'Memory & history' },
      { text: 'Models', key: true },
      { text: 'MCP servers', key: true },
      { text: 'Skills' }
    ],
    hands: 'Hands',
    handsSub: 'Nodes',
    nodes: [
      { name: 'build-box', kind: 'Linux server' },
      { name: 'dana-laptop', kind: 'Windows' },
      { name: 'sandbox', kind: 'Docker' },
      { name: 'browser', kind: 'Browser Node' }
    ],
    wire: 'commands ⇄ results',
    noKeys: 'No API keys on Nodes'
  },
  footer: { tagline: 'An open-source AI agent platform. MIT licensed.', docs: 'Docs', download: 'Download', blog: 'Blog', github: 'GitHub', license: 'License' }
};

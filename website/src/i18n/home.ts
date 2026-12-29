import { en } from './home.en';
import { zh } from './home.zh';

export type Lang = 'en' | 'zh';

/** Each language's name, written in that language. */
export const languageNames: Record<Lang, string> = { en: 'English', zh: '中文' };

export const githubUrl = 'https://github.com/550W-HOST/foxwarm';
export const hostedGuide = `${githubUrl}/blob/main/deploy/hosted/README.md`;
export const siteUrl = 'https://foxwarm.net';

// Release files at stable URLs that always serve the latest release.
export const latestReleaseUrl = `${githubUrl}/releases/latest`;
const latestReleaseFile = (name: string) => `${latestReleaseUrl}/download/${name}`;

// The visitor platform (see src/scripts/platform.mjs) that each download is emphasized for.
export type DownloadPlatform = 'windows' | 'macos' | 'android';
export type DownloadFile = { file: string; href: string; platform: DownloadPlatform };
export const downloadFiles = {
  windowsDesktop: { file: 'foxwarm-desktop-win-x64-setup.exe', href: latestReleaseFile('foxwarm-desktop-win-x64-setup.exe'), platform: 'windows' },
  // The same app without installation, offered beside the installer.
  windowsDesktopPortable: { file: 'foxwarm-desktop-win-x64.zip', href: latestReleaseFile('foxwarm-desktop-win-x64.zip'), platform: 'windows' },
  macDesktop: { file: 'foxwarm-desktop-osx-arm64.zip', href: latestReleaseFile('foxwarm-desktop-osx-arm64.zip'), platform: 'macos' },
  // The site's /android redirect, also printed as a QR code in the installing guide.
  androidNode: { file: 'foxwarm-android-node.apk', href: '/android', platform: 'android' }
} satisfies Record<string, DownloadFile>;

export const installCommands = {
  linux: `curl -fsSL ${siteUrl}/install-foxwarm.sh | bash`,
  windows: `irm ${siteUrl}/install-foxwarm.ps1 | iex`,
  // The same steps as the installing guide: the container runs as uid 1000, and the seccomp profile keeps
  // Chromium's sandbox working. Lines stay short enough to show whole beside the copy button on desktops.
  docker: [
    'mkdir -p foxwarm-data',
    'sudo chown 1000:1000 foxwarm-data',
    `curl -fsSLO ${siteUrl}/seccomp-chromium.json`,
    'docker run -d --name foxwarm --init -p 3001:3001 \\',
    '  --security-opt seccomp=seccomp-chromium.json \\',
    '  --shm-size 1g -v "$PWD/foxwarm-data:/data" \\',
    '  ghcr.io/550w-host/foxwarm:latest'
  ].join('\n')
};

// The static WebUI demo replays recorded, fictional Sessions; `#session/<id>` opens one directly.
export const demoUrl = '/demo/';
export const demoSession = (sessionId: string) => `${demoUrl}#session/${encodeURIComponent(sessionId)}`;
export const demoLinks = {
  hero: demoSession('tidepool/fix-ci'),
  memory: demoSession('tidepool/support'),
  team: demoSession('tidepool/proration-v2'),
  question: demoSession('gallery/questions'),
  automation: demoSession('gallery/automation')
};

type Link = { label: string; href: string };
// One way to get Foxwarm: its name, platform detail, what to know before using it and the guide section with the steps.
export type DownloadOption = { name: string; detail?: string; note: string; guide: Link };
// A desktop app with a second, smaller download beside its main one.
export type DesktopDownloadOption = DownloadOption & { alternative: string };

export type HomeStrings = {
  htmlLang: string;
  path: string;
  nav: { features: string; docs: string; demo: string; blog: string; download: string; github: string; theme: string; language: string; languageLabel: string; languageMenu: string; skip: string };
  install: {
    tabs: { linux: string; windows: string };
    copy: string;
    copied: string;
  };
  downloads: {
    download: string;
    current: string;
    desktop: { title: string; body: string; windows: DesktopDownloadOption; mac: DownloadOption };
    server: { title: string; body: string; installers: DownloadOption; docker: DownloadOption; packages: Link };
    android: { title: string; body: string; app: DownloadOption };
    release: string;
    // Required by the Android robot's license and Google's trademark rules, since the Android download shows the robot.
    attribution: string;
  };
  diagram: {
    brain: string;
    brainSub: string;
    brainItems: { text: string; key?: boolean }[];
    hands: string;
    handsSub: string;
    nodes: { name: string; kind: string }[];
    wire: string;
    noKeys: string;
  };
  footer: { tagline: string; docs: string; download: string; blog: string; github: string; license: string };
};

export const docsPath = (lang: Lang, page = '') => `${lang === 'zh' ? '/zh' : ''}/docs/${page}`;
export const featuresPath = (lang: Lang) => `${lang === 'zh' ? '/zh' : ''}/features/`;
export const blogPath = (lang: Lang, slug = '') => `${lang === 'zh' ? '/zh' : ''}/blog/${slug ? `${slug}/` : ''}`;

export const strings: Record<Lang, HomeStrings> = { en, zh };

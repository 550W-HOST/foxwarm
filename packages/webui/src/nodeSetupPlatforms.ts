import type { PlainMessageKey } from './i18n'

/** The setup flows the New nodes dialog can render; each command-based kind names its Main command. */
export type NodeSetupKind = 'bareMetal' | 'interactive' | 'docker' | 'shell' | 'windows' | 'windowsShell' | 'android' | 'browser' | 'app'
/** Launcher options a method offers: systemd for Linux, a detached start for macOS, manual Compose for Docker. */
export type NodeSetupOption = 'systemd' | 'background' | 'compose'

export type NodeSetupMethod = {
  /** Unique across platforms; the same kind can appear under several platforms with different copy and options. */
  id: string
  kind: NodeSetupKind
  /**
   * The Main command key, also the key of its default installation directory. The systemd and
   * background options select `<command>Install` and `<command>Background`.
   */
  command: string
  label: PlainMessageKey
  detail: PlainMessageKey
  options: readonly NodeSetupOption[]
}

export type NodeSetupPlatform = {
  id: 'windows' | 'macos' | 'linux' | 'android' | 'browser'
  label: PlainMessageKey
  /** Ordered: the first method is the recommended default, the rest are listed under Other methods. */
  methods: readonly NodeSetupMethod[]
}
export type NodeSetupPlatformId = NodeSetupPlatform['id']

const method = (id: string, kind: NodeSetupKind, label: PlainMessageKey, detail: PlainMessageKey, options: readonly NodeSetupOption[] = [], command: string = kind): NodeSetupMethod =>
  ({ id, kind, command, label, detail, options })

const interactive = method('interactive', 'interactive', 'nodeSetup.method.interactive', 'nodeSetup.method.interactiveDetail')

export const NODE_SETUP_PLATFORMS: readonly NodeSetupPlatform[] = [
  { id: 'windows', label: 'nodeSetup.platform.windows', methods: [
    method('windowsApp', 'app', 'nodeSetup.method.app', 'nodeSetup.method.appWindowsDetail'),
    method('windows', 'windows', 'nodeSetup.method.windows', 'nodeSetup.method.windowsDetail'),
    method('windowsShell', 'windowsShell', 'nodeSetup.method.windowsShell', 'nodeSetup.method.windowsShellDetail'),
  ] },
  { id: 'macos', label: 'nodeSetup.platform.macos', methods: [
    method('macosApp', 'app', 'nodeSetup.method.app', 'nodeSetup.method.appMacosDetail'),
    method('macos', 'bareMetal', 'nodeSetup.method.macos', 'nodeSetup.method.macosDetail', ['background'], 'macos'),
    { ...interactive, id: 'macosInteractive' },
  ] },
  { id: 'linux', label: 'nodeSetup.platform.linux', methods: [
    method('bareMetal', 'bareMetal', 'nodeSetup.method.bareMetal', 'nodeSetup.method.bareMetalDetail', ['systemd']),
    interactive,
    method('docker', 'docker', 'nodeSetup.method.docker', 'nodeSetup.method.dockerDetail', ['compose']),
    method('shell', 'shell', 'nodeSetup.method.shell', 'nodeSetup.method.shellDetail'),
  ] },
  { id: 'android', label: 'nodeSetup.platform.android', methods: [
    method('android', 'android', 'nodeSetup.method.android', 'nodeSetup.method.androidDetail'),
  ] },
  { id: 'browser', label: 'nodeSetup.platform.browser', methods: [
    method('browser', 'browser', 'nodeSetup.method.browser', 'nodeSetup.method.browserDetail'),
  ] },
]

export function nodeSetupPlatform(id: NodeSetupPlatformId): NodeSetupPlatform {
  return NODE_SETUP_PLATFORMS.find(platform => platform.id === id)!
}

/** Launcher choices of a method's options, as the setup panels hold them. */
export type NodeSetupOptions = { systemd: boolean; background: boolean }

/**
 * The launch method Main reports and reissues for a setup method: null for Android and Browser,
 * which can't take over an existing Node.
 */
export function nodeLaunchMethod(method: NodeSetupMethod, options: NodeSetupOptions): string | null {
  switch (method.kind) {
    case 'android': case 'browser': return null
    case 'bareMetal': return options.systemd && method.options.includes('systemd') ? 'bareMetalInstall' : options.background ? 'bareMetalBackground' : 'bareMetal'
    default: return method.kind
  }
}

/**
 * The platform, method and options a Node runs with, from its reported launch facts. Nodes without
 * facts run the Linux CLI, or the Linux Shell for a Shell Node, as Main assumes for them.
 */
export function nodeSetupFromLaunch(launch: { method?: string; platform?: string } | undefined, shellNode = false): { platform: NodeSetupPlatformId; method: string } & NodeSetupOptions {
  const method = launch?.method || (shellNode ? 'shell' : 'bareMetal')
  const platform = launch?.platform
  const options = { systemd: method === 'bareMetalInstall', background: method === 'bareMetalBackground' }
  switch (method) {
    case 'app': return { platform: platform === 'darwin' ? 'macos' : 'windows', method: platform === 'darwin' ? 'macosApp' : 'windowsApp', ...options }
    case 'windows': case 'windowsShell': return { platform: 'windows', method, ...options }
    case 'docker': case 'shell': return { platform: 'linux', method, ...options }
    case 'interactive': return platform === 'darwin' ? { platform: 'macos', method: 'macosInteractive', ...options } : { platform: 'linux', method, ...options }
    default: return platform === 'darwin' ? { platform: 'macos', method: 'macos', ...options } : { platform: 'linux', method: 'bareMetal', ...options }
  }
}

type NavigatorLike = { userAgent?: string; platform?: string; maxTouchPoints?: number; userAgentData?: { platform?: string } }

/**
 * The platform of the device showing the WebUI: Windows, macOS or Android, otherwise Linux (also for
 * ChromeOS and anything unrecognised). An iPad that presents itself as a Mac is not a Mac.
 */
export function detectNodeSetupPlatform(source: NavigatorLike | undefined = typeof navigator === 'undefined' ? undefined : navigator as NavigatorLike): NodeSetupPlatformId {
  const hinted = source?.userAgentData?.platform?.toLowerCase() || ''
  const agent = `${source?.userAgent || ''} ${source?.platform || ''}`.toLowerCase()
  if (hinted === 'android' || /android/.test(agent)) return 'android'
  if (hinted === 'windows' || /windows|win32|win64/.test(agent)) return 'windows'
  if (/iphone|ipad|ipod/.test(agent)) return 'linux'
  if (hinted === 'macos' || /mac ?os|macintosh|macintel/.test(agent)) return (source?.maxTouchPoints || 0) > 1 ? 'linux' : 'macos'
  return 'linux'
}

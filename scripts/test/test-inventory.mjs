import { execFileSync } from 'node:child_process'
import path from 'node:path'

// Bounded `test:native` smoke against a published Main executable. These Main-host
// fixtures also run in the ordinary Chromium shards; this list selects the
// serialization-heavy routes and recent features for the native lane.
export const nativeMainSmoke = [
  'packages/webui/test/dotnetMainBrowser.e2e.mjs',
  'packages/webui/test/mainHostAuthorization.e2e.mjs',
  'packages/webui/test/mainHostIsolationMigration.e2e.mjs',
  'packages/webui/test/mainHostLoginCookies.e2e.mjs',
  'packages/webui/test/mainHostNodeFiles.e2e.mjs',
  'packages/webui/test/mainHostScopedAccess.e2e.mjs',
  'packages/webui/test/mainHostSecrets.e2e.mjs',
  'packages/webui/test/mainHostTextRedaction.e2e.mjs',
  'packages/webui/test/terminalNative.e2e.mjs',
]

// Driven by test/app-e2e/run-app-e2e.mjs with a live application and a scripted
// provider, so they are never run standalone by the routine unit groups.
export const appHarnessE2e = [
  'test/app-e2e/core.e2e.mjs',
  'test/app-e2e/conversationHistory.e2e.mjs',
  'test/app-e2e/logs.e2e.mjs',
  'test/app-e2e/imageGeneration.e2e.mjs',
  'test/app-e2e/imageGenerationRestart.e2e.mjs',
  'test/app-e2e/artifacts.e2e.mjs',
]

const testLike = /(?:\.test\.(?:ts|js|mjs|cjs)|\.e2e\.mjs|\/test_[^/]+\.py)$/

const manualGroups = new Map([
  ['packages/webui/test/mainHostFirefoxNode.e2e.mjs', 'manual-smoke'],
  // Needs a supplied Firefox 153+, geckodriver and an owned Xvfb display for the real toolbar popup.
  ['packages/webui/test/mainHostFirefoxPopup.e2e.mjs', 'manual-smoke'],
  // Needs a real agy release; qualifies the Antigravity ACP profile against a scripted model gateway.
  ['packages/webui/test/mainHostAcpAgy.e2e.mjs', 'manual-smoke'],
  // Needs the pinned claude-agent-acp release; qualifies the Claude Code ACP profile against a scripted model gateway.
  ['packages/webui/test/mainHostAcpClaude.e2e.mjs', 'manual-smoke'],
  // Needs a real Docker or Podman engine and a locally built image; see the container adapter README.
  ['packages/webui/test/mainHostProviderContainer.e2e.mjs', 'manual-smoke'],
  ['scripts/native-aot/pty-native-probe.c', 'manual-smoke'],
  ['scripts/native-aot/tests/test_package.py', 'manual-smoke'],
  ['dotnet/Foxwarm.Tests/scripts/qualify-native-onboarding.mjs', 'manual-smoke'],
  ['packages/webui/test/dotnetCliNodeAotLinux.e2e.mjs', 'manual-smoke'],
  ['packages/webui/test/dotnetCliNodeAot.e2e.mjs', 'manual-smoke'],
])

function normalize(value) {
  return value.split(path.sep).join('/')
}

function classify(file) {
  if (manualGroups.has(file)) return manualGroups.get(file)
  if (file.startsWith('dotnet/Foxwarm.Tests/') && file.endsWith('.cs')) return 'managed'
  if (!testLike.test(file)) return null
  if (file === 'packages/webui/test/publishedCore.e2e.mjs') return 'managed-delivery'
  if (/^(?:lib|packages\/[^/]+\/dist)\/.*\.test\.js$/.test(file)) return 'generated-test-artifact'
  // These tests execute resources/helpers still shipped by managed Main. Other
  // Source tests exercise the retired Main, even when their subject is a Node.
  if (/^test\/node-bootstrap\/.*\.test\.mjs$/.test(file)) return 'node-bootstrap'
  if (/^packages\/artifact-runtime\/test\/.*\.test\.mjs$/.test(file)) return 'runtime-helpers'
  if (/^packages\/shared\/src\/.*\.test\.ts$/.test(file)) return 'shared'
  if (/^packages\/cli-node\/src\/.*\.test\.ts$/.test(file)) return 'cli-node'
  if (/^packages\/browser-(?:node|host)\/test\/.*\.test\.mjs$/.test(file)) return 'browser-node'
  if (file === 'deploy/hosted/github/test_git.py') return 'python'
  if (/^docs\/code-index\/scripts\/tests\/test_[^/]+\.py$/.test(file)) return 'python'
  if (/^scripts\/.*\.test\.(?:js|mjs)$/.test(file)) return 'scripts'
  if (/^skills\/.*\/tests\/test_[^/]+\.py$/.test(file)) return 'python'
  if (/^skills\/.*\.test\.js$/.test(file)) return 'skill-node'
  if (/^packages\/vscode-web\/.*\/test\/.*\.test\.mjs$/.test(file)
    || /^packages\/vscode-web\/test\/.*\.test\.mjs$/.test(file)) return 'vscode-web'
  if (/^packages\/webui\/test\/.*\.test\.mjs$/.test(file)) return 'webui-unit'
  if (['packages/webui/test/hostedCode.e2e.mjs', 'packages/webui/test/hostedAccounts.e2e.mjs', 'packages/webui/test/hostedTerminal.e2e.mjs'].includes(file)) return 'hosted-browser'
  if (/^packages\/webui\/test\/.*\.e2e\.mjs$/.test(file)) {
    return 'webui-browser'
  }
  if (appHarnessE2e.includes(file)) return 'app-browser'
  // The fictional projects in the hero recording ship their own tests as scenery.
  if (file.startsWith('website/recording/fixtures/')) return null
  if (/^website\/tests\//.test(file)) return 'website-owned'
  return 'unclassified'
}

export function loadTestInventory(repoRoot) {
  const tracked = execFileSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8' })
    .split(/\r?\n/)
    .map(normalize)
    .filter(Boolean)
  const groups = new Map()
  for (const file of tracked) {
    const group = classify(file)
    if (!group) continue
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group).push(file)
  }
  for (const files of groups.values()) files.sort()
  return Object.fromEntries([...groups.entries()].sort(([a], [b]) => a.localeCompare(b)))
}

export function compiledPath(file) {
  const packageMatch = file.match(/^packages\/(shared|cli-node)\/src\/(.*)\.ts$/)
  if (packageMatch) return `packages/${packageMatch[1]}/dist/${packageMatch[2]}.js`
  return file
}

export const routineUnitGroups = [
  'node-bootstrap',
  'runtime-helpers',
  'shared',
  'cli-node',
  'browser-node',
  'scripts',
  'skill-node',
  'vscode-web',
  'webui-unit',
  'python',
]

export const deferredGroups = {
  'managed': 'Compiled and executed by dotnet test through test:managed or test:unit.',
  'managed-delivery': 'Complete owned publish and original App proof through test:published.',
  'generated-test-artifact': 'Covered through its classified source test.',
  'hosted-browser': 'Requires the hosted PostgreSQL and S3 fixtures besides the Chromium preparation; run by the first Chromium shard.',
  'website-owned': 'Owned by the website test workflow.',
  'manual-smoke': 'Stateful standalone smoke checks; run only with an explicitly assigned disposable environment.',
  'manual-hardware-smoke': 'Live-device smoke driver; requires explicitly assigned Android hardware and is never routine CI.',
}

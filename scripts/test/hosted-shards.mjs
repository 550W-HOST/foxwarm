// The two named groups take the slow classes; the complement includes every new class.
// Include neutral work in each group: the managed runner replays that subset on PostgreSQL.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const groups = [
  [
    'PlacementWaveProcessTests', 'ReplicaProcessTests', 'OperatorProcessTests',
    'HostedWebUiFileDeliveryProcessTests', 'ForwardingProcessTests', 'AccountProcessTests',
    'FastThreadTests',
  ],
  [
    'TenantReplicaTests', 'AgentTransferImportTests', 'WakeupLifecycleTests', 'ForwardedWebUiTests',
    'RequestPrefixTests', 'HostedStartupTests', 'ProviderTenancyTests', 'GrantRenewalTests',
    'HostedImportTests', 'OperatorObjectDeletionTests', 'TenantActivationsTests',
  ],
]
const hosted = '(Backend=postgres|Backend=s3|Backend=neutral)'
const dedicated = 'HostedRuntimesInProcessTests'
const include = name => `FullyQualifiedName~.${name}.`
const exclude = name => `FullyQualifiedName!~.${name}.`
const shared = `${hosted}&${exclude(dedicated)}`
const filters = [
  ...groups.map(group => `${shared}&(${group.map(include).join('|')})`),
  `${shared}&${groups.flat().map(exclude).join('&')}`,
]

// Compare the actual adapter's discoveries, including the private testhost. Every theory's
// rows share a method name and are selected together by these class filters, so each selection
// counts a method once: discovery doesn't always list the same number of rows.
function check() {
  assert.equal(Number(process.argv[3]), filters.length, 'Workflow and hosted shard counts differ')
  const dir = mkdtempSync(join(tmpdir(), 'hosted-shards-'))
  try {
    const list = filter => {
      const path = join(dir, 'methods.txt')
      rmSync(path, { force: true })
      execFileSync('dotnet', ['vstest', 'dotnet/Foxwarm.Tests/bin/Debug/net10.0/Foxwarm.Tests.dll',
        '--ListFullyQualifiedTests', `--ListTestsTargetPath:${path}`, `--TestCaseFilter:${filter}`], { stdio: 'inherit' })
      const methods = [...new Set(readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean))]
      assert.ok(methods.length, `Empty selection: ${filter}`)
      return methods
    }
    const all = list(hosted)
    const selected = [...filters, include(dedicated)].flatMap(list)
    assert.deepEqual(selected.sort(), all.sort())
    console.log(`Hosted shards cover all ${all.length} methods exactly once before neutral replay.`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const action = process.argv[2]
if (action === 'check') check()
else if (action === 'dedicated') console.log(include(dedicated))
else {
  const filter = filters[Number(action) - 1]
  if (!filter) throw new Error(`Unknown hosted shard: ${action}`)
  console.log(filter)
}

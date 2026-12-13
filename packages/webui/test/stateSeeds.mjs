import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
export { restoreStateSnapshot } from '../../../dotnet/Foxwarm.Tests/Fixtures/state-snapshot.mjs'

const repository = fileURLToPath(new URL('../../../', import.meta.url))
export const stateSnapshot = name => join(repository, 'dotnet/Foxwarm.Tests/Fixtures/snapshots', name + '.json.gz')

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function writeModelFixture(dataRoot, config) {
  const state = join(dataRoot, 'state')
  await mkdir(state, { recursive: true })
  await writeFile(join(state, 'models.yaml'), JSON.stringify(config, null, 2) + '\n')
}

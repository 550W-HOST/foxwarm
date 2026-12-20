// The atlas index for agents: index.md lists the journeys, and one Markdown file per journey
// lists each step's screenshots with caption, variant, source and commit. Image paths are
// relative to the atlas root, where these files live, so they resolve both from the files
// and from the root.
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const short = commit => commit ? commit.slice(0, 10) : 'unknown'
const size = shot => shot.viewport ? `${shot.viewport.width}×${shot.viewport.height}` : shot.imageSize ? `image ${shot.imageSize.width}×${shot.imageSize.height}` : 'size unknown'
const variant = shot => [shot.locale, shot.device, shot.mode, shot.theme].join(', ')
const stepCount = journey => journey.steps.reduce((sum, step) => sum + step.shots.length, 0)

function sourceLine(source) {
  if (source.tour) return `tour \`packages/webui/atlas/tours/${source.tour}.mjs\``
  return `test \`packages/webui/test/${source.test}\`${source.shots ? ` (${source.shots.map(shot => `\`${shot}\``).join(', ')})` : ''}`
}

export async function renderMarkdown(out, model) {
  const total = model.journeys.reduce((sum, journey) => sum + stepCount(journey), 0)
  const index = [
    '# Foxwarm product atlas',
    '',
    `Generated ${model.generatedAt} from commit ${short(model.commit)}. ${total} screenshots in ${model.journeys.length} journeys.`,
    '',
    'Each journey file lists its steps in order. Under each step, every screenshot is one line:',
    'image path, caption, variant (locale, device, mode, theme), viewport (or the image size when the',
    'viewport is unknown), source and commit. Image paths are',
    'relative to this directory. Open `index.html` in a browser for the same atlas with filters.',
    'Journey and step IDs (`J03.streaming`) are stable and are shared with the reference library',
    'of comparable products. Behavior docs are under `docs/code-index/behaviors/` in the repository.',
    '',
    '| Journey | Title | Steps with screenshots | Screenshots | Behaviors |',
    '| --- | --- | --- | --- | --- |',
    ...model.journeys.map(journey => `| [${journey.id}](${journey.key}.md) | ${journey.title} / ${journey.titleZh} | ${journey.steps.filter(step => step.shots.length).length}/${journey.steps.length} | ${stepCount(journey)} | ${journey.behaviors.join(', ')} |`),
    '',
  ]
  const empty = model.journeys.flatMap(journey => journey.steps.filter(step => !step.shots.length).map(step => `${journey.id}.${step.id}`))
  if (empty.length) index.push('## Steps without screenshots', '', empty.map(id => `- ${id}`).join('\n'), '')
  const failed = (model.runs || []).filter(run => run.code !== 0)
  if (failed.length) index.push('## Runs that failed', '', 'Their screenshots up to the failure are included.', '', failed.map(run => `- ${run.kind} ${run.name}: exit ${run.code}`).join('\n'), '')
  await writeFile(join(out, 'index.md'), index.join('\n'))

  for (const journey of model.journeys) {
    const lines = [
      `# ${journey.id} ${journey.slug}: ${journey.title} / ${journey.titleZh}`,
      '',
      journey.summary,
      '',
      `Behaviors: ${journey.behaviors.map(name => `\`docs/code-index/behaviors/${name}.md\``).join(', ')}`,
      '',
    ]
    for (const step of journey.steps) {
      lines.push(`## ${journey.id}.${step.id}: ${step.title} / ${step.titleZh}`, '')
      lines.push(`Sources: ${step.sources.map(sourceLine).join('; ')}`, '')
      if (!step.shots.length) lines.push('No screenshots in this run.', '')
      for (const shot of step.shots) {
        lines.push(`- \`${shot.image}\` — ${shot.caption} — ${variant(shot)}, ${size(shot)} — \`${shot.source}\` @ ${short(shot.commit)}${shot.inferred ? ' (variant inferred from the file name)' : ''}`)
      }
      if (step.shots.length) lines.push('')
    }
    await writeFile(join(out, `${journey.key}.md`), lines.join('\n'))
  }
}

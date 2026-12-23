#!/usr/bin/env node
// Cuts one recorded take into the hero's four videos: phone and desktop, light and dark.
//
//   node website/recording/encode.mjs --take <dir>
//
// The cut only changes how fast time passes: every output frame is the frame that was on screen at the
// matching moment of the run, in the original order, with one shared time map for all four views. Real-time
// parts are the tap that sends the message and the approval; waiting for the model and commands is
// sped up. The last moments are held so the answer can be read, then fade into the first frame.
// Writes src/assets/hero/<lang>/*.{mp4,webp} and timeline.json. FFMPEG names the encoder binary.
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const { values: options } = parseArgs({ options: { take: { type: 'string' }, out: { type: 'string' } } })
if (!options.take) throw new Error('Usage: encode.mjs --take <dir>')
const source = resolve(options.take)
const take = JSON.parse(await readFile(join(source, 'take.json'), 'utf8'))
const out = resolve(options.out ?? join(import.meta.dirname, '../src/assets/hero', take.lang))
const ffmpeg = process.env.FFMPEG || 'ffmpeg'
const FPS = 30, FADE = 0.5

// [from, to, seconds on screen]; `null` plays in real time.
const { marks } = take
const plan = [
  ['typed', 'typed', 1.6],
  ['typed', 'sent', null],
  ['sent', 'delegated', 1.3],
  ['delegated', 'split', 0.7],
  // Both machines at work, until the first one reports.
  ['split', 'reported', 3.6],
  ['reported', 'approval', 3.8],
  ['approval', 'approved', null],
  ['approved', 'answered', 2.8],
  ['answered', 'end', 1],
  ['end', 'end', 4.6],
]
let clock = 0
const segments = plan.map(([from, to, seconds]) => {
  const recorded = (marks[to] - marks[from]) / 1000
  const shown = seconds ?? recorded
  const segment = { from, to, start: clock, shown, recorded, speed: shown ? recorded / shown : 1 }
  clock += shown
  return segment
})
const duration = Math.round(clock * FPS) / FPS
const sourceTime = time => {
  const segment = segments.findLast(item => item.start <= time) ?? segments[0]
  return marks[segment.from] + Math.min(1, (time - segment.start) / segment.shown) * segment.recorded * 1000
}
const startOf = name => segments.find(segment => segment.from === name && segment.to !== name).start

await rm(out, { recursive: true, force: true })
await mkdir(out, { recursive: true })
const sizes = { phone: '720:-2', desktop: '1600:-2' }
const report = {}
for (const [view, frames] of Object.entries(take.frames)) {
  const list = []
  for (let index = 0, cursor = 0; index < Math.round(duration * FPS); index++) {
    const at = sourceTime(index / FPS)
    while (cursor + 1 < frames.length && frames[cursor + 1].at <= at) cursor++
    const file = join(source, view, frames[cursor].file)
    if (list.at(-1)?.file === file) list.at(-1).count++
    else list.push({ file, count: 1 })
  }
  const concat = join(source, `${view}.txt`)
  await writeFile(concat, 'ffconcat version 1.0\n' + [...list, { ...list.at(-1), count: 1 }].map(({ file, count }) => `file '${file}'\nduration ${(count / FPS).toFixed(5)}`).join('\n') + '\n')
  const first = list[0].file
  const picture = `scale=${sizes[view.split('-')[0]]}:flags=lanczos,format=gbrp,scale=out_range=tv:out_color_matrix=bt709:flags=accurate_rnd+full_chroma_int,format=yuv420p,settb=AVTB,fps=${FPS}`
  const filter = `[0:v]${picture},trim=duration=${duration}[run];[1:v]${picture}[first];[run][first]xfade=transition=fade:duration=${FADE}:offset=${duration - FADE},trim=duration=${duration}[v]`
  const input = ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', concat, '-loop', '1', '-framerate', String(FPS), '-t', String(FADE + 0.2), '-i', first, '-filter_complex', filter, '-map', '[v]', '-an']
  const color = ['-pix_fmt', 'yuv420p', '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709']
  const encode = (name, args) => execFileSync(ffmpeg, [...input, ...args, ...color, join(out, name)], { stdio: 'inherit' })
  // H.264 plays everywhere and was as small as AV1 for these mostly still screens.
  encode(`${view}.mp4`, ['-c:v', 'libx264', '-preset', 'slower', '-crf', view.startsWith('phone') ? '24' : '27', '-g', '150', '-movflags', '+faststart'])
  execFileSync(ffmpeg, ['-y', '-v', 'error', '-i', first, '-vf', `scale=${sizes[view.split('-')[0]]}:flags=lanczos`, '-c:v', 'libwebp', '-quality', '82', join(out, `${view}.webp`)], { stdio: 'inherit' })
  const [started, length] = execFileSync(process.env.FFPROBE || 'ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=start_time,duration', '-of', 'csv=p=0', join(out, `${view}.mp4`)], { encoding: 'utf8' }).split(',').map(Number)
  if (started !== 0 || Math.abs(length - duration) > 0.05) throw new Error(`${view} covers ${started}s to ${length}s instead of 0s to ${duration}s.`)
  report[view] = Object.fromEntries(await Promise.all(['mp4', 'webp'].map(async type => [type, (await stat(join(out, `${view}.${type}`))).size])))
}
const round = value => Math.round(value * 100) / 100
await writeFile(join(out, 'timeline.json'), JSON.stringify({
  duration: round(duration),
  // When each of the four captions becomes current.
  beats: [0, round(startOf('sent')), round(startOf('approval')), round(startOf('answered'))],
  // The moment that shows each part best, for visitors who step through it without playing.
  stills: [0, round(startOf('reported') - 0.4), round(startOf('approved') - 0.6), round(duration - 1)],
  panes: take.panes,
}, null, 2) + '\n')
console.table(segments.map(({ from, to, start, shown, recorded, speed }) => ({ part: `${from} -> ${to}`, start: round(start), shown: round(shown), recorded: round(recorded), speed: round(speed) })))
console.table(report)

// The browsable atlas: index.html with every journey, and one page per journey with its
// steps in order. Filters for locale, device, mode and theme apply to every page and are
// remembered in the browser. No external assets; any static file server can serve it.
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
const short = commit => commit ? commit.slice(0, 10) : 'unknown'
const count = journey => journey.steps.reduce((sum, step) => sum + step.shots.length, 0)

const CSS = `
:root { --bg: #f6f7f9; --panel: #fff; --text: #1d2330; --muted: #5d6677; --line: #dfe3ea; --accent: #2f6fde; --chip: #eef2f8; }
* { box-sizing: border-box; }
body { margin: 0; font: 14px/1.5 system-ui, -apple-system, "Segoe UI", "Noto Sans", "PingFang SC", sans-serif; background: var(--bg); color: var(--text); }
a { color: var(--accent); text-decoration: none; } a:hover { text-decoration: underline; }
header.top { position: sticky; top: 0; z-index: 5; background: var(--panel); border-bottom: 1px solid var(--line); padding: 10px 24px; display: flex; flex-wrap: wrap; gap: 12px 24px; align-items: center; }
header.top h1 { font-size: 17px; margin: 0; }
header.top .meta { color: var(--muted); font-size: 12px; }
.filters { display: flex; flex-wrap: wrap; gap: 6px 14px; margin-left: auto; }
.filters .group { display: flex; gap: 2px; align-items: center; }
.filters .group span { color: var(--muted); font-size: 12px; margin-right: 4px; }
.filters button { border: 1px solid var(--line); background: var(--panel); color: var(--text); padding: 2px 9px; border-radius: 999px; font-size: 12px; cursor: pointer; }
.filters button[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: #fff; }
main { padding: 20px 24px 60px; max-width: 1680px; margin: 0 auto; }
.lead { color: var(--muted); max-width: 900px; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 16px; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; display: flex; flex-direction: column; color: inherit; }
.card:hover { border-color: var(--accent); text-decoration: none; }
.card .thumb { aspect-ratio: 16 / 10; background: var(--chip) center top / cover no-repeat; border-bottom: 1px solid var(--line); }
.card .body { padding: 10px 14px 12px; }
.card .id { color: var(--muted); font-size: 12px; font-family: ui-monospace, monospace; }
.card h2 { font-size: 15px; margin: 2px 0 4px; }
.card p { margin: 0; color: var(--muted); font-size: 13px; }
.card .stats { margin-top: 8px; font-size: 12px; color: var(--muted); }
.nav { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; font-size: 13px; }
.step { margin: 28px 0 0; }
.step h2 { font-size: 16px; margin: 0 0 2px; }
.step h2 .ref { font-family: ui-monospace, monospace; color: var(--muted); font-weight: 500; font-size: 13px; margin-right: 6px; }
.step .sources { color: var(--muted); font-size: 12px; margin-bottom: 10px; }
.shots { display: flex; flex-wrap: wrap; gap: 14px; align-items: flex-start; }
figure { margin: 0; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 8px; width: min(100%, 560px); }
figure.phone { width: 230px; }
figure.clip { width: auto; max-width: min(100%, 560px); }
figure img { display: block; width: 100%; height: auto; border-radius: 4px; cursor: zoom-in; background: var(--chip); }
figcaption { font-size: 13px; margin-top: 6px; }
.badges { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
.badges span { background: var(--chip); color: var(--muted); border-radius: 4px; padding: 0 6px; font-size: 11px; }
.origin { color: var(--muted); font-size: 11px; margin-top: 2px; word-break: break-all; }
.empty { color: var(--muted); font-style: italic; font-size: 13px; }
.hidden { display: none !important; }
#lightbox { position: fixed; inset: 0; background: rgba(10, 14, 22, .88); display: flex; flex-direction: column; align-items: center; justify-content: center; z-index: 20; padding: 24px; }
#lightbox img { max-width: 100%; max-height: calc(100vh - 90px); background: #fff; }
#lightbox .text { color: #e8ecf3; margin-top: 10px; font-size: 13px; text-align: center; }
`

const JS = `
const FILTERS = ['locale', 'device', 'mode', 'theme']
const stored = JSON.parse(localStorage.getItem('atlas-filters') || '{}')
const params = new URLSearchParams(location.search)
const state = Object.fromEntries(FILTERS.map(name => [name, params.get(name) || stored[name] || 'all']))
function apply() {
  for (const button of document.querySelectorAll('.filters button')) button.setAttribute('aria-pressed', String(state[button.dataset.filter] === button.dataset.value))
  // Takes a figure's dataset or a card's thumbnail record: both carry the four variant fields.
  const matches = variant => FILTERS.every(name => state[name] === 'all' || variant[name] === state[name])
  for (const figure of document.querySelectorAll('figure[data-locale]')) figure.classList.toggle('hidden', !matches(figure.dataset))
  for (const step of document.querySelectorAll('.step')) {
    const any = step.querySelector('figure[data-locale]:not(.hidden)')
    step.querySelector('.filtered-empty')?.classList.toggle('hidden', !!any || !step.querySelector('figure[data-locale]'))
  }
  for (const card of document.querySelectorAll('.card[data-thumbs]')) {
    const thumbs = JSON.parse(card.dataset.thumbs)
    const thumb = thumbs.find(matches) || thumbs[0]
    const box = card.querySelector('.thumb')
    if (box) box.style.backgroundImage = thumb ? 'url("' + thumb.image + '")' : ''
  }
  localStorage.setItem('atlas-filters', JSON.stringify(state))
}
document.addEventListener('click', event => {
  const button = event.target.closest('.filters button')
  if (button) { state[button.dataset.filter] = button.dataset.value; apply(); return }
  const image = event.target.closest('figure img')
  if (image) { openLightbox(image); return }
  if (event.target.closest('#lightbox')) closeLightbox()
})
let current = null
function visibleImages() { return [...document.querySelectorAll('figure:not(.hidden) img')] }
function openLightbox(image) {
  current = image
  let box = document.getElementById('lightbox')
  if (!box) { box = document.createElement('div'); box.id = 'lightbox'; box.innerHTML = '<img alt=""><div class="text"></div>'; document.body.append(box) }
  box.querySelector('img').src = image.src
  box.querySelector('.text').textContent = image.alt + '  ·  ← → to move, Esc to close'
}
function closeLightbox() { document.getElementById('lightbox')?.remove(); current = null }
document.addEventListener('keydown', event => {
  if (!current) return
  if (event.key === 'Escape') closeLightbox()
  if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
    const list = visibleImages(), index = list.indexOf(current)
    const next = list[(index + (event.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length]
    if (next) openLightbox(next)
  }
})
apply()
`

function filterBar(model) {
  const values = { locale: new Set(), device: new Set(), mode: new Set(), theme: new Set() }
  for (const journey of model.journeys) for (const step of journey.steps) for (const shot of step.shots) for (const name of Object.keys(values)) values[name].add(shot[name])
  const labels = { locale: 'Language', device: 'Device', mode: 'Mode', theme: 'Theme' }
  return `<div class="filters">${Object.entries(values).map(([name, set]) => `<div class="group"><span>${labels[name]}</span>${['all', ...[...set].sort()].map(value => `<button type="button" data-filter="${name}" data-value="${escape(value)}">${escape(value === 'all' ? 'All' : value)}</button>`).join('')}</div>`).join('')}</div>`
}

const page = ({ title, prefix, header, body }) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${escape(title)}</title><link rel="stylesheet" href="${prefix}assets/atlas.css"></head>
<body><header class="top">${header}</header><main>${body}</main><script src="${prefix}assets/atlas.js"></script></body></html>
`

function figure(shot, prefix) {
  const narrow = shot.device === 'phone'
  const clipped = !narrow && shot.viewport?.width && shot.clip
  const badges = [shot.locale, shot.device, shot.mode, shot.theme, shot.viewport ? `${shot.viewport.width}×${shot.viewport.height}` : shot.imageSize ? `image ${shot.imageSize.width}×${shot.imageSize.height}` : ''].filter(Boolean)
  return `<figure class="${narrow ? 'phone' : clipped ? 'clip' : ''}" data-locale="${escape(shot.locale)}" data-device="${escape(shot.device)}" data-mode="${escape(shot.mode)}" data-theme="${escape(shot.theme)}">
<img loading="lazy" src="${prefix}${escape(shot.image)}" alt="${escape(shot.caption)}">
<figcaption>${escape(shot.caption)}</figcaption>
<div class="badges">${badges.map(badge => `<span>${escape(badge)}</span>`).join('')}</div>
<div class="origin">${escape(shot.source)} @ ${escape(short(shot.commit))}${shot.inferred ? ' · variant from file name' : ''}</div>
</figure>`
}

export async function renderHtml(out, model) {
  await mkdir(join(out, 'assets'), { recursive: true })
  await mkdir(join(out, 'journeys'), { recursive: true })
  await writeFile(join(out, 'assets/atlas.css'), CSS.trimStart())
  await writeFile(join(out, 'assets/atlas.js'), JS.trimStart())
  const filters = filterBar(model)
  const total = model.journeys.reduce((sum, journey) => sum + count(journey), 0)
  const meta = `<span class="meta">${total} screenshots · commit ${escape(short(model.commit))} · ${escape(model.generatedAt.slice(0, 16).replace('T', ' '))} UTC</span>`

  const cards = model.journeys.map(journey => {
    const thumbs = journey.steps.flatMap(step => step.shots).filter(shot => !shot.clip).map(shot => ({ image: shot.image, locale: shot.locale, device: shot.device, mode: shot.mode, theme: shot.theme }))
    const covered = journey.steps.filter(step => step.shots.length).length
    return `<a class="card" href="journeys/${escape(journey.key)}.html" data-thumbs="${escape(JSON.stringify(thumbs))}"><div class="thumb"></div><div class="body">
<div class="id">${escape(journey.id)} · ${escape(journey.slug)}</div><h2>${escape(journey.title)} · ${escape(journey.titleZh)}</h2><p>${escape(journey.summary)}</p>
<div class="stats">${covered}/${journey.steps.length} steps · ${count(journey)} screenshots</div></div></a>`
  }).join('\n')
  await writeFile(join(out, 'index.html'), page({
    title: 'Foxwarm product atlas',
    prefix: '',
    header: `<h1>Foxwarm product atlas</h1>${meta}${filters}`,
    body: `<p class="lead">User journeys through the WebUI, step by step, from scripted tours over fictional data and from browser tests. Filters choose which variant each card shows and carry over to the journey pages. The same content for agents is in <a href="index.md">index.md</a>.</p><div class="cards">${cards}</div>`,
  }))

  for (const [index, journey] of model.journeys.entries()) {
    const previous = model.journeys[index - 1], next = model.journeys[index + 1]
    const nav = `<div class="nav"><a href="../index.html">All journeys</a>${previous ? `<a href="${escape(previous.key)}.html">← ${escape(previous.id)} ${escape(previous.title)}</a>` : ''}${next ? `<a href="${escape(next.key)}.html">${escape(next.id)} ${escape(next.title)} →</a>` : ''}</div>`
    const steps = journey.steps.map(step => {
      const sources = step.sources.map(source => source.tour ? `tour ${escape(source.tour)}` : `test ${escape(source.test)}`).join(' · ')
      const shots = step.shots.map(shot => figure(shot, '../')).join('\n')
      return `<section class="step" id="${escape(step.id)}"><h2><span class="ref">${escape(journey.id)}.${escape(step.id)}</span>${escape(step.title)} · ${escape(step.titleZh)}</h2>
<div class="sources">Sources: ${sources || 'none'}</div>
${step.shots.length ? `<div class="shots">${shots}</div><p class="empty filtered-empty hidden">No screenshot of this step matches the filters.</p>` : '<p class="empty">No screenshots in this run.</p>'}</section>`
    }).join('\n')
    await writeFile(join(out, 'journeys', `${journey.key}.html`), page({
      title: `${journey.id} ${journey.title} · Foxwarm product atlas`,
      prefix: '../',
      header: `<h1>${escape(journey.id)} ${escape(journey.title)} · ${escape(journey.titleZh)}</h1>${filters}`,
      body: `${nav}<p class="lead">${escape(journey.summary)}<br>Behaviors: ${journey.behaviors.map(name => `<code>docs/code-index/behaviors/${escape(name)}.md</code>`).join(', ')} · Agent index: <a href="../${escape(journey.key)}.md">${escape(journey.key)}.md</a></p>${steps}`,
    }))
  }
}

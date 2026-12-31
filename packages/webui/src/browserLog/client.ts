// The app's side of the browser log: one time-ordered list of lines, and the file a user sends.
import { triggerBrowserDownload } from '../components/downloadShared'
import type { LogChunk, LogEntry } from './recorder'

declare const __FOXWARM_VERSION__: string | undefined

export type BrowserLogLine = LogEntry & { page: string; kind: string }

export const browserLog = () => typeof window === 'undefined' ? undefined : window.foxwarmLog

export function mergeChunks(chunks: readonly LogChunk[]): BrowserLogLine[] {
  return chunks.flatMap(chunk => chunk.entries.map(entry => ({ ...entry, page: chunk.page, kind: chunk.kind })))
    .sort((left, right) => left.t - right.t || left.page.localeCompare(right.page) || left.n - right.n)
}

export async function readBrowserLog(): Promise<BrowserLogLine[]> {
  return mergeChunks(await browserLog()?.read() ?? [])
}

const pad = (value: number, width = 2) => String(value).padStart(width, '0')

export function formatLogTime(time: number): string {
  const date = new Date(time)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

export function formatLogLine(line: BrowserLogLine): string {
  return `${formatLogTime(line.t)} ${line.l.toUpperCase().padEnd(5)} [${line.kind} ${line.page}] ${line.s}: ${line.m.replace(/\n/g, '\n    ')}`
}

function offset(date: Date): string {
  const minutes = -date.getTimezoneOffset()
  return `UTC${minutes < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`
}

function header(lines: readonly BrowserLogLine[], now: Date): string {
  const asset = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src.split('/').pop()
  const version = typeof __FOXWARM_VERSION__ === 'string' ? __FOXWARM_VERSION__ : 'unknown'
  const agentData = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData
  const display = matchMedia('(display-mode: standalone)').matches ? 'app window' : window.top !== window ? 'frame' : 'browser tab'
  const current = lines.find(line => line.page === browserLog()?.page)?.kind ?? 'main'
  const layout = matchMedia('(max-width: 767px)').matches ? 'phone layout' : 'desktop layout'
  return [
    'Foxwarm browser log',
    `Exported: ${formatLogTime(now.getTime())} ${offset(now)}`,
    `Version: ${version}${asset ? ` (${asset})` : ''}`,
    `Browser: ${navigator.userAgent}`,
    `System: ${agentData?.platform || navigator.platform || 'unknown'}`,
    `Language: ${navigator.language} (interface: ${document.documentElement.lang || 'unknown'})`,
    `Screen: ${screen.width}×${screen.height}, window ${innerWidth}×${innerHeight}, pixel ratio ${devicePixelRatio}`,
    `Page: ${current}, ${display}, ${layout}`,
    `Time zone: ${Intl.DateTimeFormat().resolvedOptions().timeZone} (${offset(now)})`,
    `Entries: ${lines.length}`,
  ].join('\n')
}

export async function browserLogFile(now = new Date()): Promise<{ name: string; text: string }> {
  const lines = await readBrowserLog()
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
  return { name: `foxwarm-browser-log-${stamp}.txt`, text: `${header(lines, now)}\n\n${lines.map(formatLogLine).join('\n')}\n` }
}

export async function downloadBrowserLog(): Promise<void> {
  const file = await browserLogFile()
  const url = URL.createObjectURL(new Blob([file.text], { type: 'text/plain;charset=utf-8' }))
  triggerBrowserDownload(url, file.name)
  // A desktop save dialog may still be open; the link stays valid while the user chooses.
  window.setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000)
}

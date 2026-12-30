// References picked from the composer's @ menu, inside a user message.
//
// Wire form, part of the message's own text:
//   <ref session="tidepool/release">Release notes</ref>
//   <ref session="tidepool/release" notify="true">Release notes</ref>
//   <ref node="laptop"/>
//   <ref node="laptop" path="/home/ada/app/"/>   a file, or a directory when it ends with its separator
//   <ref model="local/large"/>
// `&`, `"`, `<` and `>` are escaped in values and in the name. A reference only names something:
// it carries no content, state or permission. Any other shape is ordinary text. The server reads
// the same form in UserTextReferences.cs.

export type MessageReference =
  /** `notify`: the message also goes to that Session. */
  | { kind: 'session'; session: string; name: string; notify?: true }
  | { kind: 'node'; node: string }
  /** `path` as the Node's platform writes it. */
  | { kind: 'path'; node: string; path: string }
  | { kind: 'model'; model: string }

export const escapeAttribute = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export const unescapeAttribute = (value: string) => value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

const REFERENCE = /<ref (?:session="([^"<>]{1,512})"( notify="true")?>([^<>]{0,1024})<\/ref>|node="([^"<>]{1,256})"(?: path="([^"<>]{1,8192})")?\/>|model="([^"<>]{1,512})"\/>)/g

export const mayHoldReference = (text: string) => text.includes('<ref ')

/** The first reference at or after `from`. */
export function findReference(text: string, from: number): { start: number; end: number; reference: MessageReference } | null {
  REFERENCE.lastIndex = from
  const match = REFERENCE.exec(text)
  if (!match) return null
  const [raw, session, notify, name, node, path, model] = match
  const reference: MessageReference = session !== undefined
    ? { kind: 'session', session: unescapeAttribute(session), name: unescapeAttribute(name), ...(notify ? { notify: true } : {}) }
    : node === undefined ? { kind: 'model', model: unescapeAttribute(model) }
    : path === undefined ? { kind: 'node', node: unescapeAttribute(node) }
    : { kind: 'path', node: unescapeAttribute(node), path: unescapeAttribute(path) }
  return { start: match.index, end: match.index + raw.length, reference }
}

export function serializeReference(reference: MessageReference): string {
  switch (reference.kind) {
    // One line, within what the parser reads.
    case 'session': return `<ref session="${escapeAttribute(reference.session)}"${reference.notify ? ' notify="true"' : ''}>${escapeAttribute(Array.from(reference.name.replace(/\s+/g, ' ').trim()).slice(0, 160).join(''))}</ref>`
    case 'node': return `<ref node="${escapeAttribute(reference.node)}"/>`
    case 'path': return `<ref node="${escapeAttribute(reference.node)}" path="${escapeAttribute(reference.path)}"/>`
    case 'model': return `<ref model="${escapeAttribute(reference.model)}"/>`
  }
}

/** Copied text only refers: sending to a Session is always chosen in this composer. */
export function withoutNotify(reference: MessageReference): MessageReference {
  if (reference.kind !== 'session' || !reference.notify) return reference
  const { notify: _, ...rest } = reference
  return rest
}

/** A stored value that is a reference its own wire form reads back; null for anything else. */
export function parseStoredReference(value: unknown): MessageReference | null {
  if (!value || typeof value !== 'object') return null
  const item = value as Record<string, unknown>
  const text = (...keys: string[]) => keys.every(key => typeof item[key] === 'string')
  const known = item.kind === 'session' ? text('session', 'name') : item.kind === 'node' ? text('node') : item.kind === 'path' ? text('node', 'path') : item.kind === 'model' && text('model')
  if (!known) return null
  const raw = serializeReference(value as MessageReference)
  const found = findReference(raw, 0)
  return found && found.start === 0 && found.end === raw.length ? found.reference : null
}

export const isDirectoryPath = (path: string) => /[\\/]$/.test(path)

/** `/work/app/` reads `/work/app`; a root (`/`, `C:\`) keeps its separator. */
export const withoutTrailingSeparator = (path: string) => path.length > 1 && isDirectoryPath(path) && path[path.length - 2] !== ':' ? path.slice(0, -1) : path

/** What a reference reads as, in its chip and in one-line previews. */
export function referenceName(reference: MessageReference): string {
  switch (reference.kind) {
    case 'session': return reference.name.trim() || reference.session
    case 'node': return reference.node
    case 'path': return `${reference.node}:${withoutTrailingSeparator(reference.path)}`
    case 'model': return reference.model
  }
}

/** A name in two parts, so that a long path loses its middle and keeps the file's name. */
export function splitReferenceName(reference: MessageReference, name: string): [head: string, tail: string] {
  if (reference.kind !== 'path') return [name, '']
  const cut = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'))
  return cut > 0 && cut < name.length - 1 ? [name.slice(0, cut), name.slice(cut)] : [name, '']
}

/** A long path in three parts, of which a sent chip shows `laptop:` and `/proj/app`; null when it is short. */
export function shortenReferencePath(reference: MessageReference): [node: string, hidden: string, shown: string] | null {
  if (reference.kind !== 'path') return null
  const path = withoutTrailingSeparator(reference.path)
  const end = /^(.+?)([\\/][^\\/]+[\\/][^\\/]+)$/.exec(path)
  return end && [`${reference.node}:`, end[1], end[2]]
}

type IconShape = [tag: string, attributes: Record<string, string>]
/** Lucide outlines, shared by the composer's plain DOM chips and the timeline's. */
const ICONS: Record<'session' | 'node' | 'file' | 'directory' | 'model', IconShape[]> = {
  session: [['path', { d: 'M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z' }]],
  node: [['rect', { width: '20', height: '8', x: '2', y: '2', rx: '2', ry: '2' }], ['rect', { width: '20', height: '8', x: '2', y: '14', rx: '2', ry: '2' }], ['path', { d: 'M6 6h.01M6 18h.01' }]],
  file: [['path', { d: 'M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2zM14 2v5a1 1 0 0 0 1 1h5' }]],
  directory: [['path', { d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' }]],
  model: [['path', { d: 'M12 8V4H8M2 14h2M20 14h2M15 13v2M9 13v2' }], ['rect', { width: '16', height: '12', x: '4', y: '8', rx: '2' }]],
}
export type ReferenceIcon = keyof typeof ICONS
export const referenceIcon = (reference: MessageReference): ReferenceIcon =>
  reference.kind !== 'path' ? reference.kind : isDirectoryPath(reference.path) ? 'directory' : 'file'
export const referenceIconShapes = (icon: ReferenceIcon) => ICONS[icon]

// The example rules of the tool authorization editors: commented in the starter of an absent policy,
// and inserted into a draft by "Insert example". Also documented on the website (access-control).
import YAML, { isMap, isScalar, isSeq } from 'yaml'
import { t } from './i18n/core'

export type PolicyExample = { key: string; label: string; comment: string; lines: string[] }

/** The Node restriction comes first, so using all of them never lets an approval override read-only access. */
export const policyExamples = (nodeId = 'build-box'): PolicyExample[] => [
  { key: 'readOnly', label: t('toolAuthorization.examples.readOnlyLabel'), comment: t('toolAuthorization.examples.readOnly'), lines: [
    'id: read-only-node', `node: {exact: ${JSON.stringify(nodeId)}}`, 'op: [env.write, env.exec, env.browser, env.tool]', 'action: deny',
  ] },
  { key: 'exec', label: t('toolAuthorization.examples.execLabel'), comment: t('toolAuthorization.examples.exec'), lines: [
    'id: ask-exec', 'op: env.exec', 'action: ask',
  ] },
  { key: 'write', label: t('toolAuthorization.examples.writeLabel'), comment: t('toolAuthorization.examples.write'), lines: [
    'id: ask-write', 'op: env.write', 'node: master', 'path: {within: "${agent.dir}/protected"}', 'action: ask',
  ] },
]

export const accessControlDocsUrl = (locale: string) =>
  locale === 'zh-CN' ? 'https://foxwarm.net/zh/docs/access-control/' : 'https://foxwarm.net/docs/access-control/'

const listItem = (lines: string[], indent: string) => lines.map((line, index) => `${indent}${index ? '  ' : '- '}${line}`)

/** The starter of an absent policy: the examples are comments, so it changes nothing until edited. */
export const policyStarter = (nodeId?: string) => `version: 1
defaultAction: allow

## ${t('toolAuthorization.examples.start')}
## ${t('toolAuthorization.examples.order')}
#rules:
${policyExamples(nodeId).map(example => [`## ${example.comment}`, ...listItem(example.lines, '  ').map(line => `#${line}`)].join('\n')).join('\n\n')}
`

/**
 * The document with an example added to its rules (`policy`) or to the list it is (`layer`), and the
 * line of the new rule; the rest of the text stays as written. The first match wins, so the example
 * goes after the last deny, which keeps deciding what it decided, or first when there is none. An
 * earlier allow or ask can still match before it, and the inserted comment says so. Null when the text
 * can't take a rule: it doesn't parse, a script generates the rules, or its layout is out of the ordinary.
 */
export function insertPolicyExample(text: string, example: PolicyExample, shape: 'policy' | 'layer'): { text: string; line: number } | null {
  const result = insertExample(text, example, shape)
  if (!result) return null
  const rules = (source: string) => {
    const document = YAML.parseDocument(source)
    if (document.errors.length) return NaN
    const list = shape === 'layer' ? document.contents : isMap(document.contents) ? document.contents.get('rules', true) : null
    return isSeq(list) ? list.items.length : 0
  }
  return rules(result.text) === rules(text) + 1 ? result : null
}

/** The text before a value, ending in a line break so that a block list can follow. */
const openLine = (before: string) => {
  const kept = before.replace(/[ \t]+$/, '')
  return kept && !kept.endsWith('\n') ? kept + '\n' : kept
}

function insertExample(text: string, example: PolicyExample, shape: 'policy' | 'layer'): { text: string; line: number } | null {
  const document = YAML.parseDocument(text, { keepSourceTokens: true })
  if (document.errors.length) return null
  const root = document.contents as YAML.Node | null
  const empty = !root || isScalar(root) && root.value === null
  if (!empty && (shape === 'layer' ? !isSeq(root) : !isMap(root) || !!root.flow || root.has('script'))) return null
  const rules = shape === 'layer' ? root : isMap(root) ? root.get('rules', true) : null
  if (shape === 'policy' && rules && !isSeq(rules) && !(isScalar(rules) && rules.value === null)) return null
  const items = isSeq(rules) ? rules.items : []

  const ids = new Set(items.map(item => isMap(item) ? item.get('id') : undefined))
  const base = example.lines[0].slice('id: '.length)
  let id = base
  for (let number = 2; ids.has(id); number++) id = `${base}-${number}`
  const lines = [`id: ${id}`, ...example.lines.slice(1)]
  const block = (indent: string) => [`${indent}# ${example.comment}`, `${indent}# ${t('toolAuthorization.examples.position')}`, ...listItem(lines, indent), ''].join('\n')
  const splice = (from: number, to: number, inserted: string) => {
    const next = text.slice(0, from) + inserted + text.slice(to)
    return { text: next, line: next.slice(0, next.indexOf(`id: ${id}`, from)).split('\n').length }
  }
  const atEnd = (inserted: string) => splice(text.length, text.length, (text && !text.endsWith('\n') ? '\n' : '') + inserted)

  if (!items.length) {
    const indent = shape === 'layer' ? '' : '  '
    // Replaces an empty `[]` or `null` and keeps the comments before, inside and after it.
    const replace = (node: YAML.Node) => {
      const [from, to] = node.range!
      const inside = isSeq(node) ? text.slice(from + 1, to - 1).split('\n').map(line => line.trim()).filter(Boolean).map(line => `${indent}${line}\n`).join('') : ''
      const next = openLine(text.slice(0, from)) + inside
      const inserted = next + block(indent).trimEnd()
      return { text: inserted + text.slice(to), line: inserted.slice(0, inserted.indexOf(`id: ${id}`, next.length)).split('\n').length }
    }
    if (shape === 'layer') return isSeq(root) ? replace(root) : atEnd(block(''))
    const pair = isMap(root) ? root.items.find(item => isScalar(item.key) && item.key.value === 'rules') : undefined
    if (!pair) return atEnd(`${empty ? 'version: 1\n' : ''}rules:\n${block('  ')}`)
    const keyEnd = (pair.key as YAML.Scalar).range![1]
    if (isSeq(rules) || isScalar(rules) && rules.range![1] > rules.range![0]) return replace(rules)
    const lineEnd = text.indexOf('\n', keyEnd) + 1
    return lineEnd ? splice(lineEnd, lineEnd, block(indent)) : atEnd(block(indent))
  }

  const range = (index: number) => (items[index] as YAML.Node).range!
  const next = items.findLastIndex(item => isMap(item) && item.get('action') === 'deny') + 1
  const found = next < items.length ? next : -1
  if ((rules as YAML.YAMLSeq).flow) {
    const rule = JSON.stringify(YAML.parse(lines.join('\n')))
    const at = found < 0 ? range(items.length - 1)[1] : range(found)[0]
    return { text: text.slice(0, at) + (found < 0 ? `, ${rule}` : `${rule}, `) + text.slice(at), line: text.slice(0, at).split('\n').length }
  }
  const list = (rules as YAML.YAMLSeq).srcToken
  const dash = list?.type === 'block-seq' ? list.items[Math.max(found, 0)].start.find(token => token.type === 'seq-item-ind')?.offset : undefined
  if (dash === undefined) return null
  let start = text.lastIndexOf('\n', dash) + 1
  const indent = text.slice(start, dash)
  if (indent.trim()) return null
  if (found < 0) {
    const end = range(items.length - 1)[1]
    const at = text[end - 1] === '\n' ? end : text.indexOf('\n', end) + 1
    return at ? splice(at, at, block(indent)) : atEnd(block(indent))
  }
  // Comments directly above a rule describe it and stay with it. A line of the previous rule's text isn't one.
  const floor = found ? range(found - 1)[1] : 0
  for (;;) {
    const previous = text.lastIndexOf('\n', start - 2) + 1
    if (!start || previous < floor || !/^\s*#/.test(text.slice(previous, start))) break
    start = previous
  }
  return splice(start, start, block(indent))
}

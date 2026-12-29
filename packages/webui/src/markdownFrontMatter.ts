/** A line that starts a YAML mapping entry, such as `name: notes` or `description:`. */
const KEY_LINE = /^["']?[A-Za-z0-9_][\w.-]*["']?[ \t]*:(?:[ \t]|$)/

/**
 * Markdown as the rendered view shows it: a leading YAML front matter block (as in `SKILL.md`)
 * becomes a YAML code block instead of running into the first paragraph. The block runs from a
 * first line `---` to the next line `---`, and counts only when it is empty (then it is dropped)
 * or has a `key:` line, so a document that merely starts with a thematic break is left alone.
 * Every line keeps its number, which notes on the document refer to.
 * Source views, copies and downloads keep the original text.
 */
export function frontMatterAsCode(text: string): string {
  const lines = text.split('\n')
  const fence = (line: string) => /^---[ \t]*\r?$/.test(line)
  if (!fence(lines[0])) return text
  const end = lines.findIndex((line, index) => index > 0 && fence(line))
  if (end < 0) return text
  const yaml = lines.slice(1, end).map(line => line.replace(/\r$/, ''))
  const body = lines.slice(end + 1).join('\n')
  if (!yaml.some(line => line.trim())) return '\n'.repeat(end + 1) + body
  if (!yaml.some(line => KEY_LINE.test(line))) return text
  let longest = 0
  for (const run of yaml.join('\n').matchAll(/`+/g)) longest = Math.max(longest, run[0].length)
  const marker = '`'.repeat(Math.max(3, longest + 1))
  return `${marker}yaml\n${yaml.join('\n')}\n${marker}\n${body}`
}

/**
 * Markdown as the rendered view shows it: a leading YAML front matter block (as in `SKILL.md`)
 * becomes a YAML code block instead of running into the first paragraph. Source views, copies and
 * downloads keep the original text.
 */
export function frontMatterAsCode(text: string): string {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!match) return text
  const longest = Math.max(0, ...[...match[1].matchAll(/`+/g)].map(run => run[0].length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}yaml\n${match[1]}\n${fence}\n\n${text.slice(match[0].length)}`
}

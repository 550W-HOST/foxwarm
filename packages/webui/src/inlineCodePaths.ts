// Inline code that names a file, for reply rendering (D-webui-inline-code-file-links). It has no
// imports, so the Markdown renderer can use it wherever it runs.

// Source and text files commonly cited by name alone with a line (`cart.js:18`). A dotted name
// outside the list (`example.com:443`, `console.log`) isn't read as a file.
const CITED_FILE_EXTENSIONS = new Set([
  'c', 'cc', 'cjs', 'cpp', 'cs', 'csproj', 'css', 'cts', 'go', 'h', 'hpp', 'html', 'java', 'js', 'json', 'jsx', 'kt', 'less',
  'lua', 'md', 'mdx', 'mjs', 'mts', 'php', 'pl', 'proto', 'ps1', 'py', 'rb', 'rs', 'scss', 'sh', 'sql', 'svelte', 'swift',
  'toml', 'ts', 'tsx', 'txt', 'vue', 'xml', 'yaml', 'yml', 'zig',
])

const HOST_NAME = /^(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}$/

/**
 * The file link destination an inline code span names, or null when it doesn't clearly name a
 * file: `path:line`, `path:line-line`, `path:line:col` or a bare path. A path needs a directory
 * separator, except a known source file name followed by a line (`cart.js:18`); a path without a
 * line needs a file extension in its last segment, so routes (`/api/timers`), MIME types and
 * branch names stay code; a path whose first segment reads as a host name stays code too.
 * Whitespace, globs, braces, quotes and URLs never qualify.
 */
export function inlineCodeFileHref(code: string): string | null {
  const text = code.trim()
  if (!text || text.length > 300 || !/^[\p{L}\p{N}_\-./\\@+:]+$/u.test(text)) return null
  const match = /^(.*?)(?::(\d+)(?:-\d+|:\d+)?)?$/u.exec(text)
  const path = match?.[1] ?? ''
  const line = match?.[2]
  if (!path || path.includes(':') && !/^[A-Za-z]:[\\/]/.test(path)) return null
  const name = path.split(/[\\/]/).pop() ?? ''
  const extension = /\.([A-Za-z][A-Za-z0-9]{0,9})$/.exec(name)?.[1]
  if (!/[\\/]/.test(path)) return line && extension && CITED_FILE_EXTENSIONS.has(extension.toLowerCase()) && !name.startsWith('.') ? text : null
  if (path.endsWith('/') || path.endsWith('\\') || path.includes('//')) return null
  // A host name first (`docker.io/library/redis:7`, `example.com/app.js`) is an image or address.
  if (HOST_NAME.test(path.split(/[\\/]/)[0])) return null
  if (!line && !extension) return null
  return text
}

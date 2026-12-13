// The code editor's text uses `\n`. A value's line break style is kept for what the editor hands
// back, so a file edited on Windows keeps its CRLF line endings through editing and Save.

export type LineBreak = '\n' | '\r\n'

export const normalizeLineBreaks = (text: string) => text.replace(/\r\n?/g, '\n')

/**
 * The line break most of `text`'s lines end with. A tie, including text without line breaks (an
 * empty or cleared document), keeps `known`: the style already known for the document.
 */
export function lineBreakOf(text: string, known: LineBreak = '\n'): LineBreak {
  let crlf = 0
  let lf = 0
  for (let index = text.indexOf('\n'); index >= 0; index = text.indexOf('\n', index + 1)) {
    if (index > 0 && text.charCodeAt(index - 1) === 13) crlf += 1
    else lf += 1
  }
  return crlf > lf ? '\r\n' : lf > crlf ? '\n' : known
}

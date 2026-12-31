# Unit: WebUI Long Tool Output

Files: packages/webui/src/components/LimitedOutput.tsx, packages/webui/src/components/diffRows.ts, packages/webui/src/components/outputWindow.ts, packages/webui/src/components/renderedMatches.ts, packages/webui/test/outputWindow.test.mjs, packages/webui/test/diffRows.test.mjs, packages/webui/test/chatLongOutput.e2e.mjs
Secondary files: packages/webui/src/components/ToolTimelineItems.tsx, packages/webui/src/components/DiffPreview.tsx, packages/webui/src/components/ChatTimeline.tsx, packages/webui/src/chatReadingLine.ts, packages/webui/src/components/Chat.tsx, packages/webui/src/index.css

## Purpose

Limits the height of long content in expanded [tool cards](./webui-tool-timeline.md), opens it in place and lets Find show a match in the part left out.

## Function Index

| Function | File | Description |
|---|---|---|
| `LimitedText(props)` | LimitedOutput.tsx | A long text by wrapped rows: only the shown parts are rendered |
| `matchAfter(match, before)` | LimitedOutput.tsx | A card's search match counted from one of its texts |
| `LimitedDiffs(props)` | DiffPreview.tsx | All diffs of a call as one limited text, with file names and hunk places between them |
| `diffLines`, `diffRuns`, `splitRows`, `changedParts` | diffRows.ts | The line diff, the rows of the unified and split views, and the words that differ in a part of them |
| `outputSegments(rows, limits, match)` | outputWindow.ts | The shown row ranges and the gaps between them, with a match's own range |
| `wrapRows(text, columns, atMost?, words?)` | outputWindow.ts | Splits text into the rows it wraps to by display width, or only its first ones; marks lines whose count can be off |
| `measuredRows`, `withMeasuredRows` | outputWindow.ts | Rows as the screen wraps them, and their place among the counted ones |
| `shownOrdinal(...)` | outputWindow.ts | A match's place among the matches in the shown text |
| `ansiText(raw)` | outputWindow.ts | Output without ANSI styles, and parts of it with the styles that apply there |
| `findRenderedMatchRanges(surface, query, ordinal?)` | renderedMatches.ts | DOM Ranges of the matches a surface renders |
| `renderedOrdinal(surface, query, ordinal)` | renderedMatches.ts | Maps a match's place in the whole text to the rendered text |
| `outputPlace`, `outputOffset`, `outputTops` | renderedMatches.ts | Between offsets of the whole text and rendered characters or their height on screen |

## Design Decisions

### D-webui-long-output

**[2026-12-28] User decision.** An expanded card shows a long output's start and end and opens the rest in place. It has no inner vertical scrolling, no separate viewer and no full-length default.

- **Limit.** Up to 40 wrapped rows show whole. Longer content shows 24 rows, 18 on a phone. Results keep the first 8 and last 16 (6 and 12), since a command's outcome is at its end. Read and written files, long arguments and diffs keep only their start. Rows count after wrapping, so one very long line is limited too. File names, frames and padding don't count.
- **Opening and closing.** `N lines omitted · Show all` opens the content where it is. `Collapse` then floats above the composer. The bar and button are 44 px high on touch screens. From the keyboard, focus moves between the two without scrolling. Which outputs are open is kept per timeline by call ID (`OpenOutputsContext`), so an update or a card rendered anew keeps them open; closing the card or its Activity starts them limited again.
- **What only the log holds.** `Show all` opens what the conversation has. When the result was itself shortened before the model got it, `OutputLogNote` below the gap says how many more lines are in the log (or that the rest is there, when that wasn't counted) and opens the file through the file-link menu. It reads `__meta.exec` or the saved-output fields, never the text.
- **The line being read stays.** Opening moves nothing above the gap; below a shown match the match stays. Closing keeps a row in view that stays, whether at the start or the end, and otherwise puts the gap into the upper part of the view. Animated changes use the card's height transition, and the others scroll once before paint ([Chat viewport](./webui-chat-viewport.md#d-chat-user-follow-intent)). Another width keeps other rows at the end; the row being read stays where it shows at both widths.
- **Find.** A match in the part left out shows with three rows on each side, and the output stays limited. The next match replaces it. Message links and quotes land on the card without opening it.
- **Copying.** A selection copies only what shows. The rest isn't in the page.
- **Growing content.** Arguments still arriving keep the card at one height once past the limit, and the work per update doesn't grow with their length. Cards don't show a running command's output; its result arrives whole.
- **Width.** Files, arguments and unified diffs wrap between words, and a line without spaces wraps anywhere, so the conversation never scrolls sideways. Split diffs don't wrap and scroll only sideways, each side by itself.

**Only what shows is rendered**, for results, files, arguments and diffs alike. Rendering everything and clipping it made each streamed update cost as much as the whole text, and left hidden text in selections. Every kind of content is therefore one text with character offsets: a unified diff is the text of its rows, and a split diff counts one character per row. `data-text-start` marks rendered text with its offset. A line break rendered as `<br>` counts as its character. Find's marks are made again when the shown parts change.

Rows are counted from character widths, with wide characters as two columns and joined characters such as emoji kept whole. Where a line's count can be off, a text near the limit, or else the end of the shown part, is measured on screen and corrected either way.

**Diffs of large changes are coarser.** Each side keeps its own text, including spaces that the word comparison ignores. The words of a replacement are compared once for both sides, and not at all beyond 20,000 characters or 400 differences: its lines are then marked whole. Texts without a common line, or with more than 2,400 changed lines, are one replacement, and the header counts follow it.

Each shown part of a result, file, argument or diff is highlighted by itself, so a multi-line comment or string that begins or ends in the part left out can be colored as code until the output is opened. Tokenizing the whole text for this isn't worth its cost.

## Verification

- `outputWindow.test.mjs` covers wrapping, the limits, match ranges and their joining, match order and styled parts; `diffRows.test.mjs` covers the diff rows, each side's own text and the limits of the comparison.
- `chatLongOutput.e2e.mjs` runs the real Chat: the shown rows and copying, opening and closing at the start, middle and end, other widths, the keyboard, the work per streamed update, long lines, wide and joined characters, Find in results, diffs, arguments and files, several matches in one output, streamed arguments, the phone and Conversation. `FOXWARM_WEBKIT=<Playwright WebKit module>` runs it in WebKit.

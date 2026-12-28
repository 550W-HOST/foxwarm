# Unit: WebUI Long Tool Output

Files: packages/webui/src/components/LimitedOutput.tsx, packages/webui/src/components/outputWindow.ts, packages/webui/src/components/renderedMatches.ts, packages/webui/test/outputWindow.test.mjs, packages/webui/test/chatLongOutput.e2e.mjs
Secondary files: packages/webui/src/components/ToolTimelineItems.tsx, packages/webui/src/components/SyntaxHighlightedText.tsx, packages/webui/src/components/DiffPreview.tsx, packages/webui/src/components/Chat.tsx, packages/webui/src/index.css

## Purpose

Limits the height of long content in expanded [tool cards](./webui-tool-timeline.md), opens it in place and lets Find show a match in the part left out.

## Function Index

| Function | File | Description |
|---|---|---|
| `LimitedText(props)` | LimitedOutput.tsx | A result's text by wrapped rows: only the shown parts are rendered |
| `LimitedBlock(props)` | LimitedOutput.tsx | A file, arguments or a diff by real height: all of it is rendered and the rest is clipped and hidden |
| `outputSegments(rows, limits, match)` | outputWindow.ts | The shown row ranges and the gaps between them, with a match's own range |
| `wrapRows(text, columns)` | outputWindow.ts | Splits text into the rows it wraps to by display width |
| `shownOrdinal(...)` | outputWindow.ts | A match's place among the matches in the shown text |
| `ansiText(raw)` | outputWindow.ts | Output without ANSI styles, and parts of it with the styles that apply there |
| `findRenderedMatchRanges(surface, query, ordinal?)` | renderedMatches.ts | DOM Ranges of the matches a surface renders |
| `renderedOrdinal(surface, ordinal)` | renderedMatches.ts | Maps a match's place in the whole text to the rendered text |

## Design Decisions

### D-webui-long-output

**[2026-12-28] User decision.** An expanded card shows a long output's start and end and opens the rest in place. It has no inner vertical scrolling, no separate viewer and no full-length default.

- **Limit.** Up to 40 wrapped rows show whole. Longer content shows 24 rows, 18 on a phone. Results keep the first 8 and last 16 (6 and 12), since a command's outcome is at its end. Read and written files, long arguments and diffs keep only their start. Rows count after wrapping, so one very long line is limited too.
- **Opening and closing.** `N lines omitted · Show all` opens the content where it is. `Collapse` then floats above the composer. The bar and button are 44 px high on touch screens. The state belongs to the mounted card: an Activity that is closed and opened again starts limited.
- **The line being read stays.** Opening moves nothing above the gap; below a shown match the match stays. Closing keeps the end if the end is in view, moves nothing if the start is, and otherwise puts the gap into the upper part of the view. Animated changes use the card's height transition, and the others scroll once before paint ([Chat viewport](./webui-chat-viewport.md#d-chat-user-follow-intent)).
- **Find.** A match in the part left out shows with three rows on each side, and the output stays limited. The next match replaces it. Message links and quotes land on the card without opening it.
- **Copying.** A selection copies only what shows. Clipped parts are `visibility: hidden`, which also keeps them from focus and assistive technology.
- **Growing content.** Arguments still arriving keep the card at one height once past the limit. Cards don't show a running command's output; its result arrives whole.
- **Split diffs** scroll only sideways.

Text and blocks are limited differently on purpose. A result can have thousands of rows, so its hidden rows aren't rendered. A diff or highlighted file has no simple mapping from text to rows, so it is measured and clipped; `SplitLinesContext` makes the highlighter give each line its own element, so that whole lines can be hidden. The hidden line count of a block is therefore labelled as approximate.

## Verification

- `outputWindow.test.mjs` covers wrapping, the limits, match ranges and their joining, match order and styled parts.
- `chatLongOutput.e2e.mjs` runs the real Chat: the shown rows and copying, opening and closing at the start, middle and end, Find in results, diffs, arguments and files, several matches in one output, streamed arguments, the phone and Conversation. `FOXWARM_WEBKIT=<Playwright WebKit module>` runs it in WebKit.

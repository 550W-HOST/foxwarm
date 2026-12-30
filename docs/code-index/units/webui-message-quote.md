# Unit: webui-message-quote

Files: packages/webui/src/messageQuote.ts, packages/webui/src/components/timelineSelection.ts, packages/webui/src/components/SelectionActionBar.tsx, packages/webui/src/components/MessageQuote.tsx, packages/webui/test/messageQuote.test.mjs, packages/webui/test/messageQuote.e2e.mjs, packages/webui/test/messageReveal.e2e.mjs, packages/webui/test/mainHostMessageQuote.e2e.mjs
Secondary files: packages/webui/src/components/Chat.tsx, packages/webui/src/components/ChatTimeline.tsx, packages/webui/src/components/ToolTimelineItems.tsx, packages/webui/src/components/ChatComposer.tsx, packages/webui/src/components/InlineComposerEditor.tsx, packages/webui/src/composerDraft.ts, packages/webui/src/composerEditorModel.ts, packages/webui/src/components/chatSessionSearch.ts, packages/webui/src/conversationTurns.ts, dotnet/Foxwarm/Channels/WebUi/WebUiTurnIndex.cs

## Purpose

Quotes selected timeline text or the beginning of a message in the composer, with a reference that still names the source after compaction, and renders sent quotes with a way back to it.

The [pending list](./webui-chat.md#d-webui-send-failure) retains quote segments with their references in order. A refused message opens in the separate pending editor with the same chips; retrying serializes the edited segments without disturbing new typing in the main composer.

## Key exports

- `serializeQuote` / `parseUserTextSegments` — the wire form and the parser of a user's text into ordinary text, pasted blocks, quotes and [references](./webui-composer-mentions.md#wire-form). Every consumer of user text that must tell authored text from enclosed content uses this parser.
- `clipQuoteText`, `QUOTE_SELECTION_LIMIT`, `QUOTE_MESSAGE_LIMIT` — excerpt tidying and caps.
- `withoutQuotes` — one-line previews show the sender's own words; a message of only quotes shows their text. `WebUiTurnIndex.Preview` applies the same rule on the server.
- `readTimelineRange` / `readTimelineElement` / `combineQuoteSources` / `placeSelectionBar` — selection to text and sources, sources to one reference, and bar placement.
- `TimelineSelectionBar` (default), `RangeSelectionBar` and `SelectionActionBar` — the watcher of one Chat's timeline, the general watcher of a selection in a container, and the shared bar, which takes a list of actions.
- `quoteSource`, `QuoteMessageButton`, `MessageQuoteBlock`, `MessageQuoteContext` — a row's source value, the message action, the sent quote, and the Chat-owned quote/open pair.

## Wire form

A quote is part of the user message's own text, at its place:

```
<quote msg="97372">excerpt</quote>
<quote msg="97370-97372">excerpt</quote>
<quote block="B#2324">excerpt</quote>
<quote file="/work/a.md" node="box" lines="22-24">excerpt</quote>
<quote file="/work/a.png" node="box" region="620,40,240,110"></quote>
<quote brief="team/release" lines="9">excerpt</quote>
<quote file="/work/a.md" node="box" state="changed">excerpt</quote>
```

- Exactly one attribute, `msg` with a positive sequence or an ascending range, or `block` with a CTX-BLOCK name; or a document quote, written by [document notes](./webui-document-notes.md): `file` with an optional `node`, or `brief` with a Session ID, then `lines`, `region` (`x,y` or `x,y,width,height` in image pixels) or `state` (`changed`: the text is no longer there, no lines; `unchecked`: lines as of writing), with `&`, `"`, `<` and `>` escaped in values. Anything else, an unclosed tag, or a quote tag inside the excerpt is ordinary text.
- Only quote tags are escaped in the excerpt: `<quote` and `</quote` become `&lt;quote` and `&lt;/quote`, and text that already reads that way gains one `amp;`. All other characters stay as read, so the model sees the source's text. Every excerpt round-trips; there is no fallback to plain text.
- The first opening tag owns what it encloses: a quote inside a pasted block, or pasted-text, attachment and metadata tags inside a quote, are plain content. They never correlate attachments, promote the row to a system card or get hidden with metadata.
- A valid quote typed or pasted by hand renders as a quote after sending, like [pasted text](./webui-pasted-text.md); the composer doesn't convert it.
- The message stays ordinary user input. No prompt, tool or history projection depends on it, so [request prefixes](../overview.md) are unaffected.

## Behavior

- Rows carry `data-quote-source`: a sequence, `B#N:start-end` for a CTX-BLOCK, or an empty value when nothing is persisted (optimistic, queued, streaming). A paired tool result carries its own message's sequence inside the call's row. A selection that touches an empty source can't be quoted; text outside any row (time markers, Activity summaries, status) is left out of the excerpt.
- One source gives that message or block. Several give the inclusive message range; a block mixed with anything else counts as its raw range.
- Firefox splits a selection around unselectable controls into several ranges; the quote spans the first to the last.
- The excerpt is the visible text in layout order: blocks on their own lines, table cells and header parts side by side, formulas as TeX. Controls, icons and `data-search-exclude` content are skipped.
- The bar appears once a mouse selection is released, or a touch or keyboard selection rests. With a mouse it sits past the released end; on touch 28px below the last line, clear of the handles, or, without room there (the last message above the composer), 64px above the first line, past the system callout. When neither side has room it sits inside the selection, never on the last line. It follows its text, hides while the selection is outside the visible timeline (below an overlaying header, above the composer), and goes away on Escape, a cleared selection, Session change or a hidden pane. Tab from the selected text focuses its first action; pressing the bar keeps the selection.
- Releasing a drag that selected text inside a collapsed card doesn't count as a click on the card, which would expand it and replace the text.
- Each Chat watches only its own message scroller, so the composer, dialogs, headers and other panes never show the bar. A read-only view, a missing Session and a frozen Agent offer no quoting; read-only views still open quotes.
- Opening a quote, from a chip or a sent message, uses the Chat's [message reveal](./webui-global-search.md): the row comes to the top of the visible timeline and flashes; a range opens at its first message. In Conversation the row is the message's visible text: its reply row (the one with text, else one with only images), else the collapsed Activity's preview, else the step inside an open Activity. The Activity itself flashes, still collapsed, only for a message with no visible text (thinking or tool calls). A block is found among the loaded rows. When the source isn't there, App opens the Search tab with the reference; hosts without that tab show a short notice in the Chat.
- A tool result opens at its call's row, also when it ends the history; the Activity it is folded into stays collapsed. A loaded message that no mounted row shows settles as not found at once; nothing stays pending for a later row.
- A quote made in the timeline goes in at the head of the draft's kept selection and replaces nothing.
- A sent quote shows four lines and expands in place. It has more room above than below, so it reads with the reply under it. The line break typed next to a quote is absorbed by its block. Find in chat matches its excerpt as part of the user's text.
- Composer chips are `quote` segments of the ordered draft ([composer](./webui-chat-composer.md)). A quote made while input is locked for recording is inserted when it unlocks.

## Design decisions

### D-webui-message-quote

[2026-12-22, user decision] Quoting starts from a floating bar at the selection; there is no custom context menu, and native selection, copy and the browser's own menu stay as they are. The first version quotes within the current Session only, so the wire form names no Session.

[2026-12-22] A selection keeps at most 1,000 characters and a whole quoted message its first 200; a cut ends in `…`, and the reference leads to the rest. The whole-message action (`Quote message`) appears wherever the [message reference action](./webui-chat-timeline.md#d-webui-message-reference-action) does, right after it.

A bar with one action shows no placeholders for later ones; new actions join `SelectionActionBar`'s list.

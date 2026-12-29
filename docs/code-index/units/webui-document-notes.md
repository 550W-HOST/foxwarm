# Unit: webui-document-notes

Files: packages/webui/src/docNotes.ts, packages/webui/src/docNotesContext.ts, packages/webui/src/components/DocNotes.tsx, packages/webui/src/components/docNoteRanges.ts, packages/webui/src/components/ComposerNotes.tsx, packages/webui/src/i18n/en/notes.ts, packages/webui/src/i18n/zh-CN/notes.ts, packages/webui/test/docNotes.test.mjs, packages/webui/test/mainHostDocumentNotes.e2e.mjs, packages/webui/test/mainHostCodeOpenInViewer.e2e.mjs
Secondary files: packages/webui/src/components/FileViewerDialog.tsx, packages/webui/src/components/ImagePreviewDialog.tsx, packages/webui/src/components/SessionBrief.tsx, packages/webui/src/components/ChatComposer.tsx, packages/webui/src/components/MessageQuote.tsx, packages/webui/src/components/markdownRenderer.ts, packages/webui/src/codeEditor/runtime.ts, packages/webui/src/App.tsx, packages/vscode-web/foxwarm-fs/src/extension.ts, dotnet/Foxwarm/Code/workbench.html

## Purpose

Comments on a document, written beside its text and sent together to a Session as one ordinary user message. Documents are files in the [file viewer](./webui-file-viewer.md) and [image viewer](./webui-image-preview.md), and [Session briefs](./session-brief.md).

## D-webui-document-notes

- [2026-12-29] User decision: notes are for documents. Code gets no line comments of its own, and pages in a [Node preview](./node-previews.md) take no notes: nothing is reserved for them in the wire form or the storage.
- A note names what it is about in the message itself, with a [quote](./webui-message-quote.md#wire-form) of the file, brief or image place. The Agent needs no tool or prompt to read it, and request prefixes are unaffected.
- Notes are sent through the target's [pending queue](./webui-chat-composer.md) and nothing else. The viewer appends one message to it; the Session's Chat sends it as it sends any other.

## Contract

- **Where.** `useDocNotes` is one reader's state. A reader takes notes when `DocNotesContext` offers a host: a Chat its user can write to (its Session is the target), the workbench (no target; the writer chooses a Session), or Simple mode's brief. A brief's notes always go to the brief's own Session. Guests, read-only views and frozen Agents get no Comment action. A sent file with an Agent-store location has no path to quote and takes none.
- **Placing.** Rendered Markdown carries `data-source-lines` on its blocks (`sourceLines` of `MarkdownContent`; `frontMatterAsCode` keeps every line's number). Selected text, or a block chosen after Comment, gives the quote and its lines. The source view gives the selection's or the cursor's lines, unless the shown text was reformatted. An image gives a point or a box in its own pixels. Any other file is commented on as a whole.
- **Showing.** Highlights use the CSS Highlight API, so React's DOM stays as rendered; numbers are buttons placed beside the last line. The source editor marks the lines.
- **Storage.** `docNotes.ts` keeps notes in this browser, per person and target Session, at most 50 per Session with 2,000 characters each; those without a target wait under an empty name and move when one is chosen. Closing a reader keeps them, also a comment not yet added. The target's composer shows their count with a list to edit; its next message carries them first. Commands don't.
- **New versions.** The viewer rereads the file when its window gets the focus and before sending. A changed file is offered, not applied. `relocateNote` moves a note to the same source lines, else to the only place with the quoted words. Otherwise it is `changed`: it keeps its quote, names no lines and is sent with `state="changed"`.
- **Sent notes.** `MessageQuoteBlock` names the document and place under the excerpt. For administrators it opens the file at that place; a brief opens where the Chat shows its own.
- **Code.** `foxwarm-fs.openInViewer` ("Open in Viewer") is on readable files in Code's Explorer and tab menus. It goes through `foxwarm.routeCodeRequest` as `{kind: 'openInViewer', nodeId, path}`, and App opens the viewer. It is hidden in a member workbench; Code in its own window says it needs the WebUI around it.

## Tests

`docNotes.test.mjs`: wire form, relocation, storage limits and moving. `mainHostDocumentNotes.e2e.mjs`: selection, block, source line and image place; changed files; sending from the viewer, with a message and to another Session; a brief; phone layouts. `mainHostCodeOpenInViewer.e2e.mjs`: from Code's menu to a chosen Session.

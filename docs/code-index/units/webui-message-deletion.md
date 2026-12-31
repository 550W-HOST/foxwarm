# Unit: webui-message-deletion

Files: packages/webui/src/messageSelection.ts, packages/webui/src/toolExchanges.ts, packages/webui/src/useMessageDeletion.ts, packages/webui/src/components/MessageSelection.tsx, dotnet/Foxwarm/Sessions/Turns/DeletedHistory.cs
Secondary files: packages/webui/src/components/Chat.tsx, packages/webui/src/components/ChatTimeline.tsx, packages/webui/src/components/SessionUiSettingsMenu.tsx, dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.DeleteMessages.cs, dotnet/Foxwarm/Sessions/SessionManager.Lifecycle.cs, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.History.cs, packages/webui/test/messageSelection.test.mjs, packages/webui/test/mainHostDeleteMessages.e2e.mjs, packages/webui/test/mainHostDeleteMessagesReview.e2e.mjs, packages/webui/test/fixtures/toolExchanges.json, dotnet/Foxwarm.Tests/Sessions/InContextCompactTests.DeletedHistory.cs

## Purpose

Lets an administrator choose messages and summaries of the current context in the Chat and delete them, and records what was deleted so that it stays out of the conversation.

## Key Exports

- `SelectableHistory` — the committed history as entries (`m12`, `b3`) and tool exchanges: `set` (one entry or a range), `rest`, `summary` (count and estimated tokens)
- `toolExchanges` — the browser's copy of the server's exchange grouping
- `useMessageDeletion` — the choice of one Chat, bound to the history version it was made in, and the request
- `SelectableRow`, `InertRow`, `MessageDeletionBar` — a row with its check box, content that doesn't answer presses, and the bar in the composer's place
- `DeletedHistory` — the record in the Session's envelope; `HistoryMembership` — the sequences a history stands for, directly or through summaries

## Behavior

- **Entry.** Session options › Advanced › Delete messages…, beside Debug. It is absent for members, in Simple mode and for Sessions of an [external runtime](./session-acp-runtime.md), which keeps its own context.
- **View.** While choosing, the Chat shows Detailed, where a row is an entry of the current context, without changing the saved view. The reading line carries over as in any view switch. Leaving restores the earlier view and reading place; choosing another view in the header leaves too and keeps the place. Changing the Session ends it.
- **Choosing.** A press anywhere on a row toggles it, and Shift extends from the last one. Row content is inert, so links, disclosures and images don't answer. The memory snapshot and drafts have no box. The messages of a tool exchange are chosen together: a call and its results, and for a web search the later reply that answers it. Every row of the exchange shows as chosen, and the count is of chosen rows, so a call and the result in its row count once. Select all after takes everything from the earliest chosen entry to the end, including rows that aren't mounted.
- **Bar.** It replaces the composer, which stays mounted but hidden with its draft and takes no dropped files. `ChatComposer` hides its own root (`hidden`), without a wrapper: it [measures its parent](./session-questions.md), the Chat's column. The bar shows the count and an estimate of the tokens (recorded reasoning usage, otherwise the [shared estimator](./webui-chat-viewport.md#d-chat-desktop-context-overview)). Escape and Cancel leave. While the Session runs, Delete is off and the bar says why; a waiting Session can be edited.
- **Request.** `POST /api/sessions/{id}/history/delete` with `{messages, blocks, historyVersion}` answers `{deleted, remaining}`, counting messages. It is administrator-only: the scoped route list leaves it out. It deletes exactly what is named: a list that leaves out part of an exchange, by `CompactCandidateBuilder.Exchanges` as in compaction, is refused. `toolExchanges.json` holds cases that run against both groupings. 409 `SESSION_RUNNING`, `HISTORY_CHANGED` and `SELECTION_INCOMPLETE` delete nothing.
- **Rewrites.** A rewritten history, seen here or in the answer, closes the confirmation, drops the choice and asks for a new one; appended messages don't. The Session's new version arrives before its messages, so nothing can be chosen or deleted until the messages on screen have that version (`representedHistoryVersion`).
- **Kept messages.** Compaction can keep a message beside its summary, marked `preservedFromBlockId`, and may drop it later as a spare copy. A deletion that leaves no summary standing for it, directly or below another one, removes the mark (`HistoryMembership.ReleasePreserved`). In an ACP window the mark also holds the row's place, so there it goes when the Session returns to Foxwarm.
- A background compaction prepared before the deletion fails its history-version check and is discarded, as after any other rewrite.

## Design Decisions

### D-webui-message-deletion

[2027-01-01, user decision] Deleting chosen messages is a debugging tool: under Advanced, for administrators, in Detailed. The confirmation says that the model no longer sees the content, and that the originals stay in the archive but can't be restored here.

### D-deleted-history-record

[2027-01-01, user decision] Every Session records the sequences deleted from it, and every reading of the conversation leaves them out: Conversation pages and details, ACP continuous history, Find over the whole Session, the turn list, an opened summary card and editor replay. A summary records a span of sequences, so without the record a summary made across a gap brought deleted messages back. The independent archive viewer, native `/history/continuous` and recall still read the originals.

- The envelope's `deletedRanges` holds ordered, disjoint `[first, last]` pairs. A deletion adds what the history represented before it and doesn't after it. A message another summary still stands for isn't recorded, and deleting a summary records the originals that only it stood for. Neighboring ranges join across numbers nothing represents, so the record stays small.
- `/session delete-messages`, chosen deletion and Sessions bound to an editor share it. The earlier `acpBinding.deletedSeqs` list is read and is replaced at the next deletion.
- `/session clear` empties it. A fork copies it, and a runtime switch keeps it.
- It is display state. Requests, compaction and token counts don't read it, and it isn't in the catalog.

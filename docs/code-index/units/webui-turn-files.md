# Unit: webui-turn-files

Files: `dotnet/Foxwarm/Channels/WebUi/ConversationFiles.cs`, `dotnet/Foxwarm/Sessions/ActivityIndex.TurnFiles.cs`, `packages/webui/src/turnFiles.ts`, `packages/webui/src/components/TurnFilesLine.tsx`, `packages/webui/test/turnFiles.test.mjs`, `packages/webui/test/mainHostTurnFiles.e2e.mjs`, `dotnet/Foxwarm.Tests/Storage/ConversationFilesTests.cs`
Secondary files: `dotnet/Foxwarm/Channels/WebUi/ConversationHistory.cs`, `dotnet/Foxwarm/Channels/WebUi/ConversationFeed.cs`, `dotnet/Foxwarm/Sessions/Storage/ArchiveToolEffects.cs`, `packages/webui/src/components/ChatTimeline.tsx`

## Purpose

Shows which files a turn changed, under the turn's last activity in the Conversation view. It reads the [activity index](./activity-index.md)'s file effects, the same rows as the Session panel's Files, so the two agree.

## D-webui-turn-files

- [2026-12-29] User decision: the changed files are one line by default, below the activity line and styled like it, and open in place. There is no expanded card under the reply. With several activities in a turn, only the last one has the line.
- The line names the count and up to two files. Its list shows what a reader can look at first (documents, pages, images, audio, video, Agent memory), five at a time, then code and other files behind one row, and says that files changed by commands are not included. A turn that changed only code lists it directly.
- Files the viewer renders open in it at once. Others (HTML, PDF, Office, code) open the [file menu](./webui-file-viewer.md).
- A file the turn also sent is left out by name: the sent copy is already below the reply. Child Sessions' changes belong to their own turns.
- The first version shows no line counts. A net count needs the file's content from before the turn's first write, on every Node that runs file tools, for a number the user doesn't read. `New` needs nothing extra: a `write` without `overwrite` succeeds only for a new file, so Main notes `created` on that direct call. ToolScript writes, patches and rows from before this existed have no mark.
- Detailed and Grouped don't show the line. They have no activity line, and every file call is already visible there as its own card.

## Contract

- **Turn.** `ConversationFiles.Turns` starts a turn at a person's input, or at any other input that arrives after the previous turn ended (a reply without calls, a call that ends the turn, a final request failure). Reports and notices delivered during a turn belong to it. A notice that wakes an idle Session starts another turn with its own line; the earlier line stays. The running turn has no line; an interrupted one has.
- **Long turns.** When the turn began before the messages read for the page, only `user`-role Archive rows, and the few messages before each, are read back to find its start.
- **Wire.** The turn's last activity row carries `activity.files: {count, items}`, newest first, at most 100 items (`MaxTurnFiles`). It is set in committed pages and live updates alike, so the update that ends the turn brings it. One index range read serves all turns of a page.
- **Access.** Only full-access requests carry it, like `/api/sessions/{id}/files`. External runtimes' own edit tools leave no file effects, so their turns have no line.
- `__meta.created` and the derived `refs.created` are presentation records. They never enter a model request, and adding them doesn't rebuild the index.

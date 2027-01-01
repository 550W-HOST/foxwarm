# Unit: webui-turn-files

Files: `dotnet/Foxwarm/Channels/WebUi/ConversationFiles.cs`, `dotnet/Foxwarm/Sessions/ActivityIndex.TurnFiles.cs`, `packages/webui/src/turnFiles.ts`, `packages/webui/src/components/TurnFilesLine.tsx`, `packages/webui/test/turnFiles.test.mjs`, `packages/webui/test/mainHostTurnFiles.e2e.mjs`, `dotnet/Foxwarm.Tests/Storage/ConversationFilesTests.cs`
Secondary files: `dotnet/Foxwarm/Channels/WebUi/ConversationHistory.cs`, `dotnet/Foxwarm/Channels/WebUi/ConversationFeed.cs`, `dotnet/Foxwarm/Sessions/Storage/ArchiveToolEffects.cs`, `packages/webui/src/components/ChatTimeline.tsx`

## Purpose

Shows which files a turn changed, under the turn's last activity in the Conversation view. It reads the [activity index](./activity-index.md)'s file effects, the same rows as the Session panel's Files, so the two agree.

## D-webui-turn-files

- [2026-12-29] User decision: the changed files are one line by default, below the activity line and styled like it, and open in place. There is no expanded card under the reply. With several activities in a turn, only the last one has the line. [2026-12-31] User decision: styled like it includes height and width. The line is as high as the activity line at every size, by the same touch rule in `index.css`, and takes the whole row for its hover and press, also where a usage badge ends the activity line sooner.
- The line names the count and up to two files. Its list shows what a reader can look at first (documents, pages, images, audio, video, Agent memory), five at a time, then code and other files behind one row, and says that files changed by commands are not included. A turn that changed only code lists it directly.
- Files the viewer renders open in it at once. Others (HTML, PDF, Office, code) open the [file menu](./webui-file-viewer.md).
- A file the turn also sent from the same Node and path is left out: it is already below the reply. A sent copy at another path doesn't hide the original, because equal names can be different files. Child Sessions' changes belong to their own turns.
- The first version shows no line counts. A net count needs the file's content from before the turn's first write, on every Node that runs file tools, for a number the user doesn't read. `New` needs nothing extra: a `write` without `overwrite` succeeds only for a new file, so Main notes `created` on that direct call. ToolScript writes, patches and rows from before this existed have no mark.
- Detailed and Grouped don't show the line. They have no activity line, and every file call is already visible there as its own card.

## Contract

- **Turn.** The executor knows where a turn begins and ends, so it records it: the first tool response of every tool message carries `__meta.turnStart`, the sequence from which the turn's tool rows count (`SessionEntry.TurnStart`). It is cleared when a turn answers, ends by a call, fails or is stopped. Input that arrives during a turn, from people too, belongs to it; input after its answer starts another. No closing record is needed, so an interrupted turn has its files like any other.
- **Lines.** A turn's files are on the last activity row that has one of its tool rows, never on two. With communications hidden, one row can join several turns; it lists the files of all turns that end in it, and only once none of them runs. The running turn has no line.
- **Cost.** Nothing before the messages read for the page is read, so opening a long Session costs the same with and without files. At a page's end `ConversationHistory.Read` goes on to the next tool row or complete answer, which tells whether the last turn goes on; an early fragment of a request and a retry notice don't. Turns recorded before `turnStart` existed have no line; there is no backfill.
- **Wire.** The turn's last activity row carries `activity.files: {count, items}`, newest first, at most 100 items (`MaxTurnFiles`). It is set in committed pages and live updates alike, so the update that ends the turn brings it. One index range read serves all turns of a page.
- **Access.** Only full-access requests carry it, like `/api/sessions/{id}/files`. External runtimes' own edit tools leave no file effects, so their turns have no line.
- `__meta.turnStart`, `__meta.created` and the derived `refs.created` are presentation records. They never enter a model request, and adding them doesn't rebuild the index.

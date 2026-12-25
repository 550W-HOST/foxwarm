# Unit: WebUI Chat Loaded Rows

Files: packages/webui/src/continuousHistory.ts, packages/webui/test/continuousHistory.test.mjs, packages/webui/test/chatLoadedRows.e2e.mjs
Secondary files: packages/webui/src/components/useChatConversationSync.ts, packages/webui/src/components/Chat.tsx, packages/webui/src/useConversationTurns.ts

History responsibility within [WebUI Chat](./webui-chat.md).

## Loaded rows

[2026-12-25] Conversation keeps about 400 rows of a Session in memory: the 200-row source window plus one page on each side. Every streamed piece and every rebuild reads all of them, so without a bound a long read upward slowed the page. Rows past an end are read again when the reader gets there; `hasEarlier` and `hasLater` say so. `continuousHistory.ts` owns the rules for both kinds of Session:

- `pageChatHistory` adds a page and drops rows from the other end, never the messages in view and their 500px buffer (`ReaderRange`). A folded run of tools can span more rows than the bound, so the loaded part can be longer around it. The same holds for the rows [mounted while the reader scrolls down](./webui-chat-viewport.md#who-writes-the-scroll-position), until the next page after a pause, or the next message once the reader follows the end.
- The next page is asked for three screens before the loaded rows end (at least 500px), in either direction, and only after the reader scrolls that way: one page per scroll input, none on opening. Safari's momentum covers 500px in under a tenth of a second and then waits at the edge, losing the rest of the swipe. The rows mounted around the view keep their 500px buffer. A page of folded work can be only 100 to 200px high. Beyond 500px from the edge, one scroll asks for at most two pages in a row that leave the edge within three screens; after that the 500px apply until the reader pauses or the edge is far again.
- `extendArchiveHistory` adds live commits to an ordinary Session. A reader following the end drops the oldest page. Any other reader gets new rows up to the bound, then pages to the rest.
- Following is that of the Conversation reader. While Detailed or Grouped shows, its saved position decides, so new messages there don't drop the rows it returns to.
- Reaching the end goes back to the newest 200 rows, or to as many as fill the view and its 500px buffer when folded work needs more (`readTailRowCount`, measured once on reaching it). `Following` carries that number, so new commits don't drop them either. Opening, or returning from rows that no longer reach the end, starts with the latest page alone.
- After a reconnect, a reader away from the end keeps its rows. A reader following the end asks for the missed ones, and for the latest page instead when they are more than one page and it still follows once that page is here.
- Returning to the end drops an earlier page still on its way, which would push the end out again. While the latest page loads for the bottom button, the reader counts as following.
- A page that fails or is dropped releases the commits held for it, so they join the loaded rows.
- What needs more than the loaded rows doesn't take them from here: jumps load the pages around an unloaded message, Find over the whole Session asks the server, and the turn scrollbar has its own index. That index rereads its tail page every 100 messages, and after the next 100 when that fails. Earlier turns stay unless the new page doesn't reach back to them (`mergeTurnPages`); then they load again on request.

`chatLoadedRows.e2e.mjs` reads far up and back with commits and a reconnect in between, follows a long run, jumps to dropped rows, and holds, fails or overtakes pages at each of these points.

## Windowed ACP history

`windowedHistory` selects one seq-paged transcript in all three views. Bootstrap accepts the recent tail and never requests its active prefix. Reconnect checks `latestMessageSeq` and the semantic rewrite version; missing rows beyond one page need only a fresh tail. A rewrite replaces membership, aborts old reads and invalidates turn previews. Rolling the server's active start alone leaves the reader and stream intact.

`pageChatHistory` and `extendChatHistory` bound the display cache ([loaded rows](#loaded-rows)). The independently reconciled live tail retains 200 rows and outstanding sends. A detached reader keeps the same rows while the tail advances. Both paging directions, around-seq navigation and return to latest use [continuous reads](./dotnet-webui-history-list.md); the latest allocated seq can exceed the last visible seq after deletion. `mainHostAcpHistory.e2e.mjs` exercises an old Session, all three views, search jumps, restart and deletion.

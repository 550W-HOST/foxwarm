# Unit: WebUI archived Sessions

Files: packages/webui/src/sessionArchive.ts, packages/webui/src/components/ArchivedSessionBar.tsx, packages/webui/src/components/SessionSelection.tsx, packages/webui/test/mainHostArchivedSessions.e2e.mjs, packages/webui/test/mainHostSessionSelection.e2e.mjs
Secondary files: packages/webui/src/components/SystemView.tsx, packages/webui/src/components/SystemSessions.tsx, packages/webui/src/components/Chat.tsx, dotnet/Foxwarm/Sessions/SessionListQueries.Summaries.cs, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.List.cs, dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Relations.cs, dotnet/Foxwarm/Sessions/Storage/SessionCatalogRules.cs

## Purpose

Finding archived Sessions again and taking them out of the archive. The Session list's row menu keeps its own Archive and Unarchive ([Session list](./webui-session-list.md)).

## Server list

`GET /api/session-list/archived?q&agent&limit&offset` returns `{ sessions, total }`: every archived Session wherever it sits in the tree, latest activity first, or best match first with `q` (the ranking of [Session search](./webui-global-search.md)). Members see their work scope. The bounded tree window can't answer this, because archived rows sort last and archived children sit under parents that may not be loaded.

`GET /api/session-list/architecture` carries `statusCounts: { all, archived }` for the requested Agent, or for every Agent, from catalog counts.

## Bulk change

`POST /api/session-list/archive { sessionIds, archived, includeDescendants }` changes 1 to 200 selected Sessions in one catalog transaction and returns `{ changedCount }`. The limit is on the selection: descendants that join through `includeDescendants` don't count towards it and have no limit of their own, as when archiving a single Session, so one change can archive more than 200. An unknown Session fails the whole request, and nothing changes. `includeDescendants` applies to archiving only, as for a single Session. `POST /api/session-list/archive/preview { sessionIds }` returns `{ descendants }`: how many unarchived descendants of any level that option would add, each once and without the selected Sessions. Like the single archive route, both are outside member and guest access. Running and waiting Sessions can be archived; the single route has no such check either.

## Behavior

- `useArchivedSessions` loads the list 50 rows at a time and rereads the shown window when the catalog changes. `useDetachedRelations` reads the parent and first children of an archived Session outside the tree window, so the inspector doesn't call it a root Session.
- Archived rows and the inspector offer Unarchive, which acts at once. Only that Session returns; its descendants keep their state.
- `ArchivedSessionBar` sits above an archived Session's conversation, so one opened from search results can be taken out of the archive there. Members see the bar without the button, because archiving isn't part of their access. Guests don't see it.
- In the Session list's row menu Archive and Unarchive are always clickable, on desktop and phone. Opening the menu asks nothing about descendants, and list updates leave the item unchanged. Clicking Archive calls `previewArchive` once for that Session: with no unarchived descendants it archives at once, otherwise the confirmation dialog shows that count with the descendants option off at first. A failed preview shows the existing archive error message and archives nothing. Rapid repeated clicks send one preview and one archive request.

## Design decisions

### D-webui-session-archive

[User decision, 2026-12-24] The Sessions page has an **Archived** status filter that lists every archived Session and can take each out of the archive. Numbers in the filter menus are totals for the chosen Agent, so All and All agents agree. Choices without a server total show no number: the header already counts running, waiting and queued Sessions, and the Node and model filters work on loaded rows. The footer says how many rows are loaded.

### D-webui-session-bulk-archive

[User decision, 2026-12-24] The Sessions list can select several Sessions and archive or unarchive them together. Bulk delete and bulk move are left out, and so is Undo: the Archived filter finds the Sessions again.

- **Select** is in the toolbar; on a phone it is a button in the page header, and a long press on a row also starts with that row. While selecting, a row toggles instead of opening, Shift extends from the last picked row, and details that are open stay. Members don't get it.
- Only shown rows can be selected. A row that the filters or search hide leaves the selection, and rows loaded later start unselected, so the number always matches what is on screen.
- Each action carries the number of rows it applies to and is off without any, or above 200. Archiving asks only when unarchived descendants exist, with the option off at first. Unarchiving acts at once. While the server counts descendants, changing the selection or ending the mode drops that archive: nothing is archived and no question appears.
- The result stays in the bar and the selection clears; a failure keeps the selection and shows its reason. Done, Escape, Timeline and leaving the page end the mode.

## Tests

`mainHostSessionSelection.e2e.mjs` covers the bulk routes, selection, both actions and a failure on a desktop, and the long press on a phone.

`mainHostArchivedSessions.e2e.mjs` covers the route, the filter, its counts, Unarchive from a row and from an opened Session on a desktop and a phone, and the row menu's Archive: it is clickable with no query at open, stays available through list updates, archives directly without descendants, shows the preview count in the confirmation, reports a failed preview without archiving, and archives once on repeated clicks. The catalog contract tests check the archived count on both stores.

# Unit: session-new-results

Files: dotnet/Foxwarm/Sessions/SessionSeen.cs, dotnet/Foxwarm/Sessions/Turns/SessionTurnResult.cs, packages/webui/src/sessionSeen.ts
Secondary files: dotnet/Foxwarm/Channels/WebUi/WebUIChannel.List.cs, dotnet/Foxwarm/Channels/WebUi/WebUiRealtime.cs, packages/webui/src/components/SessionRowContent.tsx, packages/webui/src/components/CollapsedSidebar.tsx

## Purpose

The Session list's **New result** mark: a Session finished something for the user while its conversation was out of sight. The server keeps what each viewer has seen, so seeing a result on one device clears the mark on the others.

## Function Index

| Function | Kind | Description |
|----------|------|-------------|
| `SessionTurnResult.IsNew(state, inputs)` | helper | Whether a normally finished turn left the user a new result |
| `SessionSeen` | class | What each viewer has seen; `Read`, `Mark`, `Rename`, `Forget`, and `Changed` for the viewer's other pages |
| `hasNewResult(session, results)` | function | Whether a row shows the mark now |
| `useNewResults(sessions, { visibleSessionIds, onSeen })` | hook | Loads and follows the viewer's seen results, reports the ones on screen, returns the marked Session IDs |

## D-session-new-result

[2026-12-24, user decision] Replaces the browser-local unread dot of watched Sessions, and changes the earlier rule that a finished idle Session gets no mark of its own.

- **Result.** A turn that ends normally and whose last model message has text. Stopped, failed, suspended and waiting turns are none. Its end time is saved as `meta.lastResultAt` in the same save that releases the turn, copied to the catalog row and presented as `lastResultAt`. It needs no table change. Sessions from before the field have no result, so an upgrade marks nothing.
- **For whom.** A turn with input typed in the WebUI always counts, also when other input joined it. Without such input, a child Session's reply is for its parent and a channel turn's reply is read in the channel, so neither counts. A top-level turn started by a timer, Task, webhook or another Session counts. A background notice goes on with the input it followed. The classification is `TurnInitiator`'s; no second source record exists.
- **Seen.** The conversation is on screen in a visible page, as defined by the [visible Chats](./webui-session-idle-notifications.md#behavior); scrolling to the end is not needed. The page reports the result it saw once (`POST /api/session-list/seen` with `sessionId` and `resultAt`). The server ignores a time later than the Session's latest result, and a mark only moves forward, so repeated or late reports write nothing.
- **Viewer.** An account, a named access identity, or everyone signed in with the instance token together (`BrowserPrincipal.Viewer`). Guests have no Session list and no marks. A viewer's first read records `since`; earlier results are never new for them.
- **Storage.** The `session-seen` [state document](./storage-context.md#d-state-documents): `{version, viewers: {<viewer>: {since, seen: {<sessionId>: <result time>}}}}`. Renaming a Session moves its entries and deleting it drops them.
- **Delivery.** `GET /api/session-list/seen` on every realtime (re)connection, then `session-seen` events to the viewer's own connections. Rows get `lastResultAt` through the ordinary list projection.
- **One mark per row.** A question or approval, a failure, and work or a wait come before a new result, which shows once they are over; archived Sessions show none. In Normal rows a question or approval that waits for the user also replaces the waiting dot.
- **Look.** The accent dot in the unread dot's place, named "New result"; phone rows and Detailed excerpts also start with these words. No bold title, no reordering, no pinning, no count. The collapsed rail puts the dot at bottom-right.
- **Notifications are separate.** Notify when idle only sends browser notifications. A result seen on any device also closes this page's notification of that Session.

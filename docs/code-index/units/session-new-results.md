# Unit: session-new-results

Files: dotnet/Foxwarm/Sessions/SessionSeen.cs, dotnet/Foxwarm/Sessions/Turns/SessionTurnResult.cs, packages/webui/src/sessionSeen.ts
Secondary files: dotnet/Foxwarm/Channels/WebUi/WebUIChannel.List.cs, dotnet/Foxwarm/Channels/WebUi/WebUiRealtime.cs, packages/webui/src/components/SessionRowContent.tsx, packages/webui/src/components/CollapsedSidebar.tsx

## Purpose

The Session list's **New result** mark: a Session finished something for the user while its conversation was out of sight. The server keeps what each viewer has seen, so seeing a result on one device clears the mark on the others.

## Function Index

| Function | Kind | Description |
|----------|------|-------------|
| `SessionTurnResult.IsNew(state, inputs)` | helper | Whether a normally finished turn left the user a new result |
| `SessionTurnResult.Viewers(inputs)` | helper | Distinct authenticated WebUI senders for [completion push](./webui-session-idle-notifications.md#delivery); `Remember` and `Finish` keep their place across waits and child work in private Session metadata. Background results alone have no recipients. |
| `SessionTurnResult.SaysNothing` / `IsUnattended` / `QuietEndRow` | helpers | Whether a response has no text or call, whether a person's message is still unanswered, and the [quiet end](./shared-session-continuation.md#d-quiet-turn-end) record |
| `SessionSeen` | class | What each viewer has seen; `Read`, `Mark`, `Rename`, `Forget`, and `Changed` for the viewer's other pages |
| `hasNewResult(session, results)` | function | Whether a row shows the mark now |
| `useNewResults(sessions, { visibleSessionIds, onSeen })` | hook | Loads and follows the viewer's seen results, reports the ones on screen, returns the marked Session IDs |

## D-session-new-result

[2026-12-24, user decision] Replaces the browser-local unread dot of watched Sessions, and changes the earlier rule that a finished idle Session gets no mark of its own.

- **Result.** A turn that ends normally and whose last model message has text. Stopped, failed, suspended and waiting turns are none. `SessionTurnRunner` decides at the end of each turn, from the inputs of that turn: one busy period can run several turns, because held when-idle input opens a new one. External runtimes use the same loop. The time is kept as `meta.lastResultAt`, saved at the latest with the release, copied to the catalog row and presented as `lastResultAt`. It needs no table change. Sessions from before the field have no result, so an upgrade marks nothing.
- **For whom.** A turn with input typed in the WebUI always counts, also when other input joined it. A retained WebUI sender also counts when a child resumes after a wait. Without such input or retained work, a child Session's reply is for its parent and a channel turn's reply is read in the channel, so neither counts. A top-level turn started by a timer, Task, webhook or another Session counts. A background notice goes on with the input it followed. `TurnInitiator` classifies the inputs. The inputs are kept in memory: a turn continued after a restart is judged by the last input in its history, so user input that a later one joined is no longer seen.
- **Completion recipients.** A wait records the browser viewers in `meta.completionViewers` in the same authority save. A viewer who joins while waiting is added. The flag per viewer records whether a first reply has already been announced while work was outstanding. Follow-up turns with no new sender stay silent until the work finishes. A final turn (even without text), Stop, history clear or a move to another Agent removes the recipients. Neither the wait projection nor the model request includes this map.
- **Outstanding work.** Check direct children using their live projections or persisted activity, without loading them. A waiting child counts; an optional open question alone does not. A child reporting in the current turn can still be finishing, so ignore its activity unless it is waiting. Also count this Session's own commands in the Main server's running-command list, excluding completions consumed by this turn. Input provenance comes from committed queue items and expires with the turn. No Node query or descendant traversal is needed.
- **Seen.** The conversation is on screen in a visible page, as defined by the [visible Chats](./webui-session-idle-notifications.md#behavior); scrolling to the end is not needed. The page reports the result it saw once (`POST /api/session-list/seen` with `sessionId` and `resultAt`). The server ignores a time later than the Session's latest result, and a mark only moves forward, so repeated or late reports write nothing. The page treats a reported result as seen at once, but keeps it apart until the server accepted it; after a failure it repeats the report every 15 seconds and on reconnection. A failed save on the server leaves the old mark, so the repeated report counts.
- **Viewer.** An account, a named access identity, or everyone signed in with the instance token together (`BrowserPrincipal.Viewer`). Guests have no Session list and no marks. A viewer's first read records `since`; earlier results are never new for them.
- **Storage.** The `session-seen` [state document](./storage-context.md#d-state-documents): `{version, viewers: {<viewer>: {since, seen: {<sessionId>: <result time>}}}}`. Renaming a Session moves its entries and deleting it drops them; neither fails when this document can't be saved. An open page needs no notice of a rename: it also looks up a row's aliases, which hold the former ID.
- **Reach.** A viewer reads and is sent only results of Sessions they can see now. A Session can move to an Agent out of their reach, or their access can be narrowed, after they saw it; its new ID must not show.
- **Delivery.** `GET /api/session-list/seen` on every realtime (re)connection, then `session-seen` events to the viewer's own connections. Rows get `lastResultAt` through the ordinary list projection.
- **One mark per row.** A question or approval, a failure, and work or a wait come before a new result, which shows once they are over; archived Sessions show none. In Normal rows a question or approval that waits for the user also replaces the waiting dot.
- **Look.** The accent dot in the unread dot's place, named "New result"; phone rows and Detailed excerpts also start with these words. No bold title, no reordering, no pinning, no count. The collapsed rail puts the dot at bottom-right.
- **Notifications are separate.** Notify when idle only sends browser notifications. A result seen on any device also closes this page's notification of that Session.

# Thread: Session sequence view

Shows recent activity of several Sessions side by side: each Session's input, assistant text and tool runs, and the deliveries between Sessions (messages, child creation, Task notifications) with their send and read times.

```text
Sender model message (committed, seq N) with tool calls
  -> SessionToolExecutor assigns deliverySeq from (N, call position, ToolScript subcall)
  -> SessionManager.SendAsync writes deliverySeq on the receiver wrapper
     and the sender records it in __meta.sessionMessages / subcall.sessionMessage
  -> Archive rows of both Sessions
  -> POST /api/session-sequence projects lanes, events and paired links on demand
  -> Management > Monitoring > Timeline pages newest first, renders minute-bucketed Session columns
     or a waterfall of model and tool calls, and appends live rows incrementally
```

## D-session-delivery-seq

[2026-11-02, user-approved format] Every inter-session delivery caused by a Session's model tool call carries a `deliverySeq` correlation ID derived from the sender's committed model message, so the sending call and the receiving message pair exactly.

- **Anchor:** the `seq` of the sender's committed model message that contains the delivering call. Turn hosts commit it before tool execution (`BeginBatch`); the later tool-result row does not exist yet when the receiver wrapper is committed, so it cannot be the anchor.
- **Format:** `<seq>` for a batch with exactly one call that is not a script call; `<seq>.<k>` for the k-th call (1-based batch position) otherwise, including a single-call `run_script` batch; ToolScript subcalls append their 1-based subcall position, `<seq>.<k>.<n>`. Position numbering is deterministic and restart-safe; no in-memory counter exists.
- **No model call:** a ToolScript slice without an anchoring model call (for example a timer-started run) uses `ts:<runId>.<n>`, where `n` is the 1-based subcall position across the whole run, kept in the persisted run record (`subCallTotal`) so it survives restart and continues across slices. Anchored slices keep slice-local `n` because each slice has its own anchor. User/WebUI-originated Task notifications and self-sends carry no ID.
- **Claude Code runtime:** each external tool request commits its own single-call model row before execution, so the same rule yields `<seq>` reliably.
- **Identity** is always `(sourceSessionId, deliverySeq)`; forks copy seqs, so the ID alone is not unique. Re-executing an interrupted batch may deliver twice with the same ID; the view shows both.
- **Placement:** an extra `deliverySeq` attribute on the receiver's `<foxwarm-message type="inter-agent">` and `type="task"` wrappers (after `sourceSessionId`), and a `deliverySeq` field in sender delivery evidence (`__meta.sessionMessages[]`, ToolScript `subcall.sessionMessage`). The model-visible change is that attribute only; trusted-wrapper parsing in the WebUI ignores unknown attributes.
- Covered sends: `send_to_session`, `create_child_session` initial message and Task assignment, and Task notifications caused by a Session's `task` call. The scope is an `AsyncLocal` set per attributed call and is applied only when the delivering source is the same Session.

## D-session-sequence-projection

[2026-11-02, revised 2026-11-03 for newest-first paging, user decision] `POST /api/session-sequence` is a read-only, on-demand projection; there is no derived table, index or persistent store. Measurements on a synthetic 21-day Archive with 2,000 long-lived idle Sessions did not require one (see the projection unit).

- **Pages, newest first:** a request without `after` returns one page of rows older than the `before` cursor (the newest page when absent), merged across all visible Sessions in `(timestamp, sessionId, seq)` order. After `limit` rows (default 400, max 2000) the page completes its oldest minute, so a minute bucket is never split; the response carries `range` `{from, to}`, `next` (`{at}` at the minute boundary) and `hasMore`. Only a single minute holding more than four times the limit is split, with a full `{at, sessionId, seq}` row cursor.
- **Candidates:** a Session takes part at scan position T when T lies within the span of its own Archive rows, [first own row, last own row]. The span is cached in Main memory per Session: the first row never changes, and the last row is re-read only when the catalog's last-message time, busy flag or message count changed. The catalog's last-message time alone is not the upper bound, because it marks input and a turn's later rows can follow it by hours. Sessions join the k-way merge when the scan reaches their last row; a Session already open at the cursor starts from a binary search on `seq` (timestamps are monotonic per Session).
- **Events:** `llm` (with bounded assistant text preview and `phase`; text rows without request timing are included) and `tool` (name, argument preview, status/error) items from each Session's own Archive rows only (fork lineage is not expanded). SQLite `json_extract` returns only small fields and bounded previews; tool outputs never leave the database. Details are read through the existing exact history routes when the user opens a Session.
- **Model and usage:** an `llm` event carries `modelId` and `usage` (`cachedTokens`, `inputTokens`, `outputTokens`, `cost`) as the message recorded them. Parts that weren't recorded are absent, never zero. Text committed while its request goes on is marked `partial`; the row that completes the request has its usage. A row without request timing still becomes an event when it has text or usage.
- **Pairing:** exact by `(sourceSessionId, deliverySeq)`; older rows without an ID pair by source, target, wrapper send time (second resolution, ±3 s) and body prefix and are marked `pairing: "inferred"`. Wrapper `time` is the send time, the receiving row timestamp is the read time; a send whose read half is not in the response is `state: "queued"` (receiver visible; newer pages load first, so it has not been read) or `"unread"`. A read half whose sending row lies before the page is marked `pending: "older"`; both halves share one link key, so the client completes the link when that page loads.
- **Live append:** `after` (Session ID to last seen `seq`) with `since` returns rows after each cursor plus Sessions without a cursor that have rows at or after `since`; responses return `cursors`. Running work comes from catalog runtime state, not Archive.
- **Authorization:** administrators see everything. A scoped WebUI identity only gets lanes in its `access.identities.<id>.surfaces.webui.sessions` scope; any other endpoint becomes an opaque `external:<hmac>` peer without name, agent or content, and Task titles are omitted. The route is admitted for scoped identities in `WebUiAccess` and rechecks the binding after projection.

## D-session-sequence-view

[2026-11-02, revised after the first review; scrolling and columns revised 2026-11-03, column distances 2026-12-22, by user decision] The Columns view of [Timeline](../units/webui-management.md) is a multi-column narrow timeline, not a sequence diagram: no proportional time scale and no lines between columns.

- **Columns:** one 300 px column per Session in parent/child tree order, with horizontal scrolling. Columns are dynamic: a Session's column appears when it has items within a quarter viewport of the visible rows and disappears when it has none within half a viewport ([2026-12-22, user decision] reduced from one and two viewports, which kept empty columns too long; the difference prevents flicker at the edge). Width changes animate, and the first column in view keeps its horizontal position when others are inserted or removed. When the Timeline is opened from a Session, that Session is pinned as the first column and never removed. The header shows the name and the current state (running / waiting / idle). There are no separate input lanes. Input from you appears in the receiving column as a one-line user bubble; channel, timer and other input appears as a compact system tag.
- **Items** reuse Chat primitives, without embedding a ChatTimeline:
  - Assistant text is a three-line preview. Commentary is muted, using the Conversation phase rule: an explicit phase wins, otherwise text in a request with tool calls is commentary.
  - Consecutive tool runs in a cell collapse into the counted tool-group summary (failures counted separately) and expand to tags with argument previews.
  - Running work shows a pulsing tag from runtime state.
  - Deliveries use the To/From session-message card with a three-line preview in both the sender's and the receiver's column. Task events use the same card with a caption. A child creation merges with its initial message or Task assignment into one "New session" card on both sides, which keeps that delivery's pairing and open-at-message target; a creation without a message stays a plain "New session" card. A tool call shown as a card is not repeated as a tag.
- **Rows:** fixed one-minute local-time buckets. Empty buckets are omitted, so idle time disappears. Each row begins with the quiet centered Chat time separator, and the row height is the tallest cell. Rows are virtualized (the viewport plus one viewport above and below); unmeasured rows use an estimate.
- **Scrolling:** the Timeline opens at the newest activity and follows new items only while the user stays at the bottom, using the Chat follow-intent rule (wheel, keys, touch or scrollbar drag away from the bottom leave it; returning to the bottom rejoins). Older pages load as the top comes near, keeping the first visible row at the same screen position; the next load is decided from that kept position, so one approach to the top loads one page. With several pages that add nothing to show (for example under Connected), automatic loading pauses behind a "Load earlier activity" button. Distant older pages are dropped once the user returns to the newest activity. There are no time-window presets.
- **Correlation** needs no lines. Hovering or focusing either half of a delivery highlights the other half (same link key, exact or inferred) and shows how long it waited before it was read. Unread deliveries say so. Clicking an item opens its Session positioned at that message.
- **Scope:** "All" or "Connected to <Session>" (the pinned Session plus Sessions that exchanged deliveries, creation or Tasks with it within the loaded range), with [scope selection and lifetime](../units/webui-management.md) shared across the two views. Live updates use the Session-list realtime subscription for loaded columns, Session-list change notices and a slow visible refresh, each scheduling one coalesced `after` request.

## D-session-waterfall-view

[2026-12-22, revised 2026-12-28 by user decision] Timeline opens in **Waterfall**, first in the compact Waterfall / Columns switch. An explicit browser choice takes precedence. Both views read the same pages and live updates.

- **The range is the time in view.** The horizontal axis is time; the user scrolls or drags along it, older pages load near its start, and the view follows the newest activity until the user moves away. The window zooms from 1 minute to 12 hours; All shows 5 minutes by default and remembers the last zoom. Only Sessions with activity in the window, and those calls, have rows. All / Connected works as in Columns; without a Session chosen, all Sessions take part.
- **Connected picks its own zoom** [2026-12-24, user decision; changes the fixed 5 minutes of 2026-12-22]: the smallest step that shows the latest stretch of work, at most 1 hour. A stretch goes back from the newest call until 15 minutes in which nothing ran; shorter idle time folds and takes no room. It adjusts only while the view follows the newest activity, and stops once the user zooms, for as long as the view stays on that Session. That zoom does not change the one All remembers.
- **Rows** nest by the real parent/child relation: a Session, its own model and tool calls in time order with ToolScript subcalls under their call, then its child Sessions in creation order. A model call shows the model's name first and the start of its text after it. A Session whose child is visible keeps its row. Only Session rows linger for 12% of a window after leaving it. Calls and groups disappear as soon as none of their bars is in view. Rows coming and going don't move the row under the pointer or keyboard, or else the first row in view.
- **Initial expansion:** show the Session tree. A parent opens with a collapsed summary of its own calls above its children. A leaf starts closed and opens directly to its calls. Closed rows report failures. Branch and call expansion are independent. With no children in view, the arrow toggles only the calls. The first visible child opens its parent unless the user closed the branch; manual choices survive scrolling, zooming, live updates and older pages.
- **Axis:** proportional, except that a long stretch in which nothing ran (a wait for approval included) is folded to a fixed hatched width that says how long it was.
- **Dense work:** at least four consecutive calls too short to read at the current zoom share one row that still draws each of them; it can be opened, and zooming in separates it. Failures, running calls and longer calls keep their own row. Grouping depends on the zoom only, so scrolling never regroups.
- **Approval waits** [2026-12-24, user decision] have their own dashed bar, "Waiting for approval", before the call they held; the call's bar covers only its own time. A wait is no tool call: it is outside the counts, the running time and "slowest", never joins a group of short calls, and doesn't animate. Results recorded before `requestedAt` existed show no wait.
- **Totals** name the clock range in view, always in full and with dates when it isn't within today (a narrow column puts its end on a second line, a phone gives it a whole row), and count the calls visible in it, each as a whole. A sum with missing parts ends in "+" and says how many calls lack the value; a value nobody recorded stays blank; while calls run, the cost reads "so far". [2026-12-24, user decision] Connected adds the total cost and tokens the shown Sessions ever used, so the time in view reads as a part of it. Model calls and tool calls stay separate rows and separate counts.
- **Session rows:** expanded or collapsed, a Session shows the merged activity and combined cost of its visible subtree. The separate call summary covers only its own work. See [Waterfall](../units/webui-session-waterfall.md#behavior).
- **Figures** (duration and cost) never cover a bar: after it, else before it, else written on it, else at the end of the name cell. A bar crossing the window's edge keeps a visible stub.
- **Phones** put the name and figures above a full-width bar.
- Activating a row opens its Session at that message, as in Columns; a group opens in place.

## Owners and checks

- [Session sequence projection](../units/dotnet-session-sequence.md) owns `deliverySeq` assignment, the projection and the route.
- [Session sequence view](../units/webui-session-sequence.md) owns the Columns layout, paging and the shared data model; [Session waterfall](../units/webui-session-waterfall.md) owns the Waterfall.
- [Session communication presentation](./session-communication-presentation.md) owns the communication cards that read the same wrappers.

## Open questions

- Whether the waterfall should join a model request and the tool calls it made into one row. The user wants to see the separate rows in use first (2026-12-22).
- Whether the projection should later read Task store events (create/update/complete times) as separate events rather than only the notifications delivered to Sessions.
- Whether the user wants a dedicated workbench tab or a Session header entry in addition to the System Timeline.

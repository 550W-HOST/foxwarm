# Thread: WebUI Session navigation

## D-webui-prepared-session-navigation

[2026-10-17] Desktop Session selection prepares the selected target's bounded initial history before replacing the current Chat/preview. The previous pane stays visible and temporarily inert rather than being cleared into an empty Chat. Slow reads show a delayed compact Opening indicator; fast reads do not flash a loader. The target mounts with its initial messages and metadata already available, then follows normal reconciliation. Its short opacity settle is disabled by reduced motion.

Route hydration reacts to a changed route ID or a newly available target, not to workbench focus or title updates. An explicit activation can therefore publish its hash without the outgoing route temporarily selecting the previous Session again. Exact list lookups compare canonical ID sets, and global summary reads do not depend on focus-window callbacks; the existing bounded focus/path request and descendant projection remain owned by the list controller.

Only explicit target navigation is prepared. There is no all-Session prefetch or persistent/unbounded Chat cache. A new choice or ordinary route/pane navigation cancels the prior intent; late responses cannot change the selected target. Failed preparation falls back to the normal Chat loading/error path. Activating an already visible Chat (kept or preview) and mobile navigation skip preparation. A search hit can reveal a message immediately in a visible preview; staging another bootstrap there could publish the old Chat hash after a newer navigation.

The handoff holds at most two entries for 30 seconds and bounds each parsed response. Active bootstrap reads retain the existing 100-message tail. For a known [ACP Session](../units/webui-chat-loaded-rows.md#windowed-acp-history), that tail is also the display handoff. Chat fetches an earlier saved anchor after registration. For native Sessions, Continuous mode separately prepares the latest 100 original Archive records, or at most one bounded page on either side of the saved canonical anchor. Active context never substitutes for original Archive rows. The mounted synchronization owner retains normal realtime version/frontier checks and performs one bounded Archive catch-up after subscription, including when the prepared active snapshot already matches live state. Prepared Archive rows are only a first-paint seed: catch-up reads later records from the loaded tail, merges concurrent live commits, and leaves any remaining newer pages for explicit paging rather than reloading or draining the Archive.

Preview IDs, draft lifetime, scroll restoration, permission checks, semantic unmounting, tab ancestry and Code/Terminal resource ownership are unchanged. This is a render handoff, not a second runtime subscriber or a backend execution trigger.

## Owners and checks

- [Navigation handoff](../units/webui-session-navigation.md) owns the bounded transient data.
- [App](../units/webui-app.md), [Chat synchronization](../units/webui-chat.md) and [content hosts](../units/webui-workbench-content.md) stage, seed and present one navigation intent.
- Wait for the target Chat before acting: while its navigation is prepared, a page-wide trigger or shared history text can still belong to the outgoing inert Chat.
- Actual built-App regressions stall history, require the old body to remain inert/visible, sample animation frames for a populated target, verify one bootstrap read, and prove the last click wins even if an abandoned server response ignores cancellation.

The built-App request-budget regression switches between kept Sessions, checks one focus query per choice and no order-only exact or summary refetch, and verifies live row/tab/status updates plus coalesced invalidation. A rapid preview-switch case releases older root and exact responses last and checks that only the current focus and metadata survive.

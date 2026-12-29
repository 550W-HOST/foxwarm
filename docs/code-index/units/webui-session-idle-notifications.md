# Unit: webui-session-idle-notifications

Files: packages/webui/src/sessionIdleNotifications.ts, packages/webui/src/sessionIdleAttention.ts, packages/webui/public/sw.js, packages/webui/public/push/worker.js
Secondary files: packages/webui/src/components/SessionListCore.tsx, packages/webui/src/App.tsx

## Purpose

Browser-local Notify when idle for Sessions: when a watched Session's turn finishes, the page can show a browser notification. The Session row menu chooses the mode ([webui-session-list](./webui-session-list.md#d-webui-session-row-menu)). The list's mark for finished work is separate: [New result](./session-new-results.md#d-session-new-result).

## Function Index

| Function | Kind | Description |
|----------|------|-------------|
| `useSessionIdleNotifications(sessions)` (sessionIdleNotifications.ts) | hook | Owns browser-local idle-notification modes and observes accepted global session-list snapshots once per list-data root. |
| `SessionIdleNotificationTracker` (sessionIdleNotifications.ts) | helper | Tracks a session's observed busy cycle until its later canonical idle state. |
| `SessionIdleNotificationRegistry` (sessionIdleNotifications.ts) | helper | Retains the latest successfully created Notification handle by canonical session ID, closes a replaced same-session handle, and routes clicks through a root-provided Chat opener. |
| `selectVisibleSessionIds`, `isSessionOutOfSight` (sessionIdleAttention.ts) | helpers | Which Chats are actually on screen; deletion event for open notifications. |

## Behavior

- A Chat is on screen when it is rendered in a visible document: every active desktop split-pane Chat, the displayed phone pane (not the list covering it), and every active Foxwarm Chat editor group in Code. A notification of a Session on screen closes at once.
- Each live App or Code-sidebar root retains its own latest successfully created page Notification per canonical session. A later successful delivery is retained before the prior same-session handle is closed best-effort; failed delivery leaves the prior handle available, and unrelated sessions remain unaffected. Seeing the Session here or on another device, or its deletion, closes the handle. An OS/user close removes only that exact current handle.
- [Desktop](./desktop-notifications.md#d-desktop-notifications) presents these page notifications under the app's own identity. The same registry and click path select the conversation in the original window.
- Notifications name the Session by its display title (`sessionDisplayTitle`, [D-webui-session-display-title](./webui-session-list.md#d-webui-session-display-title)).

## Push devices

`Channels/WebUi/WebPush.cs` registers `POST /api/push/{operation}` behind the browser principal and cookie origin checks. `prepare` creates the installation VAPID key if needed and returns only the public key. `subscribe` binds each device to its viewer and credential stamp; `status` lists only that viewer's devices. `preferences` and `test` require the registering login; `remove` also lets the viewer retire another device. Guests have no viewer. `WebPushStore` protects the whole private document with the installation key ring and a distinct purpose. Hosted DEK rotation rewraps it in the same transaction as the other protected documents. `Secrets/EncryptedRecord.cs` shares the existing record format with the rotation code.

`WebPushSender` delegates VAPID and payload encryption to Lib.Net.Http.WebPush and reuses unexpired signed tokens per service origin and signing key. Only known provider HTTPS endpoints pass; even file mode uses a public-only `EgressHttp` handler without cookies, redirects, proxies or deployment exceptions. A missing or gone subscription is deleted. The optional contact is the configured HTTPS origin only when its DNS name resolves publicly. The sender drops provider bodies at the headers and caps a send at ten seconds. Tests return a safe error category and retained devices keep their latest failure. Only administrators can reset a document that fails decryption with the available instance key. Locked keys and transient store errors do not authorize a reset. Raw provider URLs, exceptions, payloads and response bodies stay out of diagnostics.

## Delivery

`WebPush.Alerts.cs` listens to `SessionManager.Alert` on the serving runtime. New questions and approvals signal after strict save; a normal [result](./session-new-results.md) names only its authenticated browser senders. There is no startup scan. A hosted producer admission and an owner use cover the short batch. After five seconds (up to thirty after a previous notification), dispatch rechecks the current owner, visibility, login, decision rights, pending status, result timestamp and the viewer's seen reports. Approval precedes question and then completion. Each device claims a batch in the fenced document before delivery; a crash may drop a notification. Targets expire after a day and each device keeps at most 64. The provider gets a two-minute TTL and a device-local opaque Session topic. A provider failure is never retried automatically.

Each dispatch revalidates the instance token, access identity or [account login](./hosted-accounts.md). The account lookup uses the existing locking membership function without renewing the login. Expired or revoked bindings are removed when encountered. A registration conflict distinguishes a full viewer device list from a subscription bound elsewhere.

`seen` records a displayed request for this viewer during the batch. `covered` checks whether a watched idle transition already has a completion candidate for this device. `resolve` checks the signed-in viewer and current Session access, then returns the current Session, visible topic and still-actionable request for a click. No notification performs a decision.

## Push worker

`HttpServer` serves the mount-relative `push/worker.js` and the retired `sw.js` without login or long-term caching so a browser can update either registration. The push worker shows a visible notification immediately, then focuses a matching top-level window on click or opens the mount root with an opaque target fragment. Its narrow `push/` scope never controls application documents. Neither worker handles fetches. Startup unregisters only the old root script at this mount and removes timestamped Foxwarm caches. The script also retires itself and those caches on update. Reload leaves other registrations and caches alone.

## Design Decisions

- [2026-07-24, updated 2026-09-21] `Notify on idle` is browser-local and is armed only after Notification API permission is granted. It fires only after an observed active busy phase (`requesting-model` or `running-tool`, with legacy `busy` fallback) returns to canonical/display `idle` with an effective queue length of zero. Effective queue length prefers `runtimeState.queueLength`, falls back to the legacy top-level `queueLength`, and assumes zero only when both fields are absent for compatibility. Queue-only canonical idle state neither arms nor fires a transition, regardless of positive queue count; suppressing that intermediate state also records it as the current baseline, so removing queued work without another active phase is not treated as a completion. An active-to-`waiting` change does not fire and remains armed until a zero-queue idle completion. Enabling while idle waits for a later busy cycle, while enabling during an active phase arms that current cycle. `once` removes itself after delivery and `always` rearms for later cycles. The row menu's `Notify when idle` submenu offers Off, Next time (`once`) and Always (`always`) as radio items, preserving mutual exclusion ([D-webui-session-row-menu](./webui-session-list.md#d-webui-session-row-menu)). A persistent Bell icon is outlined while disabled and active for either enabled mode. Baselines belong to the global list-data root rather than any `SessionListCore` presentation, avoiding duplicate notifications from component reuse without adding cross-tab coordination.
- [2026-08-12, updated 2026-12-24] Each live root retains the latest page `Notification` handle by canonical Session ID and closes it when the Session's Chat comes on screen, its result is seen on another device ([seen results](./session-new-results.md#d-session-new-result)), or the Session is deleted. A late close callback of a replaced handle cannot discard the new one. A click closes the handle, focuses the page best-effort and opens the canonical Chat (`openChatTab` in App, the nonce-bound `open-session` host action in Code). The former browser-local unread record (`foxwarm_session_idle_unread_v1`) is removed on load. Notifications are created by the page, not a service worker, so a fully closed page cannot receive a click.

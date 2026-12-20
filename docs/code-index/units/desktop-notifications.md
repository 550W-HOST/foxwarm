# Unit: Desktop notifications

Files: `dotnet/Foxwarm.Desktop/DesktopNotifications.cs`, `dotnet/Foxwarm.Desktop.Mac/DesktopNotifications.cs`
Secondary files: `dotnet/Foxwarm.Desktop/DesktopWebViews.cs`, `dotnet/Foxwarm.Desktop.Mac/DesktopFrame.cs`, `packages/webui/src/components/NotificationSettings.tsx`, `packages/webui/src/sessionIdleNotifications.ts`

## D-desktop-notifications

[2026-12-21] User decision: both Desktop apps present WebUI notifications as Foxwarm, with the application icon and no site address. The OS controls access. WebUI uses `Notification` as in a browser; it decides [which Sessions notify and how to open one](./webui-session-idle-notifications.md). The host brings the originating window forward on click, then delivers the click to the creating page. The page's `close()` withdraws that specific notification. A replacement document, closing a window or quitting withdraws its outstanding notifications. Hiding the main window keeps them live.

The host supplies `Notification.permission` and `requestPermission()` from OS state. Once an asynchronous permission update completes, `foxwarm-notification-permission` tells [Setup](./webui-setup-view.md) to re-read the property even if focus returned before the OS answered.

## Windows

[WebView2](./desktop-windows.md#d-desktop-permissions) owns the page objects. `DesktopNotifications` registers a per-user AppUserModelID with the Foxwarm name and `Foxwarm.png` for installed and portable copies. `ToastNotifier.Setting` supplies the profile permission before navigation and on window activation. The first query for a new ID can return `ERROR_NOT_FOUND` until the first toast creates the settings entry; that case uses Windows' enabled default.

`NotificationReceived` suppresses the WebView2 UI. For an in-scope page and matching `SenderOrigin`, the host shows the title and body as text in a Windows toast. It keeps the original `CoreWebView2Notification` per toast, reports display, click and dismissal, and handles `CloseRequested` by withdrawing the toast. A timed-out banner can still be clicked in Notification Center.

## macOS

[WKWebView](./desktop-macos.md#microphone-and-notifications) gets a document-start `Notification` adapter in framed windows. `DesktopFrame` registers a separate `foxwarmNotifications` handler with replies. The adapter covers every in-scope document and frame, including the Code workbench itself (in a window or tab), its same-origin webviews and the embedded WebUI. The handler checks the sending web view, top document, frame URL and security origin. It accepts only permission queries and requests, show (ID, title and body), submission status and close (ID). The adapter queries `UNUserNotificationCenter` on load, focus and visibility changes, requests authorization only on `requestPermission()` and signals Setup on permission changes.

`DesktopNotifications` is the notification center delegate. It requests banner presentation even while active. The adapter is an `EventTarget`: Code registers listeners and the WebUI assigns handler properties. The submission reply signals `show` once the OS accepts a request. The original show reply delivers click, close or submission error to the creating frame. A page close request withdraws only its own window's matching notification.

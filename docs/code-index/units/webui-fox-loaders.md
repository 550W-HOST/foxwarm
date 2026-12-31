# Unit: WebUI fox loaders

Files: packages/webui/src/updateReload.ts, packages/webui/src/components/FoxLoaders.tsx, packages/webui/src/components/FoxLoaders.css, packages/webui/src/components/FoxThinkingText.tsx, packages/webui/src/components/CopyWipe.tsx, packages/webui/src/components/foxDrawing.json, packages/webui/src/components/FoxLoaderPreview.tsx, packages/webui/src/boot.ts, packages/webui/src/boot.css, packages/webui/src/bootTypes.d.ts, packages/webui/build/bootHtml.ts, packages/webui/build/startupPreload.ts, packages/webui/src/bootPreload.ts, packages/webui/src/bootRoot.ts, packages/webui/test/startupPreload.e2e.mjs, packages/webui/test/bootStatus.e2e.mjs
Secondary files: packages/webui/src/index.css, packages/webui/tsconfig.json, packages/webui/index.html, packages/webui/vite.config.ts, packages/webui/src/main.tsx, packages/webui/src/App.tsx, packages/webui/src/components/ProcessingStatus.tsx

## Purpose

Theme-aware inline SVG loaders for HTML startup, lazy workbench views, and ordinary model thinking. Loader CSS is included by the application stylesheet, so standalone source fixtures can consume that built stylesheet without a separate component-CSS bundle. Illustrations use semantic theme colors: accent by default, warning for the inline waiting fox.

## Public symbols

- `useFoxPhrase`, `FoxThinkingText` — decorative thinking/exec caption pools (catalog keys `status.fox.*`, translated per language); the component adds a stable accessible label and the wipe for use outside the status row.
- `useCopyWipe`, `CopyWipe` — one line of copy whose changes wipe from left to right while its width follows, shared by the decorative captions and [every other text of the status row](./webui-runtime-status.md#status-text-changes).
- `FoxCub` — draw-in/sleeping fox illustration; the static form suppresses motion.
- `FoxSleeping` — static-line waiting fox with CSS breathing/sleep marks in the caller’s semantic foreground; no caption timer, reduced-motion safe.
- `FoxSpinner`, `FoxThinking`, `FoxPaneLoader` — spinner forms for small status rows and lazy view fallbacks. `.fw-fox-delayed-in` fades an inline loader in after 300ms (immediately under reduced motion), as the Session list's first load does.
- `markBootReady`, `BootReadySignal` — React adapters to the HTML-owned startup readiness gate.
- `FoxSplashScreen` — presentational screen for the independent Appearance demo, not a second startup lifecycle.
- `FoxLoaderPreview` — Appearance preview controls for replaying the illustration and inspecting loader sizes or a full-screen splash.
- `bootHtmlPlugin`, `renderBootHtml` — build/dev HTML transform; inline the SVG, loader/recovery CSS, and a bundled ordinary script before external module execution.
- `window.foxwarmBoot.ready/fail/update` — page-local readiness, failure, and build-update callbacks shared by the inline bootstrap and React entry/root boundary.

## Behavior

- Fox spinner highlights advance in 20 discrete steps per 1.4-second loop (about 14 visible updates per second), retaining the same SVG path and speed. Reduced motion keeps the highlight static. This does not cap page/compositor frame scheduling or establish measured power savings.
- The HTML owns a visible startup illustration before React or any external JavaScript, stylesheet, or font loads. The build hook reuses the same SVG geometry and loader CSS as the React illustrations; generated output is not a separately maintained palette or animation source.
- The inline script resolves colors through the real theme selection, built-in registry, and strict custom manifest validator. It projects canvas, accent, text, and filled-accent foreground only. The complete theme runtime still initializes before React and owns subsequent theme changes. No extra persisted palette cache or custom-manifest migration is introduced.
- Initial HTML stylesheet links load with non-applying media so they cannot block the inline screen’s first paint. The inline load handler enables each sheet without changing document/cascade order; content readiness waits for these actual sheets too. The app root remains hidden until that readiness gate completes, including in popup/embedded roots, avoiding an unstyled reveal. There is no general resource manager or timeout.
- Startup waits only for content/style readiness; there is no minimum display time. From readiness the screen is removed within 300ms (see [Startup exit](#startup-exit)). The inline controller retains the detached node for recovery after startup. `main.tsx` signals readiness only after authentication and the selected root's real mount; [2026-12-09] for the standalone administrator page `WebUiModeRoot` signals it instead, once the chosen app (workbench or [simple mode](./webui-simple-mode.md)) has committed and, while the mode choice is pending, the choice screen too, so a hidden splash still means the app, and its test hooks, are mounted; authentication failure also signals readiness so loading cannot obscure the sign-in recovery link. Entry execution or `window.load` is not readiness.
- Readiness is idempotent during a page load. Reduced motion skips the fast-forward and fade and disables SVG motion. The leaving screen becomes transparent, hidden, and pointer-inert before removal. Escape cannot dismiss startup.
- Strict popup/embedded target parsers are reused by the inline script. Valid leaf roots have no full-screen startup animation or exit delay, but initial resource failures still expose the recovery screen. Post-mount update/stale-resource notices are standalone top-level only.
- Before readiness, resource errors from module scripts, module-preloads, and stylesheets marked by the HTML transform display recovery. Uncaught execution errors are attributed by exact filename to those marked scripts and module-preloads; URL resolution preserves deployment prefixes and cross-origin asset hosting. Vite emits the entry static dependency preloads, so their execution exceptions are covered without a separate dependency registry. Scripts/styles injected after the build transform, including same-origin resources, do not own startup recovery. Filename-less errors (including opaque cross-origin classic-script exceptions) and exceptions attributed only to the HTML document remain browser diagnostics because their ownership is unknown. Browsers can report a primitive module throw, such as `throw null`, against the document rather than its module; explicit `foxwarmBoot.fail` and root callbacks remain source-independent. In development, the source entry is marked, but static source dependencies absent from the HTML are not globally attributed; explicit application failure callbacks still apply. The React root boundary covers uncaught root/lazy-render failures. Vite's `vite:preloadError` remains observed after startup. Before real content mounts it uses full-screen recovery; after `contentReady` the standalone top-level window uses a dismissible non-modal notice with the original error and Reload, preserving an already usable app or supported local fallback. If initial CSS is still pending, that notice waits for the same startup gate to complete rather than blocking readiness. Entry stylesheet failures and uncaught root render failures remain fatal full-screen errors, irrespective of a mounted root. These handlers preserve ordinary console/error propagation and do not prevent Vite's default throw.
- [2026-12-18] On a Foxwarm Cloud space (remembered in `foxwarm_cloud_space_v1` by the [sign-in page](./webui-login.md#d-login-presentation) or the running app) the loading screen shows "Opening your space…" under the fox and uses it as the splash label. The inline script marks the root before first paint so the line has its place, fills it when parsing ends (before the deferred app modules run), and lets it fade in after 300ms like other delayed loaders; error and notice states hide it. At readiness only the fox SVG is fast-forwarded, so on a quick start the line leaves with the screen before it appears. Other installations keep the bare fox. `bootStatus.e2e.mjs` covers both.
- Recovery text (title, description, Reload, Dismiss, Error details, the splash label, the Cloud status line and the reload confirmation) comes from the `boot` catalog area through `bootText`, which the inline script bundles without the app catalogs ([webui-i18n](./webui-i18n.md)).
- Recovery displays the original available error message as text, never HTML, with an explicit Reload button. Later resource notices can also be dismissed without changing application or local fallback state. There is no automatic reload, local-data reset, startup timeout, or global interpretation of ordinary fetch/API rejection as boot failure. Startup-only global error listeners are removed on readiness; the specific Vite module-load listener remains.
- Ordinary model requests without an eligible live caption retain the 24px fox/18px decorative caption, 5–7 second dwell and 450ms wipe with a smooth width. [2027-01-01, user decision] The decorative caption is at 60% opacity; its fox and every real text in its place (reasoning heading, tool summary, wait reason, state name) are opaque, so the two can be told apart. Live Chat captions, real tool identities, distinct runtime poses, waiting dependencies and structured error panels follow [runtime status](./webui-runtime-status.md); historical event poses are static. Queue metadata remains a separate muted footer. Reduced motion suppresses animation without dropping labels or controls.
- Appearance previews have no live Session operations. They consume the active theme accent; the presentational full-screen preview closes on click or Escape and returns focus to its Full screen control. Its keyboard listener exists only while that manual preview is open; it cannot dismiss the real startup splash or drive the application boot gate.

Fatal bootstrap recovery uses a compact 88px fox, centered heading/action row, and a collapsed native Error details disclosure. Diagnostics retain exact `textContent` in a bounded wrapping scroller instead of sharing the Reload row. Normal loading artwork and readiness/error/notice lifecycles are unchanged; touch targets and short-viewport overflow remain usable without application assets. Safe centering falls back to the padded top when the complete recovery group exceeds the available viewport height, rather than hiding its leading controls.

## Startup exit

**Decision (user, 2026-11-24): once the WebUI has actually loaded, the startup animation speeds up, and from load completion to the animation being completely gone takes at most 300ms.** Readiness is the existing gate above (`markReady` with content and styles ready). The previous 1500ms minimum hold and 480ms fade are gone.

- At readiness, `boot.ts` collects the screen's unfinished finite animations (the staggered stroke draw-in and the nose fade; the infinite dozing loops are excluded). If any remain, all of them get one shared playback rate so the last one ends within 140ms: the drawing visibly completes in its normal order and easing instead of being cut off. At that point any animation still short of its end is finished, the screen enters `leaving`, and it fades for 120ms before removal. Removal is therefore scheduled at most 260ms after readiness, which leaves room for timer slack within the 300ms budget. A drawing that already finished only fades.
- The fade duration is set inline on the startup screen. The shared `.fw-fox-splash` 480ms transition remains for the Appearance `FoxSplashScreen`/`FoxLoaderPreview` demo, which keeps its full animation.
- Both the leave and the removal timers are scheduled from readiness, so a late leave timer does not also delay removal. The screen is pointer-inert from `leaving` and absent from the DOM at removal.
- Failure during the exit cancels both timers and shows recovery as before. A build update or post-mount resource failure that arrives during the exit still waits for removal and then appears as the live notice.

## Startup preload

**Decision (user, 2026-12-13): a cold load fetches the startup chain's lazy chunks with the entry instead of one after another.** Before, the entry, the language catalog, `/api/auth/session`, the mode root and the workbench each waited for the previous step, about six dependent round trips before App and Chat began downloading.

- `startupPreloadPlugin` runs at build time, after the boot transform. It computes three chunk lists, each minus what the entry already loads:
  - the catalog chunks per language;
  - the static closure of `WebUiModeRoot`;
  - the rest of the closure of `App` (Chat and its direct dependencies).
  
  It inlines `bootPreload.ts` with those lists, bundled with esbuild, after the entry. The build emits no static links for them. Simple mode, the mode choice, Setup and the other lazy workbench views, charts, and the scoped-identity, popup and embedded roots stay on demand. The build fails if a listed startup module has no chunk.
- The catalog preload is unconditional: the language comes from `currentLocale` in `i18n/locale.ts`, the same rule `initializeLocale` uses. English is bundled and preloads nothing.
- The mode root and workbench preloads apply only to a standalone page. Popup and embedded URLs are told apart with the same strict parsers `main.tsx` uses.
- Simple mode and scoped identities are known only from the API, so the last standalone start's outcome is remembered in `localStorage` (`foxwarm_boot_root_v1`, `bootRoot.ts`):
  - `WebUiModeRoot` writes `workbench` or `simple` once it has resolved;
  - `main.tsx` writes `identity` for a scoped identity.
  
  A remembered `simple` preloads the mode root only; `identity` preloads neither. A first visit, or one without storage, preloads both. A wrong guess only costs or misses a preload.
- URLs use the configured relative base (`./assets/...`), so deployment prefixes work unchanged.
- The preloads are hints, not startup-owned resources: they lack `data-foxwarm-boot-resource`, so a failed preload doesn't show recovery by itself. A failure surfaces only when the app imports the module, through the same startup recovery as without preloading; this holds for the catalog too.
- With per-request bandwidth sharing, the entry chunk now finishes later because the preloaded chunks share the link. The chain after it is three round trips shorter, so content still appears earlier.

## Verification

`startupPreload.e2e.mjs` checks that the inline step in the built `index.html` lists exactly the chunks that the mode root, the workbench and the catalogs import statically beyond the entry's own, read from the emitted code because the bundler regroups and renames shared chunks. In Chromium it checks under a deployment prefix:

- the catalog preload follows the browser language and the stored choice;
- popup and embedded URLs and a remembered simple-mode or identity start emit no workbench preload.

The [WebUI build](./webui-app.md#build-and-browser-fixtures) runs both HTML transforms before this fixture serves the generated files.

## Update and stale-frontend recovery

- The inline bootstrap owns one dismissible live notice for both changed deployment assets and post-mount lazy-resource failures. A detected build adds the update title to that same notice; resource diagnostics remain available. Dismiss hides both current causes and remembers the dismissed build for this page. A different build can notify again. Returning to the running build clears the build cause without suppressing an unresolved resource failure. Initial fatal failures retain full-screen recovery; no live banner appears in popup/embedded leaf roots or other iframes.
- Every recovery Reload uses `requestUpdateReload`: dispatch the cancelable `foxwarm-before-update-reload` preparation event in the page and its same-origin descendant frames, stop if a composer blocks, then ask for confirmation when content has mounted and use normal `location.reload`. There is no automatic navigation or bypass of browser `beforeunload` protections for other editors. The composer preparation contract is in [webui-chat-composer](./webui-chat-composer.md). A blocked action leaves the page and notice usable with a short recovery instruction.
- Build polling belongs to [webui-app](./webui-app.md). `buildUpdate.test.mjs` covers build-entry detection and notice state.

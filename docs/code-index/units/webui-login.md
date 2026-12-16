# Unit: WebUI token sign-in

Files: packages/webui/src/login.html, packages/webui/src/login.css, packages/webui/src/login.ts, packages/webui/src/loginText.ts, packages/webui/src/browserAuth.ts, packages/webui/src/accountLogin.ts, packages/webui/build/loginHtml.ts, packages/webui/build/foxArt.ts, packages/webui/public/login.html, packages/webui/test/login.e2e.mjs
Secondary files: packages/webui/vite.config.ts, packages/webui/src/components/foxDrawing.json, packages/webui/src/components/FoxLoaders.css, packages/webui/src/theme/runtime.ts

## Purpose

Responsive, independent token entry before the authenticated application. The existing public file and POST authentication endpoint remain the backend integration surface. Login does not mount the application, request protected assets or enumerate Sessions. Legacy-cookie recovery uses the authenticated session endpoint to confirm a valid role before re-entry.

Main serves the login and signed-in WebUI documents with `Content-Security-Policy: frame-ancestors 'self'`. This includes their prefixed URLs and nested WebUI documents in the first-party same-origin Code workbench.

## Cookie origins

For cookie-authenticated administrator and scoped requests, the server checks browser origins on WebSocket upgrades and POST, PUT, PATCH and DELETE. Requests without `Origin` are allowed; a refused origin receives HTTP 403 before dispatch. Bearer clients, token sign-in, Node pairing and independent webhook and MCP authentication keep their own credential paths.

- On a multi-tenant replica the origin must have the public scheme and port, and the same hostname directory that routes traffic must assign its hostname to this tenant. The directory compares numeric tenant IDs; slug reuse cannot reauthorize an old runtime. A hostname reassignment affects new admissions after the directory processes its notification or refreshes within 30 seconds. Existing sockets stay with the tenant that authenticated their handshake. Mapped aliases work even through an internal HTTP listener. Legacy single-tenant hosting checks its public origin. Hosted checks apply to both HTTP and WebSockets, regardless of Fetch Metadata.
- In file mode a browser HTTP request may establish its origin with `Sec-Fetch-Site: same-origin`, the configured public URL, the request’s own origin or `X-Forwarded-Host`. Browser JavaScript cannot set Fetch Metadata; setting `X-Forwarded-Host` on a cross-origin fetch requires a preflight the application does not grant. A WebSocket client in a page cannot set custom headers.
- File-mode WebSockets enforce the configured public URL, request origin or forwarded public host when `url` is set. Without a public URL the server permits upgrades for compatibility with reverse proxies that rewrite Host; browsers can omit Fetch Metadata from the handshake. The first otherwise-mismatched cookie upgrade or refused HTTP mutation logs a `url` configuration hint, once per process across both paths.

## Symbols and generated output

- `renderLoginHtml` bundles `login.ts`, the real theme runtime/validator and built-in registry into the standalone document. It inlines canonical fox paths/loader CSS and view-specific CSS; no network-loaded script, stylesheet or font is required. `foxArt` (build/foxArt.ts) renders the fox artwork, spinner, favicon and provider marks for this page and the [account pages](./hosted-accounts.md#account-pages).
- `loginHtmlPlugin` atomically refreshes `public/login.html` before Vite copies public assets. The backend can read that checked-in generated file without invoking frontend tools at request time. Vite development middleware renders fresh source at `/login.html`.
- The independently served page bundles the two `login` catalogs and uses the browser-local locale before displaying the form. `mountLogin` owns form state, reveal/mask, bounded authentication, fragment handling and same-directory navigation. There is no application boot splash/minimum-delay gate on this page.
- `public/login.html` is generated output, not an authoring source. Edit `packages/webui/src/login.*` or shared theme/fox inputs and run the WebUI build. Output is deterministic and does not contain installation configuration or live credentials.

## D-login-cookie-ownership

**Browser/API compatibility constraint with explicitly retained ownership.** The login frontend owns the normal credential cookie; the backend verifies requests through existing authentication. This serves [deployment-relative WebUI access](../modules/webui.md#d-webui-dynamic-base-path). Replacing the host implementation does not authorize a second cookie writer or changed login route semantics.

[2026-11-06] The current browser cookie policy is SameSite=Lax with a rolling 365-day max-age (31,536,000 seconds), Secure only on HTTPS. This replaces the SameSite=Strict policy recorded on 2026-10-19. Lax admits external top-level safe navigation, including cold PWA entry, while excluding cross-site POST and embedded requests. Successful login writes the cookie after `POST ./api/auth` validation. Every authenticated app boot renews the existing script-readable cookie for another 365 days after a valid administrator or scoped WebUI response; renewal is not limited to legacy-cookie migration. Server token revocation remains authoritative.

Browser cookie scope follows the actual visible login directory, `location.pathname.replace(/[^/]+$/, '') || '/'`. The configured public URL is not the only valid entry: one instance supports direct root access and a reverse-proxy base path, including a proxy that strips its prefix. The validation endpoint returns JSON only: it does not create, renew or delete cookies, nor infer the pre-proxy path from public URL configuration, Referer or forwarding headers. This retains the browser-owned path decision from 2026-10-19.

Recovery never imports a localStorage token. An old Strict-cookie login landing checks `./api/auth/session` using same-origin cookies, migrates only after a valid admin/webui response, then re-enters once. Explicit login pages and hash-token links remain manual. The probe is bounded to five seconds, aborted on user input/submission/departure, and guarded by deployment-scoped sessionStorage against redirect loops; denied storage leaves the manual form usable. Failed/offline/invalid probes preserve credentials. Successful app boot clears the guard.

An existing same-name/domain/path HttpOnly cookie blocks script replacement. The .NET host retains valid old raw/derived cookie reads, but does not automatically migrate browser storage through backend path inference. The separate native Desktop cookie is owned by [host runtime](./desktop-windows.md#desktop-boundary), not this frontend flow.

## D-login-presentation

[2026-10-16, accounts 2026-12-13] Sign-in uses the existing animated fox and a restrained entry animation, a desktop illustration/form split and a stacked mobile layout. Where the tenant publishes [account sign-in](./hosted-accounts.md#tenant-http-api), "Continue with GitHub" and "Continue with Google" are the primary actions, and "Sign in with a token" below them opens the unchanged token form (already open for a `#token=` link or typed input). While a grant is exchanged the panel shows only "Signing in…" with the fox spinner; a refused grant shows one line above the provider buttons, which are the way to try again. The panel stays transparent for the method check (at most 3 seconds) so the layout doesn't jump. Without published methods (file mode, older deployments, failures) the page is the token form as before. The one-time access token after a setup token is exclusive: provider buttons, the token form and its opener stay hidden, also when the methods answer arrives later. The illustration has no orbit, halo or visible brand wordmark. Copy is limited to the field, one hint under it, the action and current state/error. The hint (user, 2026-11-26) says where the token comes from: "Use the sign-in link from the installer, or run `foxwarmctl link` on the Foxwarm computer." It is muted 12px text, referenced by the input's `aria-describedby` before the error. Existing browser theme selection, including independent light/dark families and validated imports, governs colors. Reduced motion renders static artwork and skips decorative transitions; no animation blocks form interaction. Touch controls remain at least 44px and inputs remain 16px; short screens scroll instead of clipping the form.

## Authentication behavior

[HTTP ingress](./host-runtime.md#stable-methods-and-callers) keeps instance and scoped sign-in in the shared pipeline. Through `IHttpAuthentication`, the [tenant host](./hosted-runtime.md#d-hosted-tenant-server) also supports [method discovery and grant exchange](./hosted-accounts.md#tenant-http-api). The same cookie ownership applies to the per-login token returned by the exchange.

`POST ./api/auth` remains relative to the deployment prefix and accepts administrator or restricted WebUI tokens without a new role selector. Pending state prevents duplicate submissions and keeps the input read-only. Invalid credentials, server errors, network failures and the 15-second timeout return to an editable form without persisting the attempted token or displaying response bodies. Errors clear when editing resumes.

On `<base>preview-enter`, sign-in and old-cookie recovery continue to that path and query (`signedInDestination`) so the visitor reaches the preview; see [Node previews](./webui-node-previews.md). The provider links carry that path as `return`.

**Account sign-in.** The page asks public `./api/auth/methods`; a valid answer (an http(s) `accountsUrl`, a tenant and at least one known provider) links each provider to `<accountsUrl>/signin?provider=…&tenant=…&host=<location.host>[&return=…]`. A `#grant=` fragment is removed from history first, then posted to `./api/auth {grant}` with the same 15-second bound. Success writes the returned `loginToken` exactly like token sign-in (cookie and `foxwarm_token` storage, [cookie ownership](#d-login-cookie-ownership)) and replaces the location with the returned path only when it is a same-origin path (starts with one `/`, no backslash), otherwise the WebUI root. 401 shows the expired-or-used message; other failures the ordinary ones.

**Sign-out.** Only an account login offers it (the session payload's `accountId`, kept by `accountLogin.ts`): the UI settings menu, the mobile tools menu and the simple-mode menu call `POST ./api/auth/signout`, then clear the cookie at the same path and the stored copy and open `login.html`. An unsaved [Models draft](./webui-setup-view.md#d-setup-save-feedback) asks before revocation so cancellation keeps the login usable. A refused or unreachable revocation keeps the browser signed in and says so (inline in the desktop and simple menus, a dismissible alert above the mobile Sessions list); 401 (already revoked) is forgotten locally. Instance and scoped tokens have no sign-out.

Successful authentication keeps the existing `foxwarm_token` cookie/local-storage keys under [the cookie ownership contract](#d-login-cookie-ownership). Local-storage denial does not prevent the cookie path from succeeding. Credentials remain masked by default and are cleared from the input after success. Legacy `#token=` links are consumed after handlers exist; the fragment is removed from history before submission, and malformed encoding leaves a usable form. Navigation replaces the current entry with the same directory root, with only a short decorative success fade (none under reduced motion). Page departure aborts an outstanding request.

## Design decisions

### D-http-auth-cookie-name

[2026-08-06] Authenticated browser requests use only the `foxwarm_token` cookie. Bearer-token authentication is unchanged. Removed predecessor cookie aliases are not accepted as compatibility inputs.

## Verification

`login.e2e.mjs` serves the generated page under a nested deployment prefix with synthetic credentials only. Its hosted cases publish methods and check the provider links (including the preview `return`), the collapsed token form, grant exchange and storage, same-origin return handling and the expired-grant message in both languages; [hostedAccounts.e2e.mjs](./hosted-accounts.md#webui-verification) runs the real flow. Native Chromium checks desktop/mobile/short/landscape geometry, exact canonical fox paths, theme restoration, zero protected-asset dependencies, mask/reveal, pending deduplication, successful cookie/storage persistence, invalid/network/server/timeout recovery, fragment handling, storage denial and reduced motion. External-navigation cases cover Strict-cookie recovery, Lax GET versus POST/iframe behavior, failed recovery, redirect-loop prevention and browser-process relaunch. Screenshot artifacts use empty fields or synthetic pending data.

`mainHostLoginCookies.e2e.mjs` verifies the unchanged generated page against one owned .NET configuration through direct-root and prefix-stripping proxy URLs: cookie scope/lifetime, validation-only responses, scoped authorization/revocation, renewal of both Strict and Lax cookies on authenticated boot, and the old HttpOnly replacement limitation.

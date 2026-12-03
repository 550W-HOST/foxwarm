# Unit: WebUI Node previews

Files: packages/webui/src/nodePreviews.ts, packages/webui/src/components/NodePortsDialog.tsx, packages/webui/src/PreviewEnterApp.tsx, packages/webui/test/nodePreviews.test.mjs, packages/webui/test/nodePorts.e2e.mjs, packages/webui/test/previewEnter.e2e.mjs
Secondary files: packages/webui/src/components/SystemNodes.tsx, packages/webui/src/useNodeDirectory.ts, packages/webui/src/main.tsx, packages/webui/src/config.ts, packages/webui/src/browserAuth.ts, packages/webui/src/login.ts

## Purpose

Browser side of private Node HTTP previews: a Node's port list in System › Nodes, opening a preview in a new window, and the tenant-origin `preview-enter` route that a preview host bounces a visitor without its preview cookie to. Preview content is never served from a WebUI origin; this unit only creates previews, requests single-use grants and navigates to them.

## Contracts

- **Availability.** `GET api/nodes` carries a top-level `previews` boolean (a preview domain is configured). A Node row offers Ports when previews are on and the Node is online, listed in the directory, protocol-compatible, and advertises the `port-tunnel` service; master doesn't advertise it (Main reaches its loopback directly) and qualifies when the directory lists it. `useNodeDirectory` publishes this as `previewSupport`.
- **Port list.** `GET api/nodes/{node}/ports` returns `{ports, previews, discoverySupported}`. Ports listening on both address families are one entry. With `discoverySupported: false` the dialog says the Node doesn't list its ports and keeps manual entry; manual entry accepts 1–65535 on every Node. The dialog also lists the Node's previews with Open and Delete (`DELETE api/previews/{id}`).
- **Opening.** The click handler opens the window synchronously (`window.open('', '_blank')`) so popup blockers accept it, clears its `opener`, then creates or reuses the preview (`POST api/previews {node, port}`), requests `POST api/previews/{id}/grant {path: "/"}` and replaces the window's location with the grant URL. A blocked popup makes no request. A failed request or a refused grant URL closes the window and shows an error in the dialog.
- **Grant URL acceptance.** A grant URL is followed only when it is http(s), has no credentials, its origin equals the preview's `url` origin, its path is `/__foxwarm/preview/enter` with a `grant` parameter, and (for `preview-enter`) its hostname equals the requested `host`.
- **`preview-enter` route.** `<deployment base>preview-enter?host=<preview hostname>&path=<local path>` is a document beside the WebUI root: Main serves `index.html` there to any valid WebUI credential and `login.html` without one. `config.ts` drops the `preview-enter` leaf from the API base and `browserAuthPath()` already yields the base directory, so assets, API calls and the sign-in cookie match the root. `main.tsx` mounts `PreviewEnterApp` for that path after `api/auth/session`. Sign-in on that path (including old-cookie recovery) continues to the same path and query instead of `./`.
- **Open-redirect refusal.** `host` must be one lowercase-normalised DNS hostname of at least two labels with no port, and `path` must start with exactly one `/`, contain no `\` or control characters and defaults to `/`. Anything else shows "This preview link isn’t valid." without a request. Otherwise the page calls `POST api/previews/grant {host, path}`; the server answers 404 for a host that isn't one of its previews. Only an accepted grant URL is navigated to, with `location.replace` because the grant is single-use.
- **Scoped identities.** A `webui` identity on `preview-enter` gets "You don’t have access to previews." with no grant request; the API refuses them independently. They never reach System › Nodes.

## Tests

- `nodePreviews.test.mjs`: query parsing and refusal cases, grant URL acceptance, Ports availability, port merging, error mapping, the `preview-enter` API base and sign-in continuation.
- `nodePorts.e2e.mjs`: `SystemNodes` with a mock API and a `*.preview.test` host mapping. Ports placement, discovered ports and previews, new-window open with a null opener, preview reuse, deletion, manual entry without discovery, a foreign grant origin, the preview limit and a blocked popup.
- `previewEnter.e2e.mjs`: the built WebUI under `/base/` with a mock Main. The signed-out bounce through the generated sign-in page to the preview path, direct entry, unknown host, scheme-relative/absolute/backslash paths, a host with a port, a foreign grant URL, retry after a failed grant, and a scoped identity.

# Unit: Node HTTP previews

Files: `dotnet/Foxwarm/Previews/PreviewDomain.cs`, `dotnet/Foxwarm/Previews/PreviewCatalog.cs`, `dotnet/Foxwarm/Previews/PreviewTickets.cs`, `dotnet/Foxwarm/Previews/PreviewService.cs`, `dotnet/Foxwarm/Previews/PreviewHttp.cs`, `dotnet/Foxwarm/Previews/PortTunnels.cs`, `dotnet/Foxwarm/Previews/PreviewTools.cs`, `dotnet/Foxwarm.NodeCore/NodePortTunnel.cs`, `dotnet/Foxwarm.NodePrimitives/PortTunnelProtocol.cs`, `dotnet/Foxwarm.NodePrimitives/LoopbackListeners.cs`, `dotnet/Foxwarm/Licenses/YARP-LICENSE.txt`, `dotnet/Foxwarm.Tests/Channels/NodePreviewTests.cs`, `dotnet/Foxwarm.Tests/Channels/NodePreviewTests.Isolation.cs`, `dotnet/Foxwarm.Tests/Channels/NodePreviewTests.Ctl.cs`, `dotnet/Foxwarm.Tests/Channels/PreviewDomainTests.cs`, `dotnet/Foxwarm.Tests/Tools/NodePortTunnelTests.cs`, `dotnet/Foxwarm.Tests/Tools/Fixtures/preview-upstream.py`, `dotnet/Foxwarm.Tests/Hosted/HostedNodePreviewTests.cs`
Secondary files: `dotnet/Foxwarm/HttpServer.cs`, `dotnet/Foxwarm/Hosted/Runtimes/TenantReplica.cs`, `dotnet/Foxwarm/Hosted/Runtimes/TenantServer.cs`, `dotnet/Foxwarm/Tools/ToolRegistry.cs`, `dotnet/Foxwarm/Tools/Ctl/CtlCommands.json`, `dotnet/Foxwarm.NodeCore/NodeClient.cs`, `dotnet/Foxwarm.CliNode/NodeStdioHost.cs`

## Purpose

A signed-in full-access WebUI user opens `https://<preview host>/…` and reaches an HTTP server listening on loopback inside a Node: HTTP/1.1, server-sent events and WebSocket upgrades. Provider sandbox Nodes in the hosted profile are served through any replica; master and resident Nodes are served the same way in file mode. The feature is off until a preview domain is configured.

## D-preview-origin-isolation

**A preview host is never an origin of the installation or tenant.** A request whose Host is under the preview domain is answered by the preview routes only (the enter route, the sign-in bounce and the proxy) and never reaches the WebUI, `/api`, Code, MCP, Node connections or static assets. A preview host never satisfies `TenantServer.OwnsHostname`, the cookie Origin check (`HttpServer.CookieOriginAllowedAsync`) or any other credentialed-origin check, even if a hostname row or a configured URL would otherwise match it.

Rationale: the WebUI credential `foxwarm_token` is a script-readable cookie, and preview content is arbitrary code from inside a Node. Same-origin or origin-trusted preview content could read the credential or make credentialed writes against the tenant API. Preview hosts are same-site with the tenant WebUI under one parent domain, so SameSite cookies alone don't separate them; the hostname namespace and the Origin checks do. The whole preview suffix is reserved, including unknown and malformed names (`PreviewDomain.Contains`). `HostnameDirectory` routes a reserved name only by its parsed slug and `TenantServer.OwnsHostname` refuses every reserved name, so a `tenant_hostnames` row under the suffix grants nothing. The configured WebUI URL can't lie under the preview domain (configuration validation).

On a preview host, cookie-authenticated WebSocket upgrades (HTTP/1.1 `Upgrade` or extended CONNECT) and all methods other than GET and HEAD need an `Origin` exactly equal to that preview's own origin; a missing Origin, `null`, a sibling preview or the WebUI origin is refused with 403. The comparison happens before the upstream Origin rewrite. Sibling previews are same-site, so this is what keeps one preview from driving another's state.

## Data path

- **`port-tunnel` v1** is a fixed Node service beside `vscode-fs`, `vscode-git` and `vscode-pty`, carried by the resident hub and the Provider service channel with their version checks (`NodeServiceReplies.FixedServices`, `ExecutableNodeProvider.ServiceNames`). Operations: `listening` (Linux `/proc/net/tcp{,6}`; LISTEN sockets on 127.0.0.1, ::1, mapped loopback or all addresses, with the owning process name where its descriptors are readable; other platforms answer `UnsupportedOperation`), and `open {streamId, port}` (no other argument; connects to 127.0.0.1, then ::1). Stream frames are one-way commands from Main (`data`, `ack`, `end`, `close`) and events from the Node (`data`, `ack`, `end`, `closed` with an optional structured error). Data is base64 of at most 64 KiB; each direction has a 256 KiB credit window that the receiver replenishes with `ack` after writing or draining a chunk. Exceeding the window or over-acknowledging closes the stream with `ProtocolError`. The Node bounds streams per connection (64), closes idle streams (30 minutes) and ends every stream with its connection. Stream commands are handled in arrival order on the receive loop.
- **Opt-in.** The .NET CLI Node advertises the service only when it also offers exec and no local approver intercepts tool calls; its `--stdio` mode lists it in the readiness line. A Provider Node offers it only if its descriptor declares it. Main never dials a Node that doesn't advertise it. The TypeScript CLI Node doesn't implement it.
- **Main's own listeners.** Master previews connect to Main's loopback directly, never to a port this Main process listens on (public, health, mesh, operator, any other): refused at creation and again at each connect. A runtime without master has no master previews. The Node side likewise refuses its own listeners.
- **Main side.** `PortTunnels` exposes a stream as a duplex `Stream`: reads drain bounded chunks and acknowledge them; writes wait for credit. Stream commands are sent without the caller's cancellation, because an interrupted write would end a Provider channel generation with every terminal and stream on it. Events from another transport generation are ignored; the end of a generation aborts its streams. The installation-wide stream limit is `previewStreams`; idle streams close after `previewIdleSeconds`.
- **Proxy.** `PreviewHttp` forwards with YARP through an `HttpMessageInvoker` whose `ConnectCallback` opens one tunnel stream per upstream connection, keyed by the preview (never the port alone), at most 16 per preview. The HTTP reverse proxy is the tunnel's only consumer; nothing exposes a raw TCP stream.
- **Rewriting.** Upstream `Host` is `localhost:<port>`; `X-Forwarded-Host/Proto/For` carry the public view (incoming forwarding headers are dropped). An `Origin` equal to the preview origin becomes `http://localhost:<port>`. `Location` and `Content-Location` naming `localhost`, `127.0.0.1` or `[::1]` at the port become the preview origin. Every Foxwarm credential is removed before the rewrites, including the reserved [account login token](./hosted-accounts.md#tenant-http-api) format when accounts are enabled: the `foxwarm_token`, `foxwarm_preview` and `__Host-foxwarm_preview` cookies, and an `Authorization: Bearer` value this server accepts as a credential; other cookies and bearer values pass. Upstream `Set-Cookie` for those cookie names is dropped.

## Identity, persistence and hostnames

A preview is `{id, node, port, createdAt}` in the `previews` state document (`state/previews.json` in file mode, the tenant's PostgreSQL state document in hosted mode, carried by import). Creation is idempotent per (Node, port); deletion revokes the URL, its cookies and its open connections. `id` is 10 random characters of lowercase RFC 4648 base32. Hostnames: file mode `<id>.<previewDomain>`, hosted `<id>--<slug>.<previewDomain>`; a slug longer than 51 characters can't have previews (63-character DNS label). The scheme and port follow the WebUI's public origin.

`previewDomain` is a top-level app setting in file mode and a deployment path in hosted mode (`deployment.yaml`); changing it needs a restart. The hosted front recognises the suffix and routes by slug through `HostnameDirectory` without `tenant_hostnames` rows; the tenant runtime looks the ID up in its own document, and an unknown ID is 404.

## Authentication

- **Grant**: `POST /api/previews/{id}/grant {path}` or `POST /api/previews/grant {host, path}` returns `{url, preview}`. The URL is the preview host's `/__foxwarm/preview/enter?grant=…`: single-use, valid 60 seconds, held only by the runtime generation that issued it, and signed (HMAC-SHA256 under a key derived from the instance key in namespace `foxwarm/preview/v1`) over the preview ID, hostname, path, tenant and credential generation. `path` must start with exactly one `/` and contain no backslash or control character.
- **Cookie**: the enter route sets `__Host-foxwarm_preview` (https) or `foxwarm_preview` (http): host-only, `Path=/`, HttpOnly, SameSite=Lax, Secure under https, 8 hours, signed over the same identity minus the path. It then redirects (303) to the path. A credential rotation, a different instance key or deleting the preview invalidates it; in hosted mode a rotation also aborts open preview connections.
- **Cloud account login.** Both grant routes associate the nonce with the issuing tenant login's digest on the owner. The digest stays out of the URL. On entry the owner checks that login and its membership and issues a distinct, signed `account-cookie` carrying the digest. Each request through that cookie must pass the [tenant login check](./hosted-accounts.md#tenant-http-api), including on a new owner; an owner without account support refuses it. Preview traffic does not refresh the login's idle clock. Sign-out revokes that login's pending grants, cookies and active proxy connections. Member removal does the same for every login of that member. An open stream rechecks the idle deadline and closes when the login expires. Instance-token cookies keep their existing credential-generation lifetime; scoped identities cannot request grants.
- **Bounce**: without a valid cookie, a top-level GET navigation (`Sec-Fetch-Mode: navigate`, or `Accept: text/html` without fetch metadata) gets 302 to `<WebUI base>preview-enter?host=<host>&path=<path+query>`; any other request gets 401 with an empty body. Main serves the WebUI entry at `preview-enter` like `/` (to any valid credential, `login.html` without one); the WebUI renders it.

Tenant-origin API (normal WebUI authentication and its cookie Origin check; scoped identities get 403):

| Route | Result |
| --- | --- |
| `GET /api/previews` | `{previews: [{id, node, port, url}]}` |
| `GET /api/nodes/{node}/ports` | `{ports: [{port, family: "ipv4"\|"ipv6", processName?}], previews: [...], discoverySupported}` |
| `POST /api/previews {node, port}` | `{id, node, port, url}` |
| `DELETE /api/previews/{id}` | `{id, deleted: true}` |
| `POST /api/previews/grant {host, path}`, `POST /api/previews/{id}/grant {path}` | `{url, preview}` |

Errors are `{error, code}`: `InvalidArgument` 400, `PreviewNotFound` 404, `PortUnavailable` 403, `UnsupportedService` 501, `NodeUnavailable` 503/404, `limit` 429 with `limit: "previews"`. `GET /api/nodes` carries `previews: true` when the feature is configured.

## Agent commands and authorization

`ctl node ports [<node-id>]` and `ctl node preview <port> [--node-id <id>] [--remove]` call the Node tools `port_list` and `port_preview`, which Main runs for the target Node (master's own registered Node tools; listed among a remote Node's tools when it advertises `port-tunnel`). The bundled framework prompt mentions these commands only when a preview domain is configured. They are never natively declared. Authorization follows [tool authorization](./tool-authorization.md#node-preview-tools): they are Node tools of their target Node.

## Limits

Hosted tenant limits (`TenantLimits`): `previews` (32), `previewStreams` (32 concurrent tunnel streams), `previewIdleSeconds` (600). File mode applies 256, 256 and 600. Preview traffic is outside the tenant's API request-rate bucket (a dev server's page load alone exceeds its burst); it is bounded by the stream limit and the per-preview connection cap.

## Tests

- `NodePortTunnelTests`: open, data both ways, half-close and close; a slow reader holds the Node to one window; window and acknowledgement violations; no host argument, invalid ports, refused connections, the Node's own listeners; `listening` on Linux with process names and synthetic `/proc` parsing; idle close; per-connection stream bound and connection end.
- `NodePreviewTests`: master and a Provider Node relaying to the real CLI Node `--stdio`, through the real HTTP server: discovery, idempotent creation, bounce and 401, grant by host and by ID, credential stripping, Origin and Location rewriting, upstream `Set-Cookie` filtering, a 3 MB body, SSE, WebSocket, deletion. Isolation: the negative CSRF case (a cookie-authenticated write to the WebUI host with a preview Origin fails), a preview host serves no Foxwarm route with any credential, exact-Origin writes and upgrades (sibling preview, missing, `null`), single-use and host-bound grants, expiry and rotation with a controlled clock, Main's own port at creation and connect, a Node without the service, scoped identities. `ctl` commands and Node-tool authorization (an Agent confined to one Node, file-tool and `node` builtin grants, the global policy).
- `HostedNodePreviewTests` (PostgreSQL, real replica processes): every request through a non-owner front to a per-tenant Provider Node relaying to the CLI Node: routing without hostname rows, the PG document, bounce, grant and cookie, HTTP, SSE and WebSocket, exact-Origin upgrade, no tenant routes on a preview host, the negative CSRF case, deletion, and credential rotation revoking the cookie. A second case exercises both grant routes with account logins over the mesh: sign-out, member removal and idle expiry refuse cookies and close proxied WebSockets, while an independent instance cookie survives.
- `PreviewDomainTests`: hostname scheme, reservation and configuration validation.

## Open Questions

- Unconfirmed: whether one sign-in should cover all previews of a tenant (each host currently needs its own bounce), and the cookie lifetime.
- Unconfirmed: whether `listening` should report owning processes whose descriptors aren't readable.

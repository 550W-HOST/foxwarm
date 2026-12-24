# Module: Host and ingress

Process startup, environment/configuration capture, HTTP authentication, route composition, message routing, skills, and ASR.

## Boundaries

This module documents current .NET source behavior. Cross-module contracts belong to the linked threads; do not infer migration completion from the presence of a C# implementation.

## Units

- [Managed source Main entry](../units/source-main-entry.md)
- [Core delivery resources and public one-shot CLI](../units/core-delivery-cli.md)
- [Release packages, installers and package controls](../units/release-packages.md)
- [Desktop packages, installer and qualification](../units/desktop-packages.md)
- [Host startup, configuration, and HTTP ingress](../units/host-runtime.md)
- [Installation lock](../units/installation-lock.md): one Main process per data directory.
- [Hosted database access, schema and fencing](../units/hosted-database.md): the hosted build switch, the transaction helper, migrations and the tenant write fence.
- [Hosted runtime](../units/hosted-runtime.md): tenant lease, self-fencing, standby forwarding, health and the PostgreSQL storage context.
- [Hosted accounts](../units/hosted-accounts.md): GitHub and Google sign-in, approved signup, tenant membership and browser credentials.
- [Hosted connections](../units/hosted-connections.md): Cloudflare consent, one-time apex handoff, tenant grants and renewal.
- [Hosted operator](../units/hosted-operator.md): separate control-plane process, tenant provisioning, settings, placement observations and first-run credential exchange.
- [Hosted runtimes host](../units/hosted-runtimes-host.md): placement and eligibility at acquisition, and the replica that serves many tenants on one front.
- [Hosted timers and wake-ups](../units/hosted-channels-timers.md): release deadlines, scheduled cron handoff and autonomous grant recovery.
- [Tenant forwarding](../units/hosted-forwarding.md): public routing, the authenticated replica mesh and dispatch outcomes.
- [Hosted master host](../units/hosted-master-host.md): the one pinned operator tenant, its persistent Agent volume and full Main runtime.
- [Runtime capability profile](../units/hosted-capabilities.md): which Main-local features a runtime has, and the hosted runtime without a master Node.
- [Egress guard, tenant limits and tenant settings](../units/hosted-egress-limits.md): the outbound client factory and its profiles, the deployment `egress` rules, and the source rule; the tenant limits at their admission points and the tenant settings (journal switch and retention).
- [Hosted Archive and identity ledger](../units/hosted-archive.md): the Archive tables, the row insert of the authority commit, and the sequence projection.
- [Hosted configuration](../units/hosted-config.md): the deployment/tenant configuration split, tenant configuration documents, the tenant data key and instance credentials.
- [Hosted journal](../units/hosted-journal.md): the tenant's LLM journal and usage ledger, the text-redaction cache and journal retention.
- [Hosted blobs](../units/hosted-blobs.md): image and artifact blobs on S3 or PostgreSQL, the backend selection and streamed channel image sends.
- [Hosted Agent store](../units/hosted-agent-store.md): Agent files in PostgreSQL rows and blobs, the store's write half, path rules and limits.
- [Hosted Session authority](../units/hosted-session-authority.md): heads, immutable segments and envelope parts, the one-transaction commit with its Archive rows, and the segment policy.
- [Hosted import](../units/hosted-import.md): `foxwarm hosted import`, copying a stopped file installation into an `importing` tenant, verifying it and activating it.
- [Offline hosted export](../units/hosted-export.md): suspend and copy one tenant into a standalone file-mode installation.
- [Hosted packaging and failover drills](../units/hosted-packaging.md): the `hosted` image target, the Compose stack, the Helm chart, `hosted token` and `hosted health`, and the drills and measurements.
- [Skill resolution and runnable skills](../units/skills.md)
- [Packed and loose HTTP resources](../units/http-assets.md)
- [Windows Desktop host](../units/desktop-windows.md)
- [macOS Desktop host](../units/desktop-macos.md)
- [Desktop instances](../units/desktop-instances.md)
- [Desktop notifications](../units/desktop-notifications.md): OS permissions, presentation and callbacks in both hosts.
- [Main JSON and frontmatter serialization](../units/dotnet-serialization.md)
- [Shared access identities and scoped WebUI](../units/dotnet-access-identities.md)
- [ACP Agent WebSocket and editor bridge](../units/acp-agent.md)
- [Secret store, references and redaction](../units/dotnet-secrets.md)
- [Message routing and presentation commands](../units/message-routing.md)
- [Public command administration](../units/dotnet-command-administration.md)
- [Shared external channels and managed adapters](../units/dotnet-external-channels.md)
- [Matrix, Weixin and QR login](../units/dotnet-matrix-weixin.md)
- [WeWork callback, WebSocket, streams and media](../units/dotnet-wework.md)
- [Speech proxy](../units/asr.md)
- [Live calls](../units/live-calls.md) — authenticated signaling and server-side delegation.
- [OTLP tracing](../units/otlp-tracing.md)
- [Repository quality scripts](../units/quality-scripts.md)
- [Code Index generators](../units/code-index-generators.md)

## Tests and callers

Use the unit pages for stable symbols and representative tests. Search `dotnet/Foxwarm.Tests/` by the feature directory when a broader regression surface is needed.

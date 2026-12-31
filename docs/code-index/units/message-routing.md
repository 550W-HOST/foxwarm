# Unit: Message routing and presentation commands

Files: `dotnet/Foxwarm/MessageRouter.Commands.cs`, `dotnet/Foxwarm/MessageRouter.Controls.cs`, `dotnet/Foxwarm/MessageRouter.Deletion.cs`, `dotnet/Foxwarm/MessageRouter.IdentityMove.cs`, `dotnet/Foxwarm/MessageRouter.Presentation.cs`, `dotnet/Foxwarm/MessageRouter.cs`

## Purpose

Normalizes Main-local and external-channel message ingress, handles commands, resolves exact Session owners, and returns explicit route results without becoming a second persistence layer.

## Stable methods and callers

- `TryReadCommand` / `IsKnownCommand` classify complete command heads from the registry-generated `UserCommands` using the shared Source whitespace grammar. Classification gates all selected-Session command paths, WebUI command/upload restrictions, and generic external command detection; [public command administration](./dotnet-command-administration.md#parser-and-failure-boundaries) owns the parsing contract.
- `HandleMessageAsync` resolves presentation commands through catalog first, then obtains the exact `SessionOwner` through `SessionRuntime`.
- [Public command administration](./dotnet-command-administration.md) shares text commands across actual WebUI and external callers without replacing their authorization gates. `/fork`, `/session clear`, `/continue`, `/compact`, `/dequeue`, `/stop`, and `/stop --compaction` map to typed runtime/manager operations and preserve partial/committed error fields.
- `HandleControlAsync` recognizes correlated WebUI controls, maps actual admission/no-op/error outcomes into bounded Session events, and publishes fresh state. `ControlAction` also recognizes unsupported arguments for those command families so they receive honest errors. Manual compact accepts the supported keep-percentage argument; the unimplemented tool-pruning variant is rejected. Continue and cancellation completion are observed independently after acceptance; no command row is appended.
- [2026-12-21, user decision] WebUI account and access-identity messages and question answers take their [public author snapshot](./webui-chat-timeline.md) and [private sender](../threads/tools-permissions-and-exec.md#d-tool-effect-record) from the verified request. `SessionBoundary.ChannelInput` writes the escaped name (or `Administrator`/`Guest`) once as the channel envelope's `sender` attribute before queueing. Subsequent model requests read that history verbatim; profile and access changes never rewrite it. Instance-token input has no extra attribute or public author ([request prefix stability](../overview.md#d-request-prefix-stability)).
- Ordinary channel input receives its source-time/hint wrapper through `SessionBoundary.ChannelInput` before `SubmitAndRunAsync` or owner-attached submission. Plain text uses one system part, preserving body whitespace and joining text chunks with newlines; structured parts are deep-cloned between opening/closing wrapper parts. Client identity is retained. Deferred queue consumption decorates this existing wrapper rather than creating a source wrapper while reconstructing a request.
- Identity move and deletion commands delegate to `SessionManager` handlers; presentation commands use Main catalog/presentation boundaries.

## Contract and side effects

WebUI commands propagate `AgentFrozenException` to the [HTTP conflict mapping](./dotnet-webui-core.md#contract-and-side-effects). Correlated controls still emit feedback; external channels keep their usual text replies.

The router returns `202` for accepted ordinary input. [Retryable WebUI sends](./dotnet-webui-core.md#retryable-ordinary-input) use the pinned owner and strict admission; other ordinary sends retain the best-effort note. The router never edits active JSON, Archive, or catalog directly. Unknown slash-prefixed text follows ordinary message admission; recognized commands retain their handler validation/replies, including explicit `422` for unsupported correlated controls. Busy/history mutation conflicts preserve retryable statuses.

## Design decisions

- [2026-07-02] `/status` and the model-facing `session({ action: "status" })` tool share one status information source/formatter (`dotnet/Foxwarm/Sessions/SessionObservation.cs`) so command and tool output stay field-equivalent.
- [2026-07-10] `/session list` should hide `webui:` attachment entries from its user-facing channel line while preserving Telegram, WeWork, Discord, and other channel entries. This is display-only filtering and must not mutate channel attachment state or affect WebUI routing.
- [2026-08-11] `/session create` owns one strict serial flag grammar after `<agent> <session>`: one optional `--model`, one optional canonical `--effort`, and repeatable `--system-prompt-file`. Reject malformed or extra tokens before any resolution or creation side effect rather than combining independent scans.
- [2026-09-05] Bare `/node` is an operator-oriented authenticated Node summary, not a second view of generic provider discovery. Show `master` first in one `Nodes` section, then approved remote Nodes; reserve `✅` for online status and keep generic provider topology on the model-facing `node({ action: "list" })` surface.
- [2026-07-12] The user-facing fork command syntax is `/fork [suffix] [message]`: suffix is an optional ASCII-safe child-session suffix, and message is all remaining raw text after the suffix delimiter, including internal spaces and newlines. Omitted suffix uses the existing generated-session suffix behavior; there is no ambiguous legacy `/fork [message]` interpretation.

### D-prompt-wrapper-boundary

Foxwarm prompt wrappers are XML-like metadata envelopes, not full XML
serialization of message bodies. Generated attributes are escaped while the
outer `<foxwarm-message>` body remains raw. Code that introduces a nested
structured subgrammar inside that raw body must explicitly escape its untrusted
text nodes with `escapeFoxwarmTextContent`; this does not make arbitrary outer
message content XML. New system parts use canonical wrappers; supported legacy
system text and split `systemPayload` are read compatibility only.

### D-routing-prompt-ready-queue

Channel source wrappers are added once when a queued user item is constructed. Queue processing consumes prompt-ready parts and does not regenerate source prefixes.

### D-routing-runtime-state

The runner publishes transient `requesting-model` and `running-tool` phases separately from channel-specific progress payloads.

### D-routing-final-broadcast

Final replies carry a generic `turnFinal` signal. Channels may use it to close an aggregate response; the runner does not embed platform-specific completion logic.

## Tests

Scoped browser calls reach the ordinary message router only after text/command/upload validation. Their optional final live assertion passes through the exact owner and existing ingress/save lane immediately before hot admission. Administrator selected-Session commands and correlated controls retain their existing authority; see [shared access](./dotnet-access-identities.md).

External-channel discovery, authorization, guest creation, shared commands and attachment resolution are mapped in [external channels](./dotnet-external-channels.md). Telegram retains its distinct pre-Router command hook; ordinary external content reaches the existing User queue lane with external source metadata, not inter-Session authority.

# Unit: Automatic Session titles

Files: `dotnet/Foxwarm/Sessions/SessionAutoTitle.cs`, `dotnet/Foxwarm/Sessions/SessionManager.AutoTitle.cs`, `templates/config.example.yaml`

Secondary files: `dotnet/Foxwarm/Sessions/FirstRunWelcome.cs`, `dotnet/Foxwarm/Sessions/SessionManager.Setup.cs`, `dotnet/Foxwarm/Sessions/Turns/SessionRegistry.cs`, `dotnet/Foxwarm/Sessions/Turns/SessionTurnRunner.cs`

Tests: `dotnet/Foxwarm.Tests/Sessions/SessionAutoTitleTests.cs`

## Contract

**User decision (2026-12-18, Cloud walkthrough; replaces the 2026-11-03 rule of titling after the first reply): an unnamed Session receives a generated display name as soon as its first user message is sent.** A Cloud walkthrough found many topics still called New conversation because they were running, stopped or failed before a first reply. Main makes one short background model request from the first user message alone and stores the result as the Session's display name. The request has no tools, does not use the Agent's memory or prompt, and is not recorded in Session history or model context. A display name set by the user, an Agent, Session creation or Agent creation is never replaced; the one exception is the simple-mode welcome topic's prepared name (see [welcome topic](#welcome-topic)). The rejected alternative was asking the Agent to set its own name with a tool, which costs an extra tool round in the conversation and is unreliable. Expected cost is one short request per new Session.

- **Which Sessions qualify.** The Session has no display name, uses the Foxwarm runtime, and its first input row is a direct user message: the `<foxwarm-message type="channel">` wrapper that WebUI and external channels add. Children and other Sessions whose first input is an Agent handoff, Task message, timer, inter-Session message, MCP external input, event or unwrapped internal submission (such as a fork's initial message) are not titled even when unnamed: Agents already name the children they create, and the first exchange there is not a user request. Claude Code runtime Sessions are excluded because their selection is not a Foxwarm catalog model.
- **First message.** Once a turn has appended its queued inputs (`SessionRegistry.OnInputsAppended`, before the turn's model request), the Session qualifies when its first input row was appended by this turn (its seq is at or after the turn-start seq recorded in `OnTurnStarting`) and carries text. Rows before the first input, such as a prepared greeting assistant message, are ignored. A first message without text (only attachments) is not titled. Sessions whose first input predates the turn never qualify, so existing unnamed Sessions are not retitled after an upgrade. The title therefore appears while the first turn is still running, and a turn that is stopped or fails still leaves its title.
- **Request.** It reuses the existing `background` purpose (`ConfiguredModelRequests` suppresses configured hosted search and image tools for it) through `ModelRequestOwner` with the Session's selected model or the catalog default, `low` effort when the selected model supports it, no tool definitions, fixed title instructions and one user message containing the clipped first user text. Normal LLM request journaling applies under the Session ID. It makes a single provider attempt (`maxAttempts: 1`), has a two-minute local timeout, and is cancelled by Main shutdown.
- **Never blocks or repeats.** The inputs-appended callback decides synchronously from the committed snapshot and starts the request detached, joined to the manager's accepted-operation lifetime. Each owner lifetime attempts at most once; failures, empty output and shutdown are silent apart from journaling and a trace warning. They do not add notices, failure counts, retries or later attempts.
- **Commit.** The model text is reduced to one line, stripped of quotes, markdown markers, `Title:` prefixes and ending punctuation, and limited to 40 display columns with East Asian wide characters counted as two (truncated with an ellipsis). `SessionManager.RenameIfUnnamed` resolves the current canonical ID after the request and calls `SessionCatalog.RenameIfUnnamed`, which checks and writes under the catalog gate. A name set while the request was in flight therefore wins. The write then follows the ordinary rename publication: catalog `Changed` and the live owner's state change, so WebUI lists and Chats update without reload. A deleted Session is skipped.
- **Switch.** See [configuration](#configuration); with the setting off, no request is made and qualification is not settled.

## Welcome topic

**Coordinator decision (2026-12-18, Cloud walkthrough).** In simple mode the first-run welcome topic is created with the prepared name Welcome, in the welcome's language (Chinese in a Chinese welcome) (`FirstRunWelcome.Title`), so the topic list doesn't show an unnamed welcome. That name counts as an automatic title: when the Session's first user row is the first-run boundary (`SessionBoundary.FirstRunOpening`) and its name is still one of `FirstRunWelcome.Titles`, the user's first message there titles it like an unnamed Session (`SessionAutoTitle.ProvisionalName`; `RenameIfUnnamed` accepts that exact provisional name as empty under the same gate). A rename by the user or an Agent replaces the provisional name and is kept, as is the same name on any other Session. Full mode's welcome Session stays unnamed until its first message.

## Configuration

**User decision (2026-11-03): automatic titles are switchable, off in code and on in the new-instance configuration.** Top-level app-config boolean `sessionAutoTitle` (`state/config.yaml`), validated by `AppConfigurationRules.SessionAutoTitle`. Absent or `false` disables titles, so existing installations keep their previous behavior and test fixtures without the key make no title requests. `ModelConfiguration.SessionAutoTitleEnabled` captures it at startup and Setup Config saves update it live (reported under `applied` when the value changes, never under `restartRequired`); hand edits take effect at the next startup like other app settings. When the setting is turned on live, Sessions whose first message arrives afterwards qualify. It is in the shared app-config schema for Setup editor completion and validation.

New installations receive `true` through `templates/config.example.yaml`, a minimal template with only this key. `ModelConfiguration.InstallAsync("models")` writes it only at the first-run transition, when no active models file existed before the save. It is written only if `state/config.yaml` does not exist, with a no-replace move, and then applied live. The models save receipt is unchanged (`applied: [models]`); the seed is a separate first-run effect. A seed failure leaves the committed models save and the defaults in place. Consequences:

- An existing `config.yaml` is never edited, including one created before first-run Setup (for example to set `httpPort`). Those installations add the key themselves.
- Installations that skip first-run Setup by pre-creating `models.yaml` (as the Docker instructions allow) receive no seed and add the key themselves.
- A later models save never recreates a deleted `config.yaml`.

## Stable methods and callers

`SessionManager.CreateOwner` calls `AutoTitleTurnStarting` from `OnTurnStarting` and `StartAutoTitle` from `OnInputsAppended` (Foxwarm runtime only), which `SessionTurnRunner` raises after a turn's queued inputs are appended and before its model request. `SessionAutoTitle.Select`, `ProvisionalName`, `Normalize`, `RequestMessage` and `AssistantText` are pure helpers. `SessionOwner.AutoTitle` holds the per-owner turn-start seq, the settled flag and the detached task for test observation.

## Open Questions

- A user who sets a label and clears it again while the title request is in flight receives the generated title, because the catalog keeps no record of an explicit clear.

## Tests

`SessionAutoTitleTests` runs real loopback-provider turns through `SessionManager`: the title request's instructions, empty tools and message text (the first user message only, sent before the reply arrives); the label in catalog/metadata and a state-change event; unchanged history; one `background` journal manifest; no second request on a later turn; a title while the first turn is still running; the simple welcome topic's prepared name replaced by the first message's title, kept after a rename and kept as an ordinary Session's own name; and the full-mode welcome left unnamed. `SessionCatalogContractTests` and `PostgresSessionCatalogTests` cover the conditional rename. Browser coverage of the welcome topic is in `mainHostSimpleCloud.e2e.mjs`.

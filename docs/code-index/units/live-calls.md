# Unit: Live calls

Files: `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Live.cs`, `dotnet/Foxwarm/Sessions/Live/LiveCall.cs`, `dotnet/Foxwarm/Sessions/Live/LiveCall.Events.cs`, `dotnet/Foxwarm/Sessions/Live/LiveCall.Frames.cs`, `dotnet/Foxwarm/Sessions/Live/LiveWire.cs`, `dotnet/Foxwarm/Sessions/Live/LiveTranscript.cs`, `dotnet/Foxwarm/Sessions/Live/LiveWork.cs`, `dotnet/Foxwarm/Sessions/Live/LiveUsage.cs`

Secondary files: `dotnet/Foxwarm/Sessions/Turns/SessionForeground.cs`, `dotnet/Foxwarm/Sessions/Turns/SessionIngress.cs`, `dotnet/Foxwarm/Tools/SessionToolExecutor.cs`, `dotnet/Foxwarm/Tools/Ctl/CtlCommands.json`

Configuration: `dotnet/Foxwarm/Models/HostModels.Live.cs` (see [model configuration](./model-configuration.md)).

## D-live-call-owner

[2026-12-21] A call belongs to one native Session. Live hears, sees and speaks; the Session works through its existing model and tools. The file-mode administrator supplies independent Live credentials. Guests, members and hosted deployments have no entry. Invoking a call never changes the Session model, prompt, effort, tools or request cache key ([request prefix stability](../overview.md#d-request-prefix-stability)).

`GET /api/live/status` reports availability, service host and model. The authenticated `GET`/`CONNECT /api/sessions/{id}/live` upgrade uses the browser entry's Origin and role checks and `UseRouteOwnerAsync`'s residency lease. A single slot on the exact owner covers setup through the bounded wait for upstream close. Release it before sending the browser its terminal event so an immediate redial can proceed while the prior call finishes recording usage. The slot is neither persisted nor inherited. The call checks identity, conversation version, authority and connection lifetime on admission, frame requests, delivery and a periodic tick. Clearing or deleting history, losing the owner or browser, or shutdown ends it. The lease holds no processor claim.

## Signaling and data

`ready` reserves the call and optionally carries ICE servers. Only an `offer` starts a billed session. Main sends the configured model, fixed instructions, `store:false`, client delegation, minimal data-channel permissions and the offer in one `POST /live/sessions`. It attaches to that exact ID with the same credentials and releases the answer after the sideband starts. Media uses WebRTC directly or via configured ICE servers. The browser control socket carries signaling, captions, video source changes, requested frames, work state, Stop and hangup. Only the upstream sideband can supply delegations. The reader discards reflected audio before the event queue. Neither signaling nor private captions go to the WebUI broadcast stream, history or journal.

The call loop serializes writes and consumes bounded owner events. It drops access to new work on hangup, requests `session.close`, and allows a short wait for `session.closed`. No automatic redial or request replay. An error correlated to one `error.client_event_id` drops that append only. Other upstream failures end the call. Appends without their own delegation (such as video changes and button Stop) use the most recent client delegation ID, or are skipped before the first one. The Session continues admitted work after disconnect.

## D-live-delegation

[2026-12-21] `LiveTranscript` matches client delegations to fresh input deltas by audio offsets and waits briefly for trailing words, including a word starting at the delegation offset. Event and delegation IDs have separate call-local deduplication. Preserve repeated words and spacing. Ask for clarification on missing or truncated speech, ambiguous bare references without video, and commands. Foreground speech and idle conversation do not become Session inputs.

`LiveWork` submits the user's words with sender audit, receipt time and a fixed `live` channel wrapper. Each correction is new ordinary input. A busy Session queues or steers as for Chat. The call retains the identity of each admitted input across processor segments. The exclusive idle reservation and [foreground feed](./session-turns.md) tie each input to its actual committed segment, including steering successors. Only the latest revision can speak its answer. A mixed segment reports progress and points to chat. A wait or approval goes back to chat; a later wake has its own segment. Only an authorized top-level tool's stated summary and the runner's terminal answer are candidates for relay. Suppress sensitive or redacted text, never stream drafts, arguments, output or reasoning to Live.

An independent spoken cancellation and the call's Stop button ask the owner to withdraw this call's unsent inputs in the save lane. The owner checks the current segment's selected and steered inputs there too. A segment initiated solely by this call can be stopped, including a later segment; a mixed segment requires Chat Stop. Unrelated pending inputs stay queued. Only a confirmed withdrawal or cancelled ending is reported as stopped. A display-only stop receipt survives hangup without starting work. Ordinary Session Stop remains separate.

## D-live-frame

[2026-12-21] The Session can ask for the current camera or shared screen on demand with `ctl live frame`. The static [ctl command](./ctl-command-registry.md) targets the caller's own `builtin:live_frame` without a new default tool. It sends a one-use request on that call, bound to the current source generation. A source change invalidates pending frames. No video, no active call, unsupported image input and timeout yield errors. A successful JPEG follows ordinary [tool image admission](../threads/image-blob-lifecycle.md) and persists in history. It carries no remote desktop action authority or Node screenshot ID.

## Configuration and cost

The optional top-level `models.yaml` key `live` contains a standalone `baseUrl` (API root), `apiKey` (supports a secret reference), `model` (defaults to `gpt-live-1.2`) and optional `iceServers`. Capture the connection once per call, independently of the chat catalog. Only the configured ICE values go to the caller; Live API credentials stay on Main. An unavailable key disables calling.

`LiveUsage` replaces cumulative snapshots with final usage and settles once through the [journal](../threads/llm-request-journal.md) under purpose `live` and protocol `openai-live`. Usage detail holds seconds, estimated video duration from video on/off intervals, completeness and applicable per-minute rates. Only the official endpoint with complete usage has an estimated cost. Unknown rates or missing final usage are unpriced. The existing ledger groups and backfills these rows with null token counts. Backend work is accounted for separately.

## Browser

`packages/webui/src/useLiveCall.ts` owns one attempt's control socket, RTC peer, local devices, playback, timeout, preview and caption buffer. `packages/webui/src/components/LiveCalls.tsx` provides that hook above both standalone WebUI modes, below the authenticated entry. The composer and model settings read availability. Only the panel subscribes to changing call state. Changing panes collapses the panel; it keeps the original Session and provides a return action. A separate control stops delegated work. On phones the expanded controls, preview and captions use the shared bottom sheet.

The first offer adds microphone audio, an `oai-events` data channel and, when H.264 is available, one send-only video transceiver. After the gathering deadline, the browser uses the current SDP if it has any ICE candidates. Camera and screen capture start only on explicit user gestures. Source replacement uses `replaceTrack`; failure keeps the previous source. On a phone, flipping cameras releases the old device first and reopens it if the other camera fails. If both fail the call continues with audio alone. A system-ended track clears both the video sender and the on-demand capture source. Microphone mute disables the local track. Hangup stops video and playout immediately, leaving only a disabled microphone until close or timeout. Page exit releases all devices. Neither a failed attempt nor a dropped connection starts a new billed call.

## Tests

`LiveCallTests` exercises transcript boundaries and actual foreground tickets, including queued withdrawal, mixed and subsequent segments, and unrelated work surviving a delegated stop. `LiveUsageTests` covers settlement and file ledger backfill. `packages/webui/test/mainHostLiveCall.e2e.mjs` drives a disposable Main with synthetic HTTP, sideband and Responses peers, including client-event rejection, connection errors and an image-producing tool call. `mainHostLiveMedia.e2e.mjs` uses Chromium, two real WebRTC peers, simulated input devices and the same disposable Main under a deployment prefix. It covers partial ICE gathering, no candidates and single-camera switching and recovery.

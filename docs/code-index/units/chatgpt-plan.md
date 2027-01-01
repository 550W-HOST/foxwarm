# Unit: ChatGPT plan models

Files: `dotnet/Foxwarm/ChatGpt/ChatGptAccount.cs`, `dotnet/Foxwarm/ChatGpt/ChatGptAccount.SignIn.cs`, `dotnet/Foxwarm/ChatGpt/ChatGptAccount.Tokens.cs`, `dotnet/Foxwarm/ChatGpt/ChatGptModel.cs`, `dotnet/Foxwarm/ChatGpt/ChatGptRoutes.cs`, `dotnet/Foxwarm/ChatGpt/ChatGptFailures.cs`, `packages/webui/src/chatGptAccount.ts`, `packages/webui/src/components/ChatGptConnect.tsx`

## Purpose

Lets an installation run models with the usage in its owner's ChatGPT plan, through OpenAI's Sign in with ChatGPT flow for open-source apps. The account owns the credentials; the provider entry in `models.yaml` names only models.

## D-chatgpt-ordinary-provider

**User decision (2026-12-24).** ChatGPT is an ordinary provider: any Session that can select its models can use them, whoever or whatever started the turn. The sign-in offer states that it is for the user's own use and that timers and background tasks also use the plan. Who may use the plan is to be reconsidered before a hosted runtime offers it; until then hosted configuration rejects it and the service catalog omits it.

## Account and sign-in

- `ModelConfiguration.ChatGpt` holds the installation's one account; it is null in hosted runtimes. State is `state/chatgpt-account.json` (owner-only): the registration (`clientId`, host ID, subject, email), granted scopes, times, the last model list, and the tokens sealed with a key derived from the [instance key](./dotnet-secrets.md). Current tokens are a redaction source. They never appear in routes, YAML or logs; diagnostics carry only status, error code and request ID.
- The first sign-in registers the app dynamically (`dynamic_agent_client`), and OpenAI's callback returns the client ID. Later sign-ins reuse it, and their callback has no `client_id`. Another account needs an explicit choice, which registers anew.
- `BeginSignIn` creates one in-memory attempt (state, nonce, PKCE; ten minutes). When the page is this Main at the root of a plain-HTTP loopback address, the callback is `http://127.0.0.1:<page port>/auth/callback`, which also works through a published container port or SSH tunnel. Otherwise the redirect goes to a loopback port where nothing listens and the user pastes the address. OpenAI accepts a different port for an existing registration. The address carries `login_hint` but no `id_token_hint`, so no token reaches the browser or a route; the returned subject must still match the saved account. `Status` includes the address while an attempt waits, so a reloaded page continues it.
- Cancellation, replacement or a failed identity check during exchange discards the result and attempts to revoke its renewable session with the returned refresh token and issued client ID. Once accepted, tokens survive cancellation or a temporary model list failure. Ineligibility or confirmed disconnection during the first list ends the attempt with that reason.
- `GET /auth/callback` is public because the system browser has no Foxwarm cookie. The random single-use state is its authority. It returns fixed text and removes the query from the address and history. All `/api/setup/chatgpt*` routes are administrator-only.
- ID tokens are verified (RS256 against OpenAI's keys, issuer, audience, nonce, expiry). Signing in without `chatgpt.tokens.use.direct` is the `no-plan` state; the next attempt asks for consent again.

## Tokens

`AccessAsync` renews only on use, after the server's `earliest_refresh_at`. One renewal runs at a time, shared by all callers; stopping a caller doesn't cancel it. The rotated refresh token is saved before the new access token is used. A failed connection keeps a token that is still valid and waits a minute before the next try. Terminal OAuth errors such as `invalid_grant` end the connection (`disconnected`) and keep the registration and models. Sign-out clears local tokens first, then revokes; it reports a failed write or revocation, and signing out again retries what is left. When a renewed token can't be written, memory keeps the new one and the next `AccessAsync` writes it.

Every `ChatGptAccess` names its sign-in generation. Renewal waiters, resends and list results from an earlier generation fail or are dropped, never continuing on another account. A late renewal also attempts to revoke its replacement refresh token: sign-out may have revoked an already consumed token.

The one-shot CLI rejects ChatGPT models: two processes renewing one sign-in could end it.

## Models

- `service: chatgpt` selects the plan. It shares OpenAI's address, so address matching never yields it. The provider rejects `apiKey`, `baseUrl` and `extraHeaders`, which could send the token elsewhere; only one such provider can exist, and its models can't be targets of a virtual model, because failover would change who pays.
- The account's list supplies name, context window, efforts and image input (provenance `account`); explicit YAML values win. A newer list invalidates the captured catalog through `CatalogVersion`. The list refreshes when Setup shows it and at most daily on use. New models are announced once in Management and never added automatically.
- Cost is estimated at API prices: see [D-chatgpt-api-price-estimate](#d-chatgpt-api-price-estimate).

## D-chatgpt-api-price-estimate

**User decision (2026-12-31).** Requests are priced like the same model on the OpenAI API and saved with that estimated cost, replacing the earlier rule that they record tokens only.

- `PlanSettings` keeps the built-in `pricing`, long-context rates included, and [`ModelUsageCost`](../threads/model-request-and-streaming.md#d-model-usage-cost) treats the leaf like any other. A model without its own row in the built-in table stays unpriced. The provider's `listPrices` and a model's `pricing` work as for other providers.
- Requests recorded before the change stay unpriced.
- Usage, the status bar and Models show these costs and prices like any other provider's, without a note about the plan. The user's reasons: another provider can also be backed by a subscription the user relays, so singling out ChatGPT means little; and a ChatGPT sign-in may spend credits rather than the plan's included usage, so saying a request used the plan can be wrong.

## Requests and errors

`ModelRequestOwner` puts the current token on the leaf before each attempt. Requests use HTTP by default and `openai-ws` optionally, both with `user-agent: foxwarm/<version>` and `session_id` equal to the final body's `prompt_cache_key`. `max_output_tokens` is omitted. `perMessageEffort`, `audioInput`, image generation and compaction prewarm are fixed off, because the route rejects them or they would spend the plan. Changing the ordinary `reasoning.effort` keeps the prompt cache.

`ChatGptFailures.Classify` reads `error.code`, terminal event codes and `detail.error_code`:

| Cause | Meaning | Handling |
|---|---|---|
| `chatgpt-usage-limit` | plan or app limit reached | stop; the card's first action is ChatGPT's usage page |
| `chatgpt-not-eligible` | account can't use its plan here | stop |
| `chatgpt-unsupported` | request feature refused; `param` is kept | stop |
| `authentication` | 401 or `invalid_user` | renew and resend once: immediately if nothing was output, otherwise through the ordinary retry |
| `chatgpt-verification` | admission still refused after renewal | end this request and keep the renewed credentials. Setup's connection test does the same. The model list reports a load failure, including on a daily refresh. A second 401 does not establish revocation |
| `chatgpt-sign-in` | no usable sign-in | stop without sending |

Temporary outages (`usage_unavailable`, `user_unavailable`, 503) keep the [ordinary retries](../threads/model-routing.md).

For `subscription_sharing_usage_limit_exceeded`, stop the current request, including a timer turn, title or compaction request. Each ToolScript model call is a separate request, even in an explicit loop; returning its result to a model can also start another request. The limit can belong to the app or the plan. The code supplies neither a reset time nor a recovery signal. A separate trigger may try again so scheduled work resumes naturally; a global pause would require manual intervention. Foreground and compaction errors link to ChatGPT usage. Automatic titles remain best effort.

## WebUI

A new ChatGPT provider is written with [web search on](./webui-provider-settings.md#d-setup-chatgpt-web-search). `useChatGptAccount` reads status, opens the browser and polls while it waits. An account signed in without a provider is shown on the offer, with sign-out and another account. `AddProviderDialog` offers the plan before the API-key services, in first run and Management; `ModelsOverview` shows the account, new models, reconnection, usage link and sign-out; `ModelPicker` shows a plan line when the current model uses it. The sign-in button keeps OpenAI's black, inverted in dark mode, in every theme.

Signing in adds no model: the success panel says the account is signed in and that models become selectable once added and saved (**Save and continue** on first run), never that the plan is already in use. Leaving or closing before that follows [the Models draft rules](./webui-setup-view.md#d-setup-save-feedback) (2026-12-25).

## Tests

The Desktop shells send navigation from the empty sign-in popup to the system browser. The original window polls Main and shows model selection after the callback. If the saved Desktop port is busy, the callback uses the newly bound port. `ChatGptAccountTests` exercises that fallback with embedded Main and a cookie-free browser.

`dotnet/Foxwarm.Tests/ChatGpt` and `packages/webui/test/mainHostChatGpt.e2e.mjs` share the stand-in `Fixtures/chatgpt-peer.mjs`. A Debug Main uses it through `FOXWARM_TEST_CHATGPT_ORIGIN` (loopback only); Release builds ignore the variable. `FOXWARM_SCREENSHOT_DIR` also writes the browser test's screens.

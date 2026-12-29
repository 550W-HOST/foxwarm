---
title: Model options and routing
description: Configure several providers, switch models per Session, set reasoning effort and limits, route with aliases and failover, and enable hosted search or image generation.
---

All model configuration lives in `state/models.yaml`, which you edit in **Management › Models** (in Simple mode, **Model** in the **Foxwarm** menu at the bottom left of the sidebar). Its **YAML** tab shows the file itself. The editor validates the YAML and suggests field names as you type. Saving applies to the next request; nothing needs a restart. A request already in progress finishes with the settings it started with.

Start with one working provider from [Set up your first model](/docs/model-setup/). This page covers what you can add after that. Model names in the examples are placeholders; use the IDs your endpoint offers.

## A fuller example

```yaml
default: daily                       # for Sessions without a choice

providers:
  gateway:                           # an OpenAI-compatible endpoint
    providerType: openai-responses
    baseUrl: https://api.example.com/v1
    apiKey: replace-with-your-key
    effort:
      allowed: [low, medium, high]
      default: medium
    models:
      - fast-model                   # a plain model ID
      - id: big-model                # or an object with per-model settings
        contextLimit: 400000
        pricing: { cached: 0.5, input: 2, output: 8 }

  claude:                            # an Anthropic-compatible endpoint
    providerType: anthropic
    baseUrl: https://anthropic.example.com
    apiKey: replace-with-your-key
    models: [writer-model]

  daily: gateway/fast-model          # a short alias

  resilient:                         # try big-model, fall back to writer-model
    providerType: failover
    targets: [gateway/big-model, claude/writer-model]
```

Models are referred to as `provider/model`, for example `gateway/big-model`, or by an alias such as `daily`.

## Switch models

Each Session has its own model. Pick one from the model menu next to the message box, or type:

```text
/model                          show the current model and the choices
/model writer                   switch; a partial name is enough
/model big-model --effort high  switch model and effort together
/model --effort low             change only the effort
/model default                  go back to the configured default
```

Changing the model does not lose the conversation; the next request sends the same history to the new model. Agents can also start [child Sessions](/docs/delegation/) on a different model, for example a cheaper one for routine checks.

## API formats

| `providerType` | Use it for |
| --- | --- |
| `openai-completions` | OpenAI-compatible Chat Completions endpoints, including most local servers and gateways |
| `openai-responses` | OpenAI-compatible Responses endpoints |
| `openai-ws` | Responses endpoints that also support the WebSocket transport |
| `anthropic` | Anthropic-compatible endpoints |

`openai` is accepted as another name for the Responses format. Speaking a format does not guarantee that a gateway supports every optional feature, so get a normal chat working before turning on hosted tools or WebSocket transport.

The WebSocket transport reuses an open connection for later requests. Foxwarm still keeps the full conversation itself; the connection cache is simply rebuilt after a restart.

### WebSocket connections

Set these options on an `openai-ws` model, on its provider, or under root `defaults`, in that order of precedence. These defaults affect only `openai-ws` models. The four connection limits take integers up to 2147483647; `wsIdleTimeoutMs` and `wsMaxAgeMs` must be positive.

| Option | Default | What it controls |
| --- | ---: | --- |
| `wsSteering` | `false` | Lets a running Session's queued input (delivery `now` or `no_wake`) reach the model through `response.steer` instead of waiting for the next step. The response the server starts after the current one reads it; once sent, the input can no longer be removed from the queue. Requires an endpoint that supports `response.steer`; off by default. |
| `wsKeepAliveMs` | 30000 | Milliseconds between heartbeats on a quiet connection. Set to `0` to disable heartbeats. |
| `wsIdleTimeoutMs` | 600000 | Close a released connection after this many milliseconds without reuse. |
| `wsMaxAgeMs` | 3600000 | Stop reusing a pooled connection at this age, in milliseconds. [OpenAI closes connections after 60 minutes](https://developers.openai.com/api/docs/guides/websocket-mode). |
| `wsMaxIdleConnections` | 5 | Number of idle connections to keep for each concrete model. The least recently used are closed first. Set to `0` to disable reuse. |

Saving the model configuration takes effect without a restart. New connections use the saved heartbeat interval. The next release uses the saved idle timeout and pool size; existing idle timers keep their deadlines. The next request checks the saved maximum age before reusing a connection.

## Anthropic message threads

Set `messageThreads: true` on an Anthropic provider or model to keep the conversation on Anthropic's servers between requests. Foxwarm then sends only the new messages, during tool loops and across Session turns, which shortens the wait for the first token in long conversations. When the thread expires (five minutes after the last request) or earlier messages change, for example through compaction, Foxwarm sends the full conversation again. The default is `false`; a model setting overrides its provider. Message threads are a beta, need a provider or relay that passes the beta through, and are not eligible for zero data retention (ZDR).

## Reasoning effort

Foxwarm recognizes `none`, `low`, `medium`, `high`, `xhigh` and `max`. Declare which levels your endpoint accepts and which to use by default:

```yaml
effort:
  allowed: [low, medium, high]
  default: medium
```

Put this on a provider, or on an individual model object to override it for that model. A model's `allowed` list replaces the provider's; fields it leaves out are inherited. Without any `effort` setting, Foxwarm uses its built-in levels and default for models it knows. For other models all six levels are allowed and the default is `high`, so restrict the list if your endpoint rejects some of them.

The effort picker next to the message box shows the allowed levels for the Session's model. If a routed model does not accept the selected level, Foxwarm uses that model's default.

To set defaults for the whole installation, choose a default reasoning effort and a default child model in **Management › Models**, or add `defaultEffort` and `defaultChildModel` to `models.yaml`. A choice made in a Session takes precedence.

Effort is part of every request, so changing it normally makes the provider process the whole conversation again instead of reading it from its prompt cache. Models that support changing effort mid-conversation can keep the cache: set `perMessageEffort: true` on the provider or model. Foxwarm then records each change in the conversation and leaves the request-level effort as it was. [OpenAI Responses](https://developers.openai.com/api/docs/guides/reasoning#change-reasoning-mid-conversation) applies the new level to the next response, including during a tool loop. [Anthropic Messages](https://platform.claude.com/docs/en/build-with-claude/effort-per-message) applies it from the next user input, so a running tool loop can finish at the previous level. Switching models or changing to or from `none` can start a new cache. On Anthropic, `thinking.type: between_tools` or `disabled` in `extraFields` disables per-message effort.

## Per-model settings

These go on a model object (`- id: ...`) or, for all of a provider's models, on the provider:

| Field | Purpose |
| --- | --- |
| `contextLimit` | The model's context window in tokens. Compaction is triggered relative to it. Default 200,000. |
| `maxOutput` | Requested output-token limit. Default 32,768. |
| `upstreamModelId` | The model name sent to the endpoint, when it differs from the ID you want to use in Foxwarm (model objects only). |
| `pricing` | `{ cached, input, output }` in USD per million tokens. Foxwarm then saves an estimated cost with each reply's token usage (model objects only). Optional fields price cache writes (`cacheWrite`, `cacheWrite12h`), hosted web search per call (`webSearchPerCall`), image generation (`imageGeneration`) and a higher tier for long prompts (`longContext`). Unknown pricing fields are ignored with a warning; releases before 0.12 reject these optional fields. |
| `extraFields`, `extraHeaders` | Extra request-body fields or HTTP headers an endpoint needs. |
| `providerImageOutputFormat` | Format for images Foxwarm optimizes before sending them: `webp` (default) or `jpeg`. |
| `maxRequestImageBytes` | Image budget per request, in bytes after base64 encoding. Leave room for text, audio and tool definitions. |
| `maxRequestImages` | Maximum number of input images per request after deduplication. |
| `imageInput` | Set `false` for a text-only model. Images stay in the Session, but requests to this model carry a short note that the image was not sent. Switching back to an image-capable model sends them again. Default `true`. |
| `audioInput` | Set `true` for a model that accepts audio input (OpenAI Responses providers only). Audio clips (wav, mp3, m4a, webm, ogg; up to 20 minutes each and 20 minutes per request) are then sent as audio; other models get a short note that the audio was not sent. Default `false`. |
| `compactPrewarm` | Send one extra billed request to warm the prompt cache and reduce next-request latency. `off` (default) disables it. `busy` warms a background plan only if a turn is still running when planning finishes. `always` also warms after idle compaction, including tool-result pruning. While a [fast thread](/docs/delegation/#a-fast-thread-for-quick-steps) is running, `off` here works as `busy`; to turn prewarming off completely, choose **Off** for the Session under **Advanced › Compaction prewarm** in its options menu. |

Set `compactPrewarm` only on a concrete provider or a model object, not under `defaults` or on a virtual route; a virtual model uses the concrete model that will answer the next turn.

To set the same context window, output limit, image and audio input, retries, text redaction, idle compaction or WebSocket options for every model, use the root `defaults` block. It doesn't accept other fields: `pricing`, `effort`, `compactPrewarm` and the like go in the places described above, and are an error under `defaults`. Don't confuse it with `default`, which selects the default model. For example, to set default input and output limits and the image format:

```yaml
default: gateway/fast-model
defaults:
  contextLimit: 200000
  maxOutput: 32768
  providerImageOutputFormat: webp
```

Each value comes from the first place that sets it: the model, its provider, `defaults`, an older `llm` value in `state/config.yaml`, Foxwarm's built-in information for well-known models, and finally the standard default (200,000 tokens of context, 32,768 output tokens, `webp`). Context and output limits must be positive integers; set the context limit to what your endpoint actually accepts. A provider's `extraFields` can still override the requested output tokens. `providerImageOutputFormat` affects only images Foxwarm optimizes before sending; original images and image-generation settings are unchanged. With `jpeg`, images with transparency are sent as PNG.

For Session requests using Responses (including WebSocket) or Chat Completions, set either image limit to a positive integer on the model, its provider or `defaults`, in that order of precedence. The defaults depend on the endpoint: OpenAI uses 128 MiB and 1,500 images, Google uses 12 MiB and 3,600 images, and other endpoints use 24 MiB and 600 images. When either limit is exceeded, Foxwarm replaces a batch of older images with labels in the request. Originals stay in the Session. Replaying generated images for editing takes priority and can exceed the byte budget.

Compaction settings stay under `llm` in `state/config.yaml`; see [Long conversations](/docs/history-search/#compaction).

## Per-model connections

A model can use its own address or key instead of its provider's. This lets you keep related models under one provider even when some of them are served by another endpoint:

```yaml
providers:
  gateway:
    providerType: openai-responses
    baseUrl: https://api.example.com/v1
    apiKey: ${secret:gateway-key}
    models:
      - fast-model
      - id: big-model
        baseUrl: https://big.example.com/v1
        apiKey: ${secret:big-model-key}
```

- `baseUrl` and `apiKey` on a model object apply to that model only. Set either or both; whatever you leave out comes from the provider. The API type, prices and other settings still come from the provider as usual.
- `baseUrl` must be an `http://` or `https://` address without credentials, query or fragment. `apiKey` is normally a secret reference such as `${secret:NAME}`.
- With only `baseUrl`, requests to that address use the provider's key and headers. There is no setting for "no key" on a model; put an endpoint that needs no key under its own provider.

In **Management › Models**, select a model to open its settings. The **Connection** row shows **Same as provider** or the model's own address. **Set for this model** opens fields for the **Base URL** and **API key**; **Apply** takes them over. The row then offers **Test** to check the connection, **Change**, and **Reset** to return to the provider's connection. When a model sets only an address that differs from the provider's, the row warns that requests to it use the provider's key. As with other changes, **Save models** saves them. Models written with YAML merge keys (`<<`) can be changed only in the YAML view.

## Aliases, sticky routing and failover

Besides concrete providers, `models.yaml` can define routes that point at concrete models:

- **Alias**: `daily: gateway/fast-model`. A short, stable name. Change what it points to later without touching the Sessions that use it.
- **Failover** (`providerType: failover`): tries `targets` in order. A target that keeps failing is skipped for a while (by default after 5 consecutive failures, for 10 minutes; set `failureThreshold` and `cooldownMs` to change this). Needs at least two targets.
- **Sticky spread** (`providerType: session-hash`): spreads Sessions across several equivalent `targets`, but keeps each conversation on the same one so the provider's prompt cache stays warm.

Targets must be concrete models from the same file; a route cannot point at another route. A route is selectable like any model, and its context limit is the smallest of its targets'. Image input is decided by the target that actually answers. Each reply in the history records which concrete model actually answered. See the repository's [virtual models reference](https://github.com/550W-HOST/foxwarm/blob/main/docs/virtual-models.md) for every option.

## Hosted search and image generation

A Responses endpoint that offers hosted tools can provide web search and image generation next to Foxwarm's own tools. Turn them on in a Responses provider or a model object:

```yaml
webSearch: true
imageGeneration: true
```

You can also switch web search in the WebUI: in **Management › Models**, open the provider's **Provider settings**, change **Web search**, then choose **Save models**. The switch is there when the API type is Responses or Anthropic Messages. A new connection made by signing in to ChatGPT has it on; existing providers keep their setting.

Enable only what your endpoint supports. Foxwarm rejects image generation on other provider types. These are the provider's own tools; they are separate from MCP servers and do not run on a Node.

Both accept an object for finer control:

```yaml
webSearch:
  enabled: true
  toolChoice: auto              # or required
  searchContextSize: medium

imageGeneration:
  enabled: true
  outputFormat: png             # png, jpeg or webp
  background: transparent
```

Other image options are `action`, `model`, `size`, `quality` and `outputCompression` (0–100, for JPEG or WebP). The endpoint decides which values it actually supports.

If your Session model lacks native web search, the built-in `web-search` skill can ask another model to search and return an answer with source links. Add an alias such as `web-search: gateway/fast-model` under `providers` in `models.yaml`, pointing to a model that supports web search and has `webSearch: true`.

Search results and citations appear in the timeline. Generated images stay in the Session after reloading; keep the same model to keep editing an image, since another model does not receive the original generation result. Requests that compact a conversation also include the hosted tools you turned on, so the provider may run and bill them then. Model-level settings override the provider's, and `false` turns a tool off.

## Compatibility settings

Most endpoints need none of these. Use them when a particular gateway behaves differently.

- **`historyReasoningField: reasoning`** (Chat Completions only): for endpoints that return thinking in `reasoning_content` but expect earlier thinking back under `reasoning`. The default is `reasoning_content`.
- **`disallowEmptyResponse: true`**: by default, a completed reply with no text and no tool call ends the turn normally. Set this for an endpoint that sometimes returns empty replies by mistake, so Foxwarm retries them instead.
- **`sameModelAs` / `sameProviderAs`**: tell Foxwarm that two configured entries serve the same model, for example the same model through two gateways. Switching between them then keeps provider-specific history such as reasoning, which is otherwise dropped when the model changes.

Compaction thresholds are not set here; see [Long conversations](/docs/history-search/#compaction).

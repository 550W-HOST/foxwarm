# Virtual models

Foxwarm supports two virtual provider types in `state/models.yaml`:

- `session-hash` keeps sessions with the same prompt-cache lineage on a stable
  concrete model through deterministic rendezvous hashing.
- `failover` tries concrete targets in order and temporarily cools unhealthy
  non-final targets.

Define concrete providers and reference their model keys from virtual entries:

```yaml
default: sticky
providers:
  openai:
    providerType: openai-responses
    baseUrl: https://api.openai.com/v1
    apiKey: your-openai-key
    models:
      - gpt-6.3-astra
      - gpt-6.2-sol
      - gpt-6.1-terra
      - gpt-6-luna

  anthropic:
    providerType: anthropic
    baseUrl: https://api.anthropic.com
    apiKey: your-anthropic-key
    models:
      - claude-opus-5-6
      - claude-fable-5-2
      - claude-sonnet-5-6
      - claude-haiku-5-5

  sticky:
    providerType: session-hash
    targets:
      - openai/gpt-6.3-astra
      - anthropic/claude-opus-5-6

  resilient:
    providerType: failover
    targets:
      - openai/gpt-6.1-terra
      - anthropic/claude-opus-5-6
    failureThreshold: 5
    cooldownMs: 600000
```

For a single-target `session-hash` entry, a provider string is a compact alias
shorthand:

```yaml
default: fast
providers:
  openai:
    providerType: openai-responses
    baseUrl: https://api.openai.com/v1
    apiKey: your-openai-key
    models: [gpt-6.1-terra]

  fast: openai/gpt-6.1-terra
```

`fast: openai/gpt-6.1-terra` is normalized exactly like
`fast: { providerType: session-hash, targets: [openai/gpt-6.1-terra] }`. The
alias remains the selectable/displayed model key while routing and successful
model attribution use the existing virtual-model behavior.

Targets must resolve directly to distinct concrete leaves in the same config.
Virtual-to-virtual targets, unknown targets, self references, and duplicate
aliases of the same concrete model are rejected. `session-hash` requires at
least one target; `failover` requires at least two.

Virtual entries contain routing fields only. They do not accept credentials,
endpoints, model lists, request compression, extra request fields or headers,
context limits, output-token limits, input-image formats, effort overrides,
or `asyncCompact` and `compactPrewarm` overrides. Root `defaults` applies only
through resolved concrete leaves. The next ordinary request's concrete leaf controls
prewarm. Virtual routes expose the ordered union of their leaves' effort levels. A physical
attempt uses the requested effort when its selected leaf allows it and otherwise
falls back to that leaf's configured default. `session-hash` does not accept
failover thresholds or cooldowns. Concrete entries do not accept virtual
routing fields.

The optional `keepReasoningOnError` setting belongs to concrete provider/model
entries, not virtual entries. On eligible Responses streams it defaults to false,
and a model-level false overrides a provider-level true. A virtual request uses
the selected leaf's setting; see the [streaming error checkpoint contract](code-index/threads/streaming-pipeline.md#d-streaming-keep-reasoning-on-error).

Failover health is process-local and resets after restart or routing-config
changes. The defaults are five consecutive failures and a 600,000 ms cooldown.
Foxwarm keeps one outer retry loop and rebuilds each attempt from the selected
concrete provider. Successful history records the concrete model that answered
while model-selection surfaces continue to show the configured virtual key.

For the canonical implementation contract, see
[model routing](code-index/threads/model-routing.md).

---
title: Secrets and privacy
description: Keep API keys and tokens in Foxwarm's secret store and let agents use them by name, see where known secrets are masked, and replace personal data before text goes to the model.
---

API keys, tokens and similar credentials can go into Foxwarm's secret store. Configuration names them, and Foxwarm reads the value only when it actually connects to a model, channel or MCP server. Agents also use secrets by name and don't see the values.

## Save a secret

In **Management › Secrets**, choose **Add secret** and enter a name and value. Names use lowercase letters, digits, `.`, `_` and `-`. A value can have several lines, so you can paste a private key or certificate as it is. You can replace a saved value, but it is never shown again. When you add a model with **Save as secret** selected, its API key is stored here too.

Values are stored encrypted. The Secrets page shows where the encryption key file is. Back that file up separately: a restored instance without it can't read the saved secrets.

## Refer to secrets in configuration

Write `${secret:NAME}` instead of the value:

```yaml
# state/models.yaml
providers:
  gateway:
    providerType: openai-responses
    baseUrl: https://api.example.com/v1
    apiKey: ${secret:gateway-key}
    models:
      - fast-model
```

References work in fields that take credentials. Common ones are model and provider `apiKey` and `extraHeaders`, channel credential fields, MCP server `token`, `headers`, `env`, `args`, `url` and `oauth.clientSecret`, `live.apiKey` and the `credential` of `live.iceServers` for [live calls](/docs/webui/#live-calls), and the text-redaction `apiKey` described below. A reference in a field that isn't for credentials is a configuration error.

If a referenced name has no value yet, only the model, channel or MCP server that uses it stops working; everything else carries on. The Secrets page lists which settings refer to each name. Channels that use a secret restart when it changes.

## How agents use secrets

- **In commands.** When an agent runs a command, it can pass secrets to it as environment variables. The values reach only that command's environment, never the command text, the conversation, the exec record or the logs. This works on `master`, on Nodes connected with the CLI or the Foxwarm Node app, and in Provider environments that declare support for it; other Nodes refuse the call.
- **By asking you.** When an agent needs a secret it doesn't have, it can ask you for it. You type the value into the answer form in the WebUI, and it goes straight into the secret store; the conversation records only the name. Such questions can be answered only in the WebUI, not with a message from a chat app.
- **By adding them.** An agent can store a value it has as a new secret, for example moving a plain-text key from a configuration file into the store and leaving a reference in its place. It can only add new names. It can't read, replace or delete existing values.

Secrets that an agent adds, or asks you to enter, belong to that agent, and **Management › Secrets** shows the owner. An agent that rules don't restrict can use every secret. A restricted agent (for example one that can't run arbitrary commands on `master`) can use only its own secrets. To let it use another one, add a rule to its list:

```yaml
# Rules for the ci-runner agent
- secrets: { anyOf: [deploy-token] }
  action: allow
- node: build-box
  action: allow
- action: deny
```

"Doesn't see the values" means no tool hands them to the agent. An agent that can run any command on `master` can still read files on the server, including the secret store and its key. To keep an agent away from them entirely, see [Keep credentials out of an agent's reach](/docs/access-control/#keep-credentials-out-of-an-agents-reach).

## Automatic masking

Foxwarm knows which values are secrets: the values in the store, credential-like plain text in configuration (`apiKey`, `token`, authentication headers and so on), the instance token, access identity tokens and Node pairing tokens. When one of these values appears in any of the following places, it is replaced with `[[FW_SECRET:name]]`:

- tool output, including MCP tools and tools on Nodes;
- session history;
- requests to the model;
- Foxwarm's own logs.

The replacement can't be undone; the history stores the marker. **Detected values** on the Secrets page lists where a secret was found in plain text. If a secret may have leaked, replace it with its provider.

Masking guards against accidents. It isn't an isolation boundary:

- It recognizes values as they are and in common encodings. A value that was split, reversed or otherwise altered isn't recognized.
- Values shorter than 12 characters aren't masked; the Secrets page warns about them.
- A replaced value is still masked for 90 days.
- A value a command prints is masked in the tool result, but files and logs the command writes on the Node keep what it wrote.
- The model's reasoning is never rewritten. A secret found there is listed under **Detected values**.

## Text redaction (optional)

Text redaction replaces detected personal data, such as email addresses, phone numbers, street addresses and names, with placeholders of the form `[[PRIVATE_…]]` before a request goes to the model provider. When those placeholders appear in the model's reply or in tool arguments, Foxwarm turns them back into the original text, so the replies you read and the tool calls that run use the real values. Your local session history doesn't change.

Foxwarm doesn't include a detection model; you run the detection service yourself. Redaction is off by default. Turn it on in `state/models.yaml`:

```yaml
defaults:
  textRedaction:
    enabled: true
    endpoint: http://127.0.0.1:8090/v1/classify
providers:
  gateway:
    providerType: openai-responses
    baseUrl: https://api.example.com/v1
    apiKey: ${secret:gateway-key}
    models:
      - fast-model
      - id: local-model
        textRedaction: false
```

- Under `defaults` it applies to every model. You can also set it on a provider or a model; `textRedaction: false` turns it off for one model.
- If the detection service needs a credential, add `apiKey: ${secret:NAME}`.
- `excludeLabels` lists categories that are never replaced; the default is dates and URLs (`private_date`, `private_url`). `keepValues` lists words that are never replaced, such as a project name the detector mistakes for a person.
- Detected email addresses, phone numbers and street addresses are remembered: if one appears again in any session, it is replaced even when the detector misses it that time.
- If detection fails, the request isn't sent, and Foxwarm doesn't fall back to a model without redaction.

Once it's on, the **Sent version** button next to a message marks what was replaced, and **Management › Usage** has a Text redaction section.

These go through secret masking only, not text redaction: vector requests for history search, the model requests an external runtime such as Claude Code makes itself, audio, and the model's reasoning.

### Detection service API

Foxwarm sends a `POST` request to `endpoint` with a JSON body:

```json
{ "text": "Mail alice@example.com", "threshold": 0.5 }
```

The service replies with:

```json
{
  "entities": [{ "start": 5, "end": 22, "score": 0.98, "label": "private_email" }],
  "offset_unit": "utf8_bytes",
  "input_bytes": 22,
  "input_tokens": 6
}
```

`start` and `end` are a half-open range in UTF-8 bytes, and `input_bytes` must equal the byte length of the text received. A text longer than the service accepts gets HTTP 413.

Other optional settings: `threshold` (score cut-off, default 0.5), `timeoutMs` (timeout for each detection call, default 30000), `maxConcurrency` (detection calls sent to this service at once, default 1) and `batchBytes` (combine short texts into one detection call, default 0, which means no combining).

---
title: Set up your first model
description: Connect an OpenAI-compatible or Anthropic model provider during first-run setup, and change models later.
sidebar:
  order: 2
---

When the active data directory has no `state/models.yaml`, Foxwarm opens first-run setup (**Connect a model**) and keeps it open until you save a valid model configuration.

Open the WebUI using the installer's login URL. If you need to recover it, follow [Open the WebUI](/docs/installing/#open-the-webui).

## Add a provider

First-run setup shows **Connect a model**. To use a ChatGPT plan, see [Use your ChatGPT plan](#use-your-chatgpt-plan). With an API key or a local server:

1. **Service.** Pick a hosted service such as OpenAI, Anthropic, Google Gemini, DeepSeek, OpenRouter or xAI; **More services** lists further providers. Under **On this computer**, Ollama and LM Studio point at their usual local addresses, and **Other service** takes any compatible endpoint. A listed service fills in its address and API type. Kimi, Qwen, MiniMax and GLM each have a China site and an international one with separate accounts and keys; under **Site**, choose the one your key is from.
2. **Base URL and API type** (Other service only). Enter the API base, for example `https://api.example.com/v1`, and choose **Chat Completions**, **Responses**, **Responses over WebSocket** or **Anthropic Messages**. To reach a listed service through a proxy or gateway, use **Other service** with that address.
3. **API key.** Required for hosted services; a local server can leave it empty. With **Save as secret** selected, Foxwarm keeps the key in its secret store and writes only a reference such as `${secret:openai-key}` into `models.yaml`. You can also start by pasting a key, URL or `curl` command instead of picking a service. When keys from several services start the same way, Foxwarm asks **Which service is this key from?** and doesn't send the key anywhere until you choose.
4. **Models.** Select **List models**. Foxwarm checks the key and address, shows **Connected** with the number of models it found and selects the recommended ones; **All** shows the rest. You can also type an exact model ID and press Enter; a typed ID that isn't in the list is also added when you choose **Save and continue**. When the service reports a model's context and output limits, or that it can't read images, Foxwarm saves that with the model.
5. **Default model.** The model new conversations use.

**Advanced** sets the provider name and, for a listed service, the API type. **Adds to your configuration** previews the YAML that will be written. Select **Save and continue**.

If you haven't listed the models yet, Foxwarm first checks the key by asking the service for its model list, which costs nothing. When the service rejects the key, nothing is saved and the page says what to check, such as the site. Correct it, or choose **Save anyway**. A service that can't be reached or has no model list doesn't stop you from saving.

First-run setup will not finish while the API key is still a placeholder or missing for a hosted service that needs one.

### Use your ChatGPT plan

When the page shows **Use your ChatGPT plan**, you don't need an API key:

1. Choose **Continue with ChatGPT**, sign in to ChatGPT on the page that opens and allow Foxwarm to use your plan.
2. Foxwarm continues on its own when you finish. If the browser stops at a page that can't be reached, choose **Browser didn't come back? Paste the address** and paste that page's full address.
3. Choose the models and the default model, then select **Save and continue**.

These models use the usage included in your plan or your credits, and so do timers and background tasks that run on them. Review usage and set limits in ChatGPT settings.

### Choose a mode

Next, Foxwarm asks whether you want **Simple** or **Full** mode. Simple is one conversation where longer work runs in the background; Full is the complete workspace with several conversations, files, terminals and every setting. You can switch at any time: in Simple mode from the **Foxwarm** menu at the bottom left of the sidebar, in Full mode from the gear button's menu at the top of the sidebar.

## Change models later

Model settings live in **Management › Models**. In Simple mode, open the **Foxwarm** menu at the bottom left of the sidebar and choose **Model**. In Full mode, choose **Manage** at the top of the sidebar, then **Models**.

- **Add provider** connects another service, or signs in to ChatGPT to use your plan, with the same steps as first-run setup.
- Each provider lists its models with their context and output limits, reasoning effort, input types and prices. **Add models**, **Test connection** and **Provider settings** are under the list. For a provider that uses Responses or Anthropic Messages, **Provider settings** has a **Web search** switch.
- **Default model and aliases** sets the default model, the **Advisor** model and short alias names.
- **Save models** applies the changes to the next request. If you change the default model while Sessions or timers follow it, Foxwarm first shows how many are affected, the old and new model and any known prices; choose **Save** to confirm. Sessions and timers with a model of their own don't change.

**Test connection** checks that Foxwarm can reach the provider with its key, by listing the provider's models, and names any model IDs you configured that aren't in the list. Some services don't offer a list. For those, Foxwarm sends a short test request to the provider's first model, which may cost a little; the other models aren't tested, and a mistyped ID shows up when you send a message with it.

### Replace a key

You can open **Replace key** from three places:

- in **Management › Models**, expand the provider and choose **Replace key** under its models;
- in **Provider settings**, next to the saved key;
- in a conversation, choose **Open model settings** on a reply that failed because the key was rejected.

Enter the new key and choose **Save and check**. Foxwarm checks it in the same way as when you add a provider, then saves it at once. If other providers or features use the same saved key, the dialog lists them, and you choose whether to **Use the new key everywhere** or **Replace it only here and keep the old key elsewhere**. For a service with two sites, you can switch the site here too. Save or discard other changes on the page first.

If you change a provider's address in **Provider settings**, its saved key isn't sent there automatically: enter a new key, or choose **Keep using the saved key**.

### Edit the YAML

Switch to the **YAML** tab to see or edit the file directly; on the first-run page, choose **Edit YAML instead**. The YAML view is also where failover, several endpoints of one provider and other model options live. The model page opens in YAML by itself only when it can't parse the saved file.

The same configuration in YAML looks like this:

```yaml
default: my-provider/my-model
providers:
  my-provider:
    providerType: openai-completions
    baseUrl: https://api.example.com/v1
    apiKey: replace-with-your-key
    models:
      - my-model
```

Use `openai-responses` for an endpoint implementing the Responses API, or `anthropic` for an Anthropic-compatible endpoint. A local OpenAI-compatible gateway can leave `apiKey` empty when the gateway does not require one. Saving here validates the YAML and resolves the model entries without contacting the provider; **Test connection** or your first message does.

:::caution
Keep real API keys only in your own data directory. Do not commit `models.yaml` or paste credentials into public issues, docs, or screenshots.
:::

## Files used by model and app settings

- Model configuration: `foxwarm-data/state/models.yaml`
- Application and Channel configuration: `foxwarm-data/state/config.yaml`
- WebUI access token: `foxwarm-data/state/token`

These paths follow the custom data directory if you chose one.

A new installation turns on `sessionAutoTitle: true` in `state/config.yaml`, which names each new Session from its first message as soon as you send it. The installer writes this file; without one, first-run setup creates it when it saves your models. An existing `config.yaml` is never edited, including one you created beforehand (for example, to set `httpPort`). If you skip first-run setup by creating `models.yaml` yourself, add `sessionAutoTitle: true` to `config.yaml` to turn automatic titles on. Without the key, Sessions keep their ID until you rename them.

## Try a first conversation

When first-run setup saves the model configuration, Foxwarm creates the `main` Agent's default Session `main` and opens it after you choose a mode. It starts with a prepared welcome in your browser's language (English or Chinese; other languages get English), so it appears even before the provider has answered anything. Reply to it with a small question or with the name you want to be called. That first reply is a simple live check of the provider connection. You can then try a scoped file or shell task in a directory you are comfortable giving the Agent access to.

Installations that already have Sessions, and later model saves, do not create a Session. Sessions without a model of their own follow the new default model. To start another conversation, choose **New topic** at the top of the sidebar in Simple mode, or **New session** (the **+** button) in Full mode.

The bundled `about-foxwarm` Skill can explain concepts and point to deeper features after model setup is complete.

## Troubleshooting

- If the API key is rejected, the model ID is unknown, the service can't be reached, the request is too large for the model or no model is configured, the reply fails with the cause and an **Open model settings** button. If the key was rejected, the button opens [**Replace key**](#replace-a-key). Otherwise fix the address or model in **Management › Models**; for a request that is too large, compact the conversation or start a new Session. While Foxwarm retries a service it can't reach, the notice names the address it is trying.
- **Save models** refuses a default model that isn't one of your models or aliases, and points to that line in the YAML. Choose another default model.
- If the first prompt fails for another reason, check the API type, base URL, model ID, and credentials. **Test connection** shows the provider's response.
- In Docker, `localhost` refers to the container. Use a host-reachable address such as `host.docker.internal` where supported.
- If a manually edited config blocks setup, fix or remove `state/models.yaml` in the data directory to return to first-run setup.
- If WebUI shows no response, inspect `foxwarm-data/state/logs/`.

Once basic chat works, see [Model options and routing](/docs/model-options/) for reasoning effort, aliases, failover, hosted search, and image generation.

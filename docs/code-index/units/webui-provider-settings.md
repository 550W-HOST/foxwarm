# Unit: WebUI Provider settings

Files: packages/webui/src/components/ProviderSettingsDialog.tsx, packages/webui/src/components/Switch.tsx
Secondary files: packages/webui/src/setupModels.ts, packages/webui/src/components/AddProviderDialog.tsx

## Purpose

The settings of one provider in Management › Models, opened from its row in the [Setup view](./webui-setup-view.md). The dialog applies to the Models draft, which [only Save writes](./webui-setup-view.md#d-setup-save-feedback). This unit also owns how Setup turns on hosted web search.

## Behavior

- `ProviderSettingsDialog` edits `service`, protocol, base URL, an API key written in the file (with secret storage), provider limits, list prices, empty-response handling and web search, and removes the provider. `updateProviderSettingsInYaml` receives only the changed fields, so untouched keys and comments stay as they are. A field that is an alias, carries a referenced anchor or merges is read-only.

- **Layout.** Three borderless groups separated by hairlines, in order of use: connection (service, protocol, base URL, API key), the web search switch, and **Advanced**, closed on open, with context window, max output, empty responses, per-message effort and list prices. A switch row has no frame, because a frame makes it read as an input.
- **Values without a choice** are text, not a disabled Select: ChatGPT's service, and the protocol of a service that offers only one. A Select that is only locked (shared YAML, service list unavailable) stays disabled under the notice that says why.
- **A saved key** reads **Saved key** with **Replace key**, which opens the [one-step dialog](./webui-model-keys.md#d-setup-replace-key) on top. It is off while the service or address is edited but not applied, since the new key would be checked against the old connection.
- **Closed Advanced** lists every value the draft sets, by name and value, or else names its contents. Its fields stay mounted, so the browser still checks numbers on apply; a refused one opens the section and takes focus.

## Models dialog keyboard

This covers every `ModelDialog` (provider settings, model, add provider, cleanup and ChatGPT sign-in).

- Opening moves focus to the dialog itself unless a field in it already took it (`autoFocus`), so it is announced by name and a phone opens no keyboard.
- Closing returns focus to what had it before, unless something else has taken it, also when a discard question closes together with the dialog. If applying disabled or removed the control in a provider that opened it (Add models waits for the new preview), focus goes to that provider's settings button.
- Escape that ends an input method's composition doesn't close the dialog. Tab follows the [modal focus trap](./webui-app.md).
- In the Overview the model name is a button (accessible name "<model>: model settings") whose click reaches the row, so Tab, Enter and Space open a model like a pointer.

## D-setup-chatgpt-web-search

**User decision (2026-12-25).** A ChatGPT provider added from Setup, on first run or from Add provider, is written with `webSearch: true`. The line is in `models.yaml` so the user sees it. There is no implicit backend default: existing providers behave as before, and so does ChatGPT written by hand. Adding models to an existing ChatGPT provider doesn't change it. Every other new provider starts with web search off.

## D-setup-provider-web-search

**User decision (2026-12-25).** Provider settings has a **Web search** switch for the protocols whose request adapter sends hosted search: Responses (`openai-responses`, and its `openai` spelling), Responses WebSocket and Anthropic Messages (`supportsWebSearch`). It follows the protocol chosen in the dialog and is absent for Chat Completions, where applying leaves any `webSearch` in the file alone.

- Its short description says models can search for current information and that some services charge per search. ChatGPT, which runs on the plan, has no per-search wording.
- It applies to the draft like every other setting and is saved by Save.
- `webSearch` may be a [boolean or an options object](./model-configuration.md). An object is switched through its `enabled` key, so options such as `allowedDomains` and `userLocation` survive off and on.
- It reads and writes the provider level only. A model with its own `webSearch` keeps it, and the model row's [Web search badge](./webui-models-platform.md) follows the draft, including a change of protocol.

## Tests

`mainHostModelDialogKeyboard.e2e.mjs` covers the dialog keyboard rules with key presses, and in WebKit too when `FOXWARM_WEBKIT_MODULE` names a Playwright module. `setupModels.test.mjs` covers the YAML edits, `mainHostSetupModelsOverview.e2e.mjs` Advanced, the switch, protocols, save and model override, and `mainHostChatGpt.e2e.mjs` both ChatGPT entries and the `web_search` tool in the request. `FOXWARM_SCREENSHOT_DIR` adds Chinese light and dark screenshots of the switch to the latter.

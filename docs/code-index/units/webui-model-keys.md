# Unit: Model services' sites and API keys

Files: packages/webui/src/providerFailure.ts, packages/webui/src/components/ReplaceKeyDialog.tsx, packages/webui/src/components/ProviderFailureText.tsx, packages/webui/src/components/secretUsageText.ts, packages/webui/test/mainHostSetupKeys.e2e.mjs
Secondary files: packages/webui/src/setupModels.ts, packages/webui/src/components/AddProviderDialog.tsx, packages/webui/src/components/SetupView.tsx, packages/webui/src/components/ModelConnectionRow.tsx, packages/webui/src/management/NavigationRequests.tsx, dotnet/Foxwarm/Models/KnownModels.cs, dotnet/Foxwarm/Models/KnownModels/known-models.overlay.json, dotnet/Foxwarm/Models/SetupProviderRequests.cs, dotnet/Foxwarm/Models/ModelAttemptFailure.cs

## Purpose

How [Setup › Models](./webui-setup-view.md) finds out whose key a user has, at which site, whether the service accepts it, and how a key is replaced later.

## Services with two sites

**(user, 2026-12-31)** Kimi, Qwen, MiniMax and GLM run a China site and an international site with separate accounts and keys. Each site is its own service row in the overlay, with a `region` (`china` or `global`). The added row names the original in `regionOf` and shares its built-in models, recommendations and key prefixes, which are kept only on the original.

- `kimi-cn`, `qwen-cn` and `minimax-cn` belong to the international rows; `zai` (international) belongs to `zhipu`. Existing `service:` values keep their address.
- A `baseUrl` of the other site matches that site's row. It used to be an `extraHosts` entry of the original. `api.minimaxi.com`, MiniMax's earlier China host, is an extra host of `minimax-cn`.
- An older Main rejects the four new service names.
- The picker has one tile per service. The form shows **Site**, starting on China for a Chinese interface and International otherwise. Changing it checks an entered key again, at the chosen site only.

## D-setup-key-recognition

**(user, 2026-12-31)** A pasted key is assigned to a service only when its prefix belongs to one (`sk-ant-`, `sk-or-`, `sk-proj-`). A prefix several services list in `keyPrefix`, such as a bare `sk-`, is a `key-choice`: the form asks whose key it is and lists those services and **Other service**. The key is never tried against the candidates, because that would send it to other companies. Variable names, URLs and `curl` commands decide as before.

## D-setup-key-check

**(user, 2026-12-31)** **Save and continue**, **Add** and **Replace key** check the key once with the free `/setup/models/list` request, unless a listing of the same connection already succeeded. Only a refusal of the key (`key-rejected`, `key-missing`) stops the save, and **Save anyway** overrides it. An unreachable service, a timeout, missing permission or a service without a list doesn't.

- A failed `/setup/models/list` or `/test` carries `reason` (`key-rejected`, `key-missing`, `access-denied`, `model-not-found`, `http`, `timeout`, `unreachable`, `invalid-response`, `secret-missing`) and, where there is one, the provider's `status`. `/list` adds a bounded `detail` without the key.
- `ModelAttemptFailure.KeyRejected` also recognizes the 400 that xAI and Google send for a wrong key, for ordinary model requests too.
- A service whose model list is public names a `keyCheckPath` (OpenRouter: `/key`), which is asked first. Only its 401 counts.
- `providerFailure.ts` turns `reason` into a message in the interface language; the server's and the provider's own text go under **Details**. For a refused key it says what else to check, by the service the request named: the site for a service with two sites, that the key belongs to this service for another built-in one, or the API base URL for a written address (user, 2026-12-31).

## D-setup-replace-key

**(user, 2026-12-31)** Replacing a key is one step, outside the draft: `ReplaceKeyDialog` checks the new key and `SetupView.replaceProviderKey` saves it at once, leaving other unsaved edits in the draft.

- A saved key gets its new value in the same secret, so `models.yaml` doesn't change and no numbered copy appears.
- When something else uses that secret, the dialog lists it and offers to change the key everywhere (default) or only here. Only here stores a new secret and leaves the old one to the others.
- A key written in the file becomes a secret, and only that field is written to the saved file.
- Forms show **Saved key** with **Replace key**, never the `${secret:NAME}` reference.
- A conversation's refused key carries its `provider/model` (`SessionNotice.modelKey`). **Open model settings** then opens that provider's dialog, or the Model Sheet when the model has its own key. The embedded Chat opens Models without it.

## Tests

`mainHostSetupKeys.e2e.mjs` covers the choice, sites, check, replacement from a conversation in both modes, and shared secrets. `setupModels.test.mjs` covers recognition, `KnownModelsTests` the site rows and `SetupModelsRoutesTests` the reasons and `keyCheckPath`. `FOXWARM_SCREENSHOT_DIR` adds light, dark and phone screenshots.

# Unit: Model services' sites and API keys

Files: packages/webui/src/providerKeys.ts, packages/webui/src/modelsYamlConnections.ts, packages/webui/src/providerFailure.ts, packages/webui/src/components/MovedKeyChoice.tsx, packages/webui/src/components/MovedKeyNotice.tsx, packages/webui/test/providerKeys.test.mjs, packages/webui/src/components/ReplaceKeyDialog.tsx, packages/webui/src/components/ProviderFailureText.tsx, packages/webui/src/components/secretUsageText.ts, packages/webui/test/mainHostSetupKeys.e2e.mjs
Secondary files: packages/webui/src/setupModels.ts, packages/webui/src/components/AddProviderDialog.tsx, packages/webui/src/components/SetupView.tsx, packages/webui/src/components/ModelConnectionRow.tsx, packages/webui/src/management/NavigationRequests.tsx, dotnet/Foxwarm/Models/KnownModels.cs, dotnet/Foxwarm/Models/KnownModels/known-models.overlay.json, dotnet/Foxwarm/Models/SetupProviderRequests.cs, dotnet/Foxwarm/Models/ModelAttemptFailure.cs, dotnet/Foxwarm/Models/ModelCredentialRedactor.cs, dotnet/Foxwarm/Models/ModelConfiguration.Secrets.cs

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

- A failed `/setup/models/list` or `/test` carries `reason` (`key-rejected`, `key-missing`, `access-denied`, `model-not-found`, `http`, `timeout`, `unreachable`, `invalid-response`, `secret-missing`) and, where there is one, the provider's `status`. `/list` adds a bounded `detail`.
- A provider can repeat what it received. `ConfiguredModelRequests.SafeReason` therefore masks the key, header values and every secret either refers to, also behind a scheme (`Bearer …`) or cut off at the end of a body Main truncated. A header can have any name, so all count except a short list of harmless ones (`ModelCredentialRedactor`, the same list as `providerKeys.ts`). Setup answers and the recorded error of any failed attempt go through it. A key the provider itself shortened stays as sent, since providers mask keys that way.
- `ModelAttemptFailure.KeyRejected` also recognizes a 400 that refuses the key (xAI, Google), for ordinary model requests too. It reads only the error's own code fields and message, never the rest of the body, which can repeat the request; an error about a parameter or quota is not a refused key. Such a 400 moves a failover route to its next target like a 401.
- The check sends what the provider will receive after the save: a header that refers to the replaced secret carries the new key.
- The check names the declared `service`, also while the service table is unavailable. When nothing certain says where the key goes, the check is skipped; it never falls back to another company's default address.
- What the check found is shown on the provider row after the save, without a second request.
- Closing Add provider aborts a save that is still checking: no secret is stored and the draft stays as it was.
- A service whose model list is public names a `keyCheckPath` (OpenRouter: `/key`), which is asked first. Only its 401 counts.
- `providerFailure.ts` turns `reason` into a message in the interface language; the server's and the provider's own text go under **Details**. For a refused key it says what else to check, by the service the request named: the site for a service with two sites, that the key belongs to this service for another built-in one, or the API base URL for a written address (user, 2026-12-31).

## D-setup-key-address

**(user, 2026-12-31)** A key belongs to the addresses the saved file uses it at. `keyAddresses` lists them for every provider and model of that file, plus the connections the user entered or confirmed. `keysStay` is the one rule for every request Setup makes with a draft (Test connection, the listing Add models starts, a model's Test, completion in the YAML editor): each key it carries must already be used at that address. It judges the connection being sent, not the provider's name, so copies and models that inherit again are covered.

- `modelsYamlConnections.ts` is the only source of a connection: aliases and `<<` merge keys resolved as Main does, addresses exactly as written. Judging, confirming and sending (`connectionRequest`) all use it. Main's preview only fills in the app's default address, where an encoded slash stays encoded.
- A key without any known address was just written into the draft beside its address, and may be sent there.
- Headers count as keys with the exceptions above.
- Provider settings and a model's Connection ask in the same form (`MovedKeyChoice`): enter the new address's key, or keep using the saved one. Keys in headers or of single models need their own confirmation in Provider settings.
- An address changed in YAML shows `MovedKeyNotice` with **Keep using the saved key**. The answer holds for that address until the page is left.
- Saving the models configuration is the user's own decision and isn't blocked.

## D-setup-replace-key

**(user, 2026-12-31)** Replacing a key is one step on the saved configuration: `ReplaceKeyDialog` checks the new key and `SetupView.replaceKey` saves it at once. With unsaved changes the dialog doesn't open and Setup asks to save or discard them first, so nothing ever has to tell a draft from the saved file.

- A saved key gets its new value in the same secret, so `models.yaml` doesn't change and no numbered copy appears.
- A model with its own key uses the same dialog.
- The dialog lists every other use of that secret and offers to change the key everywhere (default) or only here. Only here stores a new secret and leaves the old one to the others. Uses are exact places (`at` in the secrets route: a provider's field, or a model's), so only the field being replaced is left out. They include a name that is referenced but not stored, and the Agent that owns the secret.
- The key can't be saved while the uses are loading. When they can't be read, the dialog says so and offers Retry.
- Where shared YAML (an anchor) prevents changing one place, only here isn't offered and no secret is created.
- Before anything is written, the saved file and the uses are read again. If either differs from what the dialog showed, nothing is saved: Setup loads the new state and asks the user to look and save again. If the address or the key's reference changed, the entered key is cleared, because it was meant for the address shown before. There is no server lock; the moment between this read and the write is accepted, and of two pages that replace the same key the later save wins.
- A new secret's name is one that neither the configuration nor the draft refers to, whether or not it has a value (`createKeySecret`).
- Setup never removes a secret it stored. Whatever Main answered, the file may be saved (a 400 can mean that only the final sync failed). Another try in the same dialog uses the same secret, so at most one stays unused.
- A provider with other keys (headers, single models) switches sites in Provider settings, which asks about them; this dialog says so.
- Another site needs its own key. The new key gets a new secret, and one save writes the site and the reference together, so the new site never gets the old key.
- A key written in the file becomes a secret, and only that field is written to the saved file.
- Forms show **Saved key** with **Replace key**, never the `${secret:NAME}` reference.
- A conversation's refused key carries its `provider/model` (`SessionNotice.modelKey`). **Open model settings** then opens the dialog for that provider, or for the model when it has its own key. The embedded Chat opens Models without it. Members don't get the button in either mode.

## Tests

`mainHostSetupKeys.e2e.mjs` covers the choice, sites, check, replacement from a conversation in both modes, shared secrets, changed and merged addresses, saves from another page, and an abandoned save. `setupModels.test.mjs` covers recognition, `providerKeys.test.mjs` addresses, uses and storage, `HttpErrorClassificationTests` refused keys and failover, `KnownModelsTests` the site rows and `SetupModelsRoutesTests` the reasons and `keyCheckPath`. `FOXWARM_SCREENSHOT_DIR` adds light, dark and phone screenshots.

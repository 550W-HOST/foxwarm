# Unit: WebUI Models platform view

Files: packages/webui/src/components/PlatformModelsSection.tsx, packages/webui/src/components/PlatformBudget.tsx, packages/webui/src/platformUsage.ts, packages/webui/src/components/ModelKeysCard.tsx, packages/webui/test/setupPlatformModels.e2e.mjs
Secondary files: packages/webui/src/components/SetupView.tsx, packages/webui/src/components/ManagementCenter.tsx, packages/webui/src/management/offered.ts, packages/webui/src/i18n/en/platformModels.ts, packages/webui/src/i18n/zh-CN/platformModels.ts

## Purpose

Management › Models for a hosted tenant whose deployment supplies [platform models](./hosted-platform-models.md): a switch between the read-only platform catalog with its weekly budget and the tenant's own models file, which the [Setup view](./webui-setup-view.md) edits. Without a platform catalog (file mode, or a hosted deployment without one) none of this appears and Models is the Setup view's Overview / YAML pair alone.

## D-setup-models-platform-switch

[2026-12-17, user request] With a platform catalog, Models starts its content with the shared [segmented control](./webui-small-components.md) (the one Management › Sessions uses for List / Timeline): **Platform models** / **Your own models**.

- **Platform view**: the budget card, the **Available models** card and the default model and aliases card. Platform models are read-only.
- **Own view**: the providers card with Add provider, the default model and aliases card, "Also in this file", and the Overview / YAML pair in the section header. That pair concerns only the tenant's file, so it shows only in this view.
- The platform view comes first. The last choice is browser-local (`foxwarm_models_source_v1`, `useModelsSource`), like other WebUI view choices, and also kept in page memory so the switch works when storage refuses the write. Settings search opens the matching half, also while the catalog answer is still pending: Platform models opens the platform view; Add provider and Models YAML open the own view.
- **Default model and aliases** (`ModelKeysCard`) is a tenant setting in the own file whose targets include platform keys, so both views show it. A platform-only user reaches it without visiting the own view. With platform models its default picker starts with **Platform default** (no `default:` in the tenant file). Its own choices come from the current YAML; a `/effective` preview only labels them while it was computed from exactly that text (`modelKeyChoices`), so a renamed or removed own model is never offered or saved.
- **Draft**: the switch unmounts no draft owner. The YAML text, its editor and undo history stay mounted, and [draft protection](./webui-setup-view.md#d-setup-save-feedback) is unchanged. The own view always shows the Save footer. The platform view shows it once the draft differs from the saved file, or while a save is running or its result is shown, so Save stays reachable after a change made in either view.
- Models waits for both `/setup/status` and the `/platform-usage` answer (data, 404 or failure) before rendering its content, so a hosted tenant does not see its own models first and then switch.

**Consistency with the provider cards.** The platform view uses the same `max-w-5xl` column, `rounded-xl` cards with a header row, and table language as the provider cards: a sunken header row, `text-xs` cells, the name in `font-medium` with a 16px family mark beside its first line, the key below it in monospace `text-[11px]`, and the long-context rate line in the same secondary `text-[11px]` style. Platform rows show only the family mark, from the catalog key per [D-setup-models-brand-marks](./webui-setup-view.md#d-setup-models-brand-marks); platform connections show no service mark. Numeric columns (context, input, cached input, output) are right-aligned with tabular figures. Context and long-context thresholds use the own tables' token format (`272K`, `1M`) in every language. The budget card (`PlatformBudget`) shows the spend against the budget, the reset time (`periodEnd` in the browser's time zone), a thin bar, what is left or a used-up notice, and when this week began (`periodStart`). A budget of 0 reads as unavailable.

## D-platform-budget-week

[2026-12-17 Cloud walkthrough, user-approved fix] With a platform catalog, "this week" means one thing in the WebUI: the tenant's budget week ([D-hosted-platform-budget](./hosted-platform-models.md#d-hosted-platform-budget)), not the calendar week. A tester saw Usage's This week cover Monday to Sunday while Models said the budget resets on another weekday, and could not tell which days the budget covers.

- Management › [Usage](./webui-system-view.md#usage-section) shows the same budget card as Models, titled as the weekly budget for platform models and noting that only platform models count toward it, since Usage totals also include the tenant's own models. It shows on every period.
- Usage's This week follows the budget week instead of Monday to Sunday: daily buckets from `periodStart` to `periodEnd`, cut at local midnight (`budgetWeekRange`), so the first and last days are partial. Usage's cost and the budget then cover the same requested interval but remain independent counters with different inclusion rules: the budget's `spentUsd` is settled from terminal wire usage, including charged failed attempts that have no ledger row, while the [usage ledger](./usage-overview.md) records successful requests of every model, including the tenant's own, and timestamps them when the journal writer runs, so a request settled just before a reset can land in the next week there. Usage's Agent filter narrows only the ledger figures. Neither is derived from the other.
- Rejected alternative: a separate budget line beside a calendar This week. It would leave two weeks on one page, which is the confusion being fixed.
- File mode and a hosted deployment without platform models (404) keep the calendar week and show no budget. Usage waits for the `/platform-usage` answer before asking for This week; a failed load falls back to the calendar week without the card.

## Behavior

- Management shares `/platform-usage` (`useManagementOffers`) between search, the Models badge and this section. It loads on entry and again on a settings status refresh. Every successful answer, from Management or Usage, replaces one page-wide snapshot (`refreshPlatformUsage`, `usePlatformUsageSnapshot`), so Models shows what Usage last read and the reverse. 404 or a non-JSON answer means no catalog. Another failure shows one alert above the own models, without the switch. Forced first run never requests it.
- `readPlatformUsage` keeps each model's label, key, context limit, cached/input/output prices and one `longContext` band (threshold, input and output). Other pricing fields are tolerated and not shown. The tenant model sheet preserves explicit cache-write, tool and long-context charges when editing base rates.
- `models.platformNameCollisions` from the status lists the names the platform reserves. The own view shows them, since they concern the own file.
- Models needs no attention when the own file exists without placeholder keys, or, with no own file, when platform models have a nonzero budget. `oobe: false` without an own file starts an empty tenant draft. Platform keys are read-only destinations in model pickers; the provider and alias forms reserve their provider names. Turn errors from an exhausted budget use the ordinary LLM error rendering; the composer shows no budget line, since the error already names the reset time and a line would need its own polling per Chat.
- The own view's empty provider list says that platform models already work and adding your own service is optional, and keeps Add provider, while the budget is above zero and not used up. With no allowance left, and in file mode, it keeps "No providers configured yet".
- Usage refreshes the snapshot itself (`usePlatformBudget`): on entry, again with each new usage report, and once the budget week ends. When that reset read fails or still returns the outgoing week (a browser clock ahead of the server), it checks again after 5, 15, 30, 60 and 120 seconds, then waits for the next report. A 404 is final. A charged failure without a successful request produces no `usage-changed`, so an open card can show the balance from before it until the next report or reload.
- Strings are in the `platformModels` catalog area.

## Function index

- `PlatformModelsSection` — the platform view's budget card and read-only model card.
- `PlatformBudget` — the budget card shared by the platform view and Usage (`usageView` adds the title and the scope note).
- `refreshPlatformUsage` / `usePlatformUsageSnapshot` (`platformUsage.ts`) — the page-wide platform usage snapshot and its refresh.
- `usePlatformBudget` (`platformUsage.ts`) — Usage's budget: undefined while loading, null without one; refreshes with each report and at the week's end, with bounded retries.
- `budgetWeekRange` (`usageOverview.ts`) — the budget week as Usage's daily boundaries.
- `ModelKeysCard` — default model, advisor and aliases over the tenant file, with own and platform keys as targets; shown by both views and hidden while there is nothing to choose.
- `modelKeyChoices` (`setupModels.ts`) — the card's concrete choices: own models from the current YAML (labelled by a preview only for that text), then platform keys.
- `readPlatformUsage` / `loadPlatformUsage` — parse and load `/platform-usage`; `null` where the deployment has none.
- `useModelsSource` / `readModelsSource` / `writeModelsSource` — the browser-local platform/own choice, kept in step across windows.

## Verification

- `setupPlatformModels.e2e.mjs` mounts the leaf view against a mock API: the platform view first (switch labels, budget, local reset time, prices, long-context line, family marks with no service mark, no own-file controls or Save, the default picker's Platform default), the own view and its editor above Save, the remembered choice across reloads, a default change in the platform view that shows Save and carries over, removing a platform-only file's last alias (saves `providers: {}`, Add alias stays), an exhausted budget with reserved names in Chinese, 404 (no switch, attention badge, the file-mode empty text), a zero budget and a failed load, and the own view's optional-service empty text. It also mounts Usage alone: the budget card in English and in Chinese with an exhausted budget, This week as the budget week (requested boundaries and chart days), and under 404 the calendar week without a card. `usageBudgetWeek.test.mjs` checks `budgetWeekRange` in a fixed time zone. `FOXWARM_E2E_SCREENSHOT_DIR` saves light and dark screenshots of both views, desktop and narrow, of file mode and of Usage's budget week in both languages.
- `mainHostModelsDraft.e2e.mjs` intercepts `/platform-usage` against a real Main server: the draft, Save and browser-unload protection across switches, a save from the platform view, and the remembered choice. `mainHostSetupModelsOverview.e2e.mjs` checks that file mode shows no switch.

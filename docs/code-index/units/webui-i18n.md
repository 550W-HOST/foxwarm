# Unit: webui-i18n

Files: packages/webui/src/i18n/core.ts, packages/webui/src/i18n/react.ts, packages/webui/src/i18n/format.ts, packages/webui/src/i18n/types.ts, packages/webui/src/i18n/index.ts, packages/webui/src/i18n/en/index.ts, packages/webui/src/i18n/zh-CN/index.ts, packages/webui/src/i18n/glossary.md, packages/webui/src/components/LanguageSettings.tsx, packages/webui/scripts/check-i18n.mjs, packages/webui/src/i18n/locale.ts, packages/webui/src/i18n/bootText.ts, packages/webui/src/i18n/standalone.ts, packages/webui/src/i18n/commandCopy.ts, packages/webui/src/i18n/zh-CN/commands.json, packages/webui/src/operator/text.ts
Secondary files: packages/webui/src/i18n/en, packages/webui/src/i18n/zh-CN, packages/webui/src/main.tsx, packages/webui/src/components/SetupView.tsx, packages/webui/src/usageCost.ts, packages/webui/src/runtimeStatus.ts, packages/webui/src/activity.ts, packages/webui/src/usageOverview.ts, packages/webui/src/systemTimers.ts, packages/webui/src/systemWebhooks.ts, packages/webui/src/textRedaction.ts, packages/webui/src/agentCreation.ts, packages/webui/src/boot.ts, packages/webui/src/components/dragAccessibility.ts, packages/webui/src/bootPreload.ts

## Purpose

WebUI localization: the browser-local language choice, the message catalogs (English bundled, Simplified Chinese loaded on demand), `t` with typed keys and placeholders, and locale-aware formatting. UI areas move onto the catalogs one at a time; areas not extracted yet stay English in every language.

## Function Index

| Symbol | File | Role |
| --- | --- | --- |
| `t(key, params?)` | core.ts | The active language's message with `{name}` placeholders filled; plural messages pick a form from `count` through `Intl.PluralRules`. Missing translations use English. |
| `initializeLocale()` | core.ts | Resolves the language, loads its catalog and sets `<html lang>` before `main.tsx` renders; follows `storage` events and `languagechange`. |
| `setLocalePreference(choice)` / `getLocalePreference()` / `getLocale()` / `subscribeLocale(listener)` | core.ts | The stored choice (`auto`, `en`, `zh-CN`), the active language and change notification. |
| `resolveLocale(choice, languages)` / `localeForLanguage(language)` / `currentLocale()` | locale.ts (re-exported by core.ts) | The resolution rules below, without any catalog; `currentLocale()` reads the stored choice and the browser language now. |
| `standaloneText(english, translations)` | standalone.ts | `text`, the stored language choice, refresh and date formatting for a standalone page that bundles its own areas (the operator console, the account pages). |
| `text(key, params?)` / `setConsolePreference(choice)` | operator/text.ts | The operator console's `t` over the `operator` and `language` areas, and its stored language choice. |
| `bootText(key, params?)` | bootText.ts | Startup and recovery screen text from the `boot` area alone, for the inline boot script and the reload confirmation. |
| `useDragAccessibility()` | components/dragAccessibility.ts | dnd-kit's screen reader instructions and drag announcements from the catalog, for the workbench `DndContext`s. |
| `LOCALE_NAMES` | core.ts | Each language named in its own language. |
| `useI18n()` / `useLocalePreference()` | react.ts | Subscribe a component to language changes; return `t`, `rich` (placeholders filled with elements) and the locale, or the stored choice and its setter. |
| `formatRelativeTime` / `formatAge` / `formatDuration` / `formatPhraseDuration` / `formatDetailedPhraseDuration` / `formatDateTime` / `formatEventTime` / `formatCount` / `formatCompactCount` / `formattingLocale` | format.ts | Relative time (`Now`, `5m ago`, then the date), compact age, running duration, a duration inside a phrase (with exact milliseconds for timing tooltips), dates and times, counts, and the one K/M short form of token and other large counts. |
| `Message` / `Translation<Source>` / `MessageArgs<M>` | types.ts | Catalog value types; the parameters of `t` derive from the English template. |
| `PlainMessageKey` | core.ts | Keys whose message takes no parameters, for label tables indexed at runtime (`Record<string, PlainMessageKey>`). |
| `LanguageSettings` | LanguageSettings.tsx | The Language control in Management › Appearance. |
| `checkCatalogs()` | scripts/check-i18n.mjs | Catalog completeness check, also run by `npm run check:i18n`. |

## Design Decisions

### D-webui-i18n

[2026-12-03] User request and decisions; coordinator decisions are marked. **Scope:** generic framework capability for the browser WebUI, in English and Simplified Chinese (`zh-CN`). Not included: model-facing text (tool descriptions, prompts, notifications, Task usage lines), Code/VS Code (it has its own localization), error text produced by the backend (shown as received; a later phase), the website, and hosted-only surfaces, which the hosted branch translates itself (coordinator decision).

**Language selection** (user decision): a browser-local choice in WebUI settings, otherwise the browser language, otherwise English; there is no server-configured default language. The browser language is the first entry of `navigator.languages`; any `zh*` tag maps to `zh-CN`, everything else to English (coordinator decision). The choice is stored in `localStorage` under `foxwarm_locale_v1` (`en` or `zh-CN`; `Follow browser` removes the key). Management › Appearance holds the `Language` control with `Follow browser`, `English` and the Chinese option, each language named in its own language, beside the other browser-local appearance choices ([D-webui-settings-placement](../modules/webui.md#d-webui-settings-placement)); there is no other entry point.

**Switching and fallback:** the language resolves once before the first render, so a Chinese page never flashes English. A change applies live without a reload, in this window and, through `storage` events, in other windows and embedded roots of the same origin; a `Follow browser` page also follows `languagechange`. `<html lang>` names the active language. The English catalog is bundled; the Chinese catalog is a separate chunk imported only when Chinese becomes active, so English pages never download it; if it fails to load at startup, startup recovery handles it like any other missing chunk. An inline step in the built HTML preloads the catalog the page will use, chosen with the same `locale.ts` rules, so it downloads alongside the entry chunk ([startup preload](./webui-fox-loaders.md#startup-preload)). A key missing from the Chinese catalog shows its English message with English plural rules. The startup and recovery screen, including the new-version notice, is drawn by the inline boot script before any app chunk loads, so it bundles only the two `boot` area files and resolves the language with the same rules (`locale.ts`) each time it shows text, following a choice made later in the app.

**Catalogs:** English area files are the source of truth. `t` accepts only their keys, and a message with placeholders requires exactly its parameters, both checked by `tsc`; a translation file may omit keys (runtime fallback) but may not add any. `npm run check:i18n` (also run by CI) requires every English area to have a translation with exactly its keys and placeholders, every key to start with its area name, both indexes to include every area and every English key to be referenced literally in the source, so an extracted area is complete in Chinese.

**Formatting:** words of formatted values come from the catalog (`format.*`). Numbers, dates and times use `Intl` with the formatting locale: while the UI is English, the browser's own English variant when it lists one (so `en-GB` keeps its date order), otherwise `en-US`; while the UI is Chinese, `zh-CN`. Token counts and model capacities (usage totals and pies, the Session inspector, timeline badges, compaction details, the context overview, model context and output limits) use `formatCompactCount`: `en-US` compact notation with one decimal (`950`, `12.3K`, `1.2M`) in every UI language (coordinator decision, 2026-12-21: developers read token counts, context windows and per-1M prices as K/M in Chinese too), so one page never mixes two abbreviations. The turn rail's four-glyph cap abbreviates the same way. `usageCost.ts` keeps its `$` amounts and precision rules; only the ` USD` suffix is a catalog entry. Time zone names come from `Intl` too, except Chinese cities, which browsers don't carry: `zh-CN/timeZoneCities.json` is generated CLDR data, not a catalog (`check:i18n` reads only `.ts` areas), loaded as its own chunk ([space time zone](./webui-management.md#space-time-zone)).

**Glossary** (user decision): Agent stays `Agent`; Node, Session, Task, Tool and Skill use the Chinese terms the user chose, matching the Chinese website. `src/i18n/glossary.md` holds these terms, the further terms used so far with their source (website or proposed) and the copy style. **Tests:** headless Chromium reports `en-US` whatever the host locale and no fixture stores a language, so existing English selectors stay valid

## Extracted areas

| Area file | UI |
| --- | --- |
| `sidebar` | Brand row controls, navigation row, collapsed rail, the global settings split button and its menu, the New session triggers, the mobile home tabs and tools menu |
| `management` | Management Center navigation, groups, settings search, badges, section actions and channel status |
| `appearance` | Management › Appearance: shared instance identity and device controls for themes and loading animations |
| `nodes` | The Nodes popover, Node status badges, launch tooltips and availability reasons (shared with Management › Nodes), the running-terminal list and the kill confirmation |
| `sessionList` | Search, toolbar, display and Fields menus, section and group headers, tree controls, row tooltips and labels, the row context menu and its rename/archive/delete dialogs, alerts, `Show N more`, empty states, the question hint |
| `sessionRow` | Normal and Detailed row content, question labels |
| `runtimeStatus` | Runtime status labels (the rows' status text, also used by Chat) and the rows of Chat's runtime details popover |
| `system` | System page frame, section tabs and subtitles, Sessions section (filters, rows, inspector, timeline switch), the token usage pie |
| `systemAgents` | Management › Agents: rows, inspector tabs (Overview, Prompt, Skills, Rules, Settings), prompt layers, skills and New skill, rule layers (the Rules list is shared with Setup's tool authorization panel), deletion |
| `agentCreation` | New session / New agent dialog, its validation messages, the shared Agent settings fields, permission choices and summaries |
| `systemOverview` | Management › Overview: inputs, the Main server's Session rows and hubs, targets, the selected Session's trace, Latest and the counters |
| `systemNodes` | Management › Nodes table, cards and row actions |
| `nodeSetup` | New nodes dialog (platforms and methods, Browser and Android steps, pending approvals), its reconnect mode for an existing Node and Node deletion |
| `systemTimers` | Management › Timers and the Session inspector's Timers section: filters, schedule text, run outcomes, inspector, editor |
| `systemWebhooks` | Management › Webhooks: summary, verification and action labels, deliveries, inspector |
| `proposals` | [Proposals](./webui-proposals.md): list, detail, decisions, review settings and runs, a Session's review bar, and the review actions of the Session menu and compaction cards |
| `systemUsage` | Management › Usage: periods, groupings, purposes, totals, charts, tables, text redaction statistics and failure reasons |
| `systemActivity` | Management › Activity: periods, kinds, outcomes, sources, initiators, approval and rule labels, scope chips, rows and details |
| `tasks` | Tasks list, Board, filters, details, comments, owner changes, the New task dialog, and the Task status labels (`taskStatusLabel`) also shown by the status bar's task preview |
| `globalSearch` | [Global search](./webui-global-search.md): the sidebar search field, the rail tooltip, the palette's groups, rows, states and key hints |
| `historySearch` | Search tab and mobile Search page: box, scope chips, result cards, availability hints, range rows, errors |
| `chat` | The Chat frame: header, connection and history notices, find in chat, Code launch, usage totals, the sent version and debug dialogs |
| `timeline` | Timeline cards: messages and their actions, time separators, runtime-switch line, activity and usage badges, reasoning, system events, context blocks and compaction, commit markers, model threads, Session messages and Task cards, web search, files, images, pasted text, special blocks, the frame of charts and interactive previews |
| `tools` | Tool cards, exec and file links, diffs and tool results |
| `fileViewer` | The [file viewer](./webui-file-viewer.md) and the file-link menu |
| `questions`, `approvals` | The question and approval dock, question cards and answer bubbles, approval state on tool cards |
| `composer` | Input, attachments, speech input, slash commands, the model and effort selector, runtime switching and its confirmation dialog, the execution Node picker |
| `status` | Chat's status row: send and control progress, queued messages, running commands, the rotating playful captions |
| `sessionMenu`, `contextScrollbar` | The Session options menu; the context overview beside the timeline |
| `sequence` | The Session sequence view |
| `workbench` | Tabs, panes, the tab menu, the terminal create menu, the workbench status bar, drag announcements and the Node target labels |
| `sessionSelector`, `editor` | The Session picker used in forms; the shared code editor |
| `operator` | The hosted operator console (`src/operator`, a standalone page on the operator origin). It bundles only this area and `language`, resolves the language with `locale.ts` and has its own language selector; see [the console](./hosted-operator.md#console). |
| `accounts` | The Foxwarm Cloud account pages (`src/accounts`, a standalone page on the account origin). Like the console, it bundles only this area and `language` and has its own language selector; see [account pages](./hosted-accounts.md#account-pages). |
| `notifications` | Management › Notifications: browser permission, question notification modes and the idle-notification hint |
| `members` | Management › Members: the section, members and invitations, the invite form, confirmations and the backend's refusals |
| `agentTransfers` | [Management › Agent transfers](./webui-agent-transfers.md): export, progress and the export's report, frozen Agents and Unfreeze (also used by Management › Agents, the session list and New session), and the backend's refusals |
| `agentTransferImport` | [Agent import](./webui-agent-transfer-import.md) in Management › Agent transfers, where the server offers it: the section, upload, preview, review, import progress and receipt, and the import's refusals |
| `platformModels` | Hosted Management › Models: the platform models section, budget and reset, the own-models heading and reserved-name diagnostics; [structured platform refusal summaries](./webui-runtime-status.md) in Chat and retry details |
| `login` | Standalone sign-in, setup-token errors and the one-time access token. The generated page embeds only this area in both languages; with JavaScript disabled it shows both no-script messages. |
| `previews` | Management › Nodes › Ports, preview grants, and the preview-enter page |
| `boot` | The startup and recovery screen and the reload confirmation |
| `format`, `common`, `language` | Formatting words, shared words, the Language setting |
| `simple` | [Simple mode](./webui-simple-mode.md): the first-run mode choice, the header, sidebar and account menu, background work and reminders, progress cards, the background-work view, Settings, the mode switch in the UI settings menu. Copy for non-technical users without Session, Agent, Node or Task wording |
| `setup` | [Management › Models](./webui-setup-view.md): Overview, redundant-setting cleanup review, model override sheet, provider settings dialog, add-provider flow and first-run connect screen |
| `connections` | Management › Connected services: the list, its actions and notices, and the dialog after returning from Cloudflare |
| `mcp` | Management › MCP: the server list, connection and sign-in status lines (each one sentence around the server's own reason), the row menu and delete confirmation, the server form |
| `toolAuthorization` | Management › Tool authorization: the policy editor, absent and invalid states, save feedback and the expanded-rules preview |
| `secrets` | Management › Secrets: saved and missing secrets, their usage lines and row actions, Add secret, Detected values and the key-file note |
| `logs` | Management › [Logs](./webui-logs.md): the toolbar, line count, located time and empty states |
| `terminal` | [Terminal](./webui-terminal.md) tabs and panel: the header status, Node and PID, reconnect, fallback errors, the Web keyboard's word labels and clipboard feedback |

Main's Code placeholder (`/vscode-web` without assets) is served outside the bundle, so it carries English and Chinese and picks one by the same rule ([Code services](./code-services.md)). The login form validates in the page (`novalidate`), so an empty submit shows the localized message instead of the browser's bubble. A count in an English message uses plural forms even where Chinese has none; a summary with several counts composes per-count messages (`systemWebhooks.summary.*`, `systemOverview.counter.*`).

User `/` command descriptions are the exception to server text: Main sends the registry's English user copy with a `copyKey`, and in Chinese the slash menu shows `zh-CN/commands.json` (`i18n/commandCopy.ts`, loaded only for Chinese), falling back to the server text. Each entry records the English it translates; `check:i18n` derives the expected entries from `CtlCommands.json` (user commands, their user parameters, nouns with user commands, and `/help`) and reports missing, extra and outdated ones. `/help` output in a conversation, Telegram's command menu and ctl/CLI help stay English. Other backend errors keep the server's `error` text; a frequently met one gets a stable `code` that the WebUI maps to a catalog message, as members, Agent transfers and model failure kinds do.

In extracted areas these stay as they are in every language: content from the model, tools, Sessions and the backend (messages, tool names, arguments and results, error text received from the server, Session and model names); protocol names shown as tags (system message kinds such as `event` or `wait-timeout`); compact unit-letter durations in standalone timing badges (tool cards, usage badges, the sequence view: `5m3s`, `450ms`), while a duration inside a translated phrase uses the localized `formatPhraseDuration` (`Elapsed 7m 3s`); key names in shortcuts (`Ctrl+Enter`); LaTeX and Mermaid source labels; `ctl` command syntax; and the debug snapshot's JSON.

## Extracting another area

1. Add `en/<area>.ts` (`export default { '<area>.<name>': 'English', ... } as const`) and include it in `en/index.ts`. Plurals are `{ one, other }` objects selected by `count`.
2. Replace the area's visible strings, tooltips, `aria-label`s and frontend-authored alerts with `t('<area>.<name>', params)`. Components call `useI18n()` (also when they only show text from a helper that calls `t`), so a language switch re-renders them. Keep keys literal in the source, or in `as const` key maps, so the check finds them.
3. Add `zh-CN/<area>.ts` typed `Translation<typeof en>` and include it in `zh-CN/index.ts`; follow and extend `glossary.md`.
4. Run `npm run check:i18n`, `tsc`, the area's tests (in English, unchanged) and extend a Chinese rendering test. A browser test that checks which language shows takes its expected text from the catalogs (`test/i18nCatalog.mjs`: `text(key, params)` and `pattern(key, params)`), so copy edits don't break it.

## Open Questions

- Backend error text, the workbench tab titles and the remaining dialogs are English until their batches. Within the extracted areas, the Session inspector's wait target (`waitingFor`), rule action values (`allow`, `deny`, `ask`) and redaction detector labels stay as stored.

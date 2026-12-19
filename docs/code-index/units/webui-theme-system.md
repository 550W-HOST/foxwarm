# Unit: WebUI theme system

Files: packages/webui/src/theme/manifest.ts, packages/webui/src/theme/builtins/index.ts, packages/webui/src/theme/builtins/shared.ts, packages/webui/src/theme/builtins/default.ts, packages/webui/src/theme/builtins/foxwarm.ts, packages/webui/src/theme/builtins/vector.ts, packages/webui/src/theme/builtins/catppuccin.ts, packages/webui/src/theme/builtins/550a.ts, packages/webui/src/theme/storage.ts, packages/webui/src/theme/runtime.ts, packages/webui/src/theme/browserChrome.ts, packages/webui/src/theme/useTheme.ts, packages/webui/src/theme/integrations.ts, packages/webui/src/theme/index.ts, packages/webui/src/components/ThemeManager.tsx, packages/webui/index.html, packages/webui/src/index.css, packages/webui/tailwind.config.js, packages/webui/test/themeSystem.test.mjs, packages/webui/test/tokenUtilities.test.mjs
Secondary files: packages/webui/src/components/ThemeWorkbenchPreview.tsx, packages/webui/src/components/ThemeWorkbenchPreview.css, packages/webui/src/main.tsx, packages/webui/src/components/GlobalUiSettingsMenu.tsx, packages/webui/src/components/SetupView.tsx, packages/webui/src/components/TerminalView.tsx, packages/webui/src/components/SimpleCodeEditor.tsx, packages/webui/src/components/SpecialBlock.tsx, docs/webui-themes.md, README.md

## Purpose

Defines the portable, browser-local WebUI theme contract, built-in registry, persistence and migration behavior, document-level runtime, Setup management UI, semantic CSS/Tailwind bridge, and renderer adapters.

## Public contract

- `ThemeManifest` is a strict version-3 JSON manifest with one complete `light` variant and one complete `dark` variant. Version-1 and version-2 theme files are rejected rather than assigned guessed values for new semantic roles.
- Each variant supplies semantic colors—including dedicated `tool*`, syntax-role, and diff foreground families—typography, role-specific geometry, effects, a bounded composition recipe, a procedural background pattern, a bounded display effect, and a bounded `componentTreatment` (`standard` or `console`).
- `validateThemeManifest`, `parseThemeManifestJson`, and `serializeThemeManifest` validate and canonically serialize the portable file format.
- `BUILTIN_THEMES` contains eight immutable built-ins in the reserved `foxwarm.*` namespace, with one source file per built-in. The colored console remains `foxwarm.550a`; the achromatic machine-console variant is `foxwarm.550a-mono` (`550A Mono`).
- `initializeThemeRuntime`, `setThemeSelection`, `subscribeThemeRuntime`, and `getThemeSnapshot` expose the external runtime store; `useTheme` is its React adapter.
- `themeVariantCssVariables` provides the semantic CSS-variable projection. `terminalThemeFromSnapshot`, `codeEditorThemeFromSnapshot`, and `mermaidThemeFromSnapshot` adapt the same resolved variant to third-party renderers.

## Behavior

- Foxwarm (`foxwarm.foxwarm`) derives both variants from Default, overriding colors only. Default typography, geometry, composition, effects, and background/display recipes remain intact. Warm orange accents sit on warm-neutral light surfaces and neutral-charcoal dark surfaces; status and syntax families remain distinguishable.
- Vector retains `foxwarm.vector` and adapts VS Code Modern light/dark neutral editor and chrome palettes, system-font controls, blue emphasis, and no grid. Catppuccin adds `foxwarm.catppuccin` with official Latte/Mocha base hues, Mauve emphasis, softly outlined cards, and tinted user messages. Light-mode status foregrounds are darkened for small-label contrast. Both remain ordinary V3 data; no component branches on their IDs. Other built-ins retain their palettes. Compact control/composer typography and radii are manifest values; [Workbench text controls](./webui-workbench.md#d-workbench-text-controls) owns the common rendering contract.

- The HTML bootstrap reuses the same selection reader, built-in registry, and strict custom-manifest validator to inline startup colors without external assets or a persisted palette cache; its lifecycle is owned by [HTML startup and fox loaders](./webui-fox-loaders.md). `main.tsx` then initializes the complete selected theme before rendering React. The runtime applies the complete selected variant atomically to the document root.
- Light/Dark family IDs are independent browser-local preferences. `auto` follows `prefers-color-scheme` and activates the corresponding family/variant live; manual `light`/`dark` retains both choices. `selection.themeId` in the runtime snapshot identifies the resolved active family. `setThemeForMode` updates one choice without switching color mode. Preview variant changes do not change the active theme.
- V1/V2 selection preferences migrate to `foxwarm_theme_selection_v3`, seeding both choices with the prior family ID. Separate V3 keys prevent older live bundles from overwriting the pair. V1/V2 custom manifests are not migrated; their original storage remains preserved and unsupported packages are reported. An unavailable choice renders Default without erasing either stored ID.
- Custom manifests are local to the current browser. Storage is bounded to 32 themes; malformed entries are skipped without breaking the built-in registry.
- Import validates before writing, rejects reserved IDs, and requires explicit replacement on ID conflict. Export is canonical JSON. Import opens its preview without applying it; explicit Use for Light/Dark updates only that slot. There is no clone UI. Deleting a custom theme atomically resets only slots referencing it to Default.
- Validation rejects unknown keys, incomplete variants, non-hex colors, arbitrary CSS/selectors/scripts, URLs, and unbounded string/numeric values. Core text/surface pairs produce contrast warnings.
- Appearance uses palette-driven workbench preview cards with names below. Auto shows Light/Dark columns; manual mode shows one. Language, color mode and Import share the `appearance-control` frame. The theme's minimum control height includes the border and padding around each group. Import stretches to the mode group's height on a shared row, and both can wrap on narrow screens. Inner segments and card buttons keep selection and keyboard focus cues inside a single outer border. Card bodies apply to their own Light/Dark slot immediately; a separate sibling preview button opens a portaled modal with local variant inspection, explicit per-mode application, export, and custom-only delete. The modal traps keyboard focus, closes on Escape/backdrop, makes background content inert, and restores opener focus (or a stable mode control after deletion). A theme removed in another window also closes its open preview and releases background inertness and focus. Registry management does not require a shared dropdown/footer strip. Grid thumbnails use a compact schematic with a quiet rail, blank tab shape, one user fill, one reply stroke, one tool swatch, and an empty composer shape. Their variables are projected locally from the candidate variant and never borrowed from the active app. The grid uses compact 128px-minimum cards, a bounded gallery width, two columns on narrow containers, and low-height swatches; preview actions share the caption row rather than covering the drawing; modal content uses the separately owned [detailed preview scene](./webui-theme-workbench-preview.md) with local variant variables and fixed sample text.
- Setup and Architecture use the same page-depth contract: their root workspace reads `canvas`, primary panels read `surface`, and nested controls may use raised/sunken roles. Setup does not substitute `surfaceSunken` in light mode or `canvasEdge` in dark mode.
- V3 chrome roles independently bind Sidebar, tab strip, active-tab/common content header, and the status-item interaction base. The full status bar remains transparent; hover and open-item highlights remain local to their controls. Solid-accent controls consume `accentText`; generic inverse text remains independent. Built-in authoring helpers derive the new fields from the former bindings for unchanged families, but validated/imported manifests must supply them explicitly.
- Geometry, type size, control height, elevation and duration reach components through the `fw` token utilities ([D-webui-token-utilities](#d-webui-token-utilities)).
- Semantic `--foxwarm-color-*` variables back `fw-*` Tailwind utilities and non-utility CSS. Components do not branch on a theme ID. Completed tool cards, tags, response separators, action controls, and ContextScrollbar activity segments all consume the same `tool`, `toolSurface`, `toolSurfaceStrong`, and `toolBorder` family; actual success notifications continue to consume `success*`. Lightweight code highlighting consumes explicit `syntax*` roles, while diff counts, headers, and refined tokens consume `diffAddedText`/`diffRemovedText` rather than borrowing accent/warning status colors.
- Semantic `*Surface` and `*SurfaceStrong` tokens carry the theme's named colors, including any alpha intentionally supplied by the manifest. Standard treatment may apply stable component-owned opacity composition for its established translucent visual grammar. Console treatment consumes named Tool status, Reasoning, and System surface pairs as final colors so a portable console theme is not diluted a second time; neutral console cards use the treatment's panel/hover pair because the manifest intentionally has no `neutralSurfaceStrong` field.
- Inline code in Markdown is marked by a fill, never by quote characters: Typography's generated backticks are disabled in `tailwind.config.js`, and `index.css` gives inline code the same padding and radius on every `.foxwarm-markdown` surface. Assistant replies and communication cards use `--foxwarm-inline-code-fill`, which `themeVariantCssVariables` derives from `inlineCodeSurface`: the token itself when its contrast with `assistantSurface` is at least 1.15:1, otherwise `assistantSurface` mixed with 12% `inlineCodeText`. Reasoning, context-block and question surfaces, and the console treatment (whose input-colored fill is close to the message surface), add a 10% tint of the code's own text color. Answers shown in a user bubble keep the bubble's text color on an 18% darker shade of the bubble, overriding the console fill.
- `componentTreatment` is a small declarative treatment selector, not arbitrary CSS. Both 550A variants select `console`; an exported and reimported manifest selecting `console` follows the same rendering path.
- Console treatment gives buttons, links and labels the manifest's `transitionMs` duration and a press offset. Controls without a Tailwind `transition-*` class of their own animate only the visual properties of Tailwind's `transition` (colors, opacity, shadow, transform, filters); a zero-specificity rule lets explicit classes keep their property lists. Inherited visibility and layout therefore never animate: a menu or popover that is measured hidden and placed before paint (Nodes menu, ContextMenu, Select) shows clickable controls from its first frame.
- `composition` independently selects bounded density (`compact|comfortable|airy`), card (`flat|outlined|elevated`), header (`integrated|banded|tab|plate`), control (`plain|soft|pill`), separator (`rail|line|segmented|chevron|chevron-right`), label, and icon recipes. Runtime exposes these choices as document data attributes; generic CSS recipes consume them without theme-ID branches. Real-tool tags explicitly retain their original label case under every label recipe; non-tool tags keep the selected treatment (identity owner: [webui-chat-shared](./webui-chat-shared.md)).
- Role-specific radii and card gap/inset values let message bubbles, thread cards, controls, tags, and the composer develop separate silhouettes and balanced internal rhythm. Procedural `grid`, `dots`, `lines`, and `scanlines` patterns remain URL/asset-free.
- Chevron/rounded thread treatments clip standalone cards, but an expanded historical tool-group card leaves overflow visible so nested member paint outside a member card is not clipped; the group header keeps its normal rounded-top card geometry.
- Console Tool header surfaces use the tone marker on the header itself, not a status class inherited from an enclosing Tool card. An outer neutral group therefore cannot recolor nested success/error headers; integrated and plate header recipes keep their intentional transparent treatment.
- Timeline hover affordances have direct owners: assistant/tool top actions respond to their own card, thread strokes to their own direct card/button, and image overlays to their own image button. Hovering a nested child still hovers its ancestor and may activate the ancestor’s own affordance, but does not activate unhovered descendants or siblings. Keyboard focus retains the owning controls and visible disclosure; SpecialBlock controls retain their independent hover/focus behavior.
- `displayEffect` is separate from flat canvas `backgroundPattern`. Its bounded `crt` recipe scopes an above-content raster/mask plus glass layer to the Chat display region, derives textures locally, keeps navigation controls and ContextScrollbar above the overlay, and disables refresh-roll animation under `prefers-reduced-motion`.
- xterm updates its palette when the runtime theme changes. Each CodeMirror editor reconfigures its generated theme (colors, syntax highlighting and code font), and a lazily created editor starts from the current snapshot. Mermaid receives per-render variables from the active variant.
- Cross-window `storage` events, system color-mode changes, and local changes converge through the same runtime store and theme-change event.

## Persistence keys

- `foxwarm_theme_selection_v3` — `{ version: 3, themeId, lightThemeId, darkThemeId, colorMode }`; `themeId` is the last active choice retained for compatibility. V1/V2 selection keys are read-only migration inputs.
- `foxwarm_custom_themes_v3` — bounded validated version-3 custom manifest registry; older registry keys remain preserved and are not read as V3 packages.
- `themeMode`, `foxwarm_ui_theme_style_v1` — read-only legacy migration inputs.

### D-compact-theme-gallery

[2026-10-16] Desktop and mobile share small, low-height abstract theme swatches with few lines, rather than scaled-down detailed UI diagrams. Narrow containers show two columns. Theme names and the independent preview action share the caption row. Direct selection, modal inspection, import/export/delete, per-mode choices, and local palette projection retain their existing behavior; the detailed modal scene is unchanged.

## Tests

- `themeSystem.test.mjs` covers the built-in registry, built-in validation, canonical round trips, strict rejection, legacy/current selection retention, V3 chrome and accent-foreground projection, V2 manifest rejection and preserved migration inputs, bounded custom install/conflict/replace/export/delete, reserved IDs, both 550A palettes, and portable console clone equivalence.
- Setup E2E covers Appearance-tab selection, treatment activation, export/reimport/delete, and keyboard tab behavior. Production workbench probes cover cross-window selection and deletion cleanup, independent Auto choices, live system switching, reload retention, non-applying previews/imports, modal focus/return, custom deletion from an inactive slot, narrow previews, and synthetic imported chrome/foreground wiring.
- `tokenUtilities.test.mjs` checks that every variable a token utility reads is projected by the runtime for every built-in variant or derived in `index.css` from projected variables, that size keys don't collide with color names, the compiled declarations, and the coarse-pointer values.
- Settings-menu E2E asserts that the compact menu contains color mode only.
- Existing Code overlay, editor, terminal, Mermaid, and component E2Es protect integration surfaces.

## Design decisions

### D-webui-theme-manifest-safety

**Directly requested portability goal with an approved declarative design.** Themes must travel as data rather than executable styling packages. Semantic tokens and bounded treatments implement that scope; version validation also protects existing import/export consumers.

[2026-09-03] Portable themes are declarative data, not executable styling packages. A manifest must be versioned, strictly validated, complete for light and dark, and limited to documented semantic tokens and bounded treatment options. Arbitrary CSS, selectors, scripts, and remote assets are outside the contract.

### D-webui-theme-runtime-parity

**Directly selected constraint on [portable theme data](#d-webui-theme-manifest-safety).** Built-ins must exercise the same machinery as imported packages. Shared projection and treatment recipes implement that constraint; a hardcoded theme-ID branch would defeat the portability goal even if it fixed one preview.

[2026-09-03] Built-in and imported themes use the same manifest validation, resolution, CSS-variable projection, component-treatment path, and renderer adapters. A component must not test for `foxwarm.550a` or another theme ID to decide how to render.

### D-webui-theme-controls

[2026-09-03; updated 2026-10-14] Theme-family management belongs in Setup's Appearance tab. Auto exposes independent Light and Dark choices; manual mode exposes its corresponding choice. Card bodies apply directly; a separate preview action opens a modal for non-applying inspection, explicit per-mode application, export, and custom-only deletion. Clone is omitted until a theme editor gives it a meaningful use. The compact global UI menu contains only that frequently changed color-mode control and does not duplicate theme-family/file operations.

### D-webui-theme-local-ownership

**Governing persistence constraint; browser-local ownership was selected for [portable themes](#d-webui-theme-manifest-safety).** Theme choices remain separate from instance/Agent configuration. Local storage and selection migration implement that lifetime; visual customization does not authorize server or Session state changes.

[2026-09-03] Theme packages and the current selection remain browser-local preferences. They are not instance configuration, server data, or Agent state.

### D-webui-theme-final-surfaces

**Derived renderer design for [portable manifests](#d-webui-theme-manifest-safety) and [runtime parity](#d-webui-theme-runtime-parity).** Treatment-owned final colors prevent double composition. Named built-in palettes reflect selected visual designs; individual CSS values are mechanisms. The [current V3 chrome contract](#d-webui-theme-v3-chrome) supersedes earlier version-stage descriptions, without changing existing selection identity.

[2026-09-03] Surface composition is treatment-owned. Standard treatment retains its established component opacity layers. Console treatment treats named Tool status, Reasoning, and System surface pairs as final colors because a portable console manifest may already encode intentional translucency; applying the standard opacity layer again would make those cards depend incorrectly on their parent background. Neutral console cards use the bounded treatment-level panel/hover pair rather than adding a manifest field or branching on a theme ID. Console Reasoning must use `reasoningSurface`/`reasoningSurfaceStrong`, not generic panel/hover aliases, so imported themes can choose a distinct reasoning palette.

[2026-09-06] Theme schema V2 separates ordinary tool-operation color from success status through the required `tool`, `toolSurface`, `toolSurfaceStrong`, and `toolBorder` family. Tool cards, ToolTags, tool controls, separators, and ContextScrollbar activity use that family across both component treatments. Default explicitly preserves its historical success-colored tool values, while redesigned and imported V2 themes can coordinate tools with their own palette. V1 theme files are rejected with validation details rather than guessed or conditionally migrated. This avoids theme-ID and treatment conditionals while keeping Default pixel-compatible.

[2026-09-06] V2's visual grammar was expanded before publication rather than creating a migration-bearing V3. Density, surface/header/control/separator recipes—including a borderless role-tinted `plate` header—role-specific geometry and card gaps, label/icon treatment, elevation, and safe procedural patterns complement semantic color. Imported manifests use the identical recipe path. Current workbench form-control sizing is governed by [D-workbench-text-controls](./webui-workbench.md#d-workbench-text-controls).

[2026-09-06] 550A was redesigned as restrained industrial instrumentation rather than a generic red CRT theme. Its light variant emphasizes a gray-white enclosure, the dark variant uses neutral equipment-bay graphite, and ordinary Tool/System/Success surfaces stay achromatic; red is reserved for the accent/focus path and the active composer send control, rendered by the portable `console` treatment as a bordered sensor beacon. Page-wide scanlines were removed: the light chassis stays texture-free, while the dark display may use the bounded background `scanlines` recipe beneath content. A role-tinted, edge-free `plate` header adds material hierarchy without enclosing every row. Representative imported console manifests—not a 550A-specific visual matrix—protect the treatment contract.

[2026-09-06] The established `foxwarm.550a` ID again denotes the colored dense monospace console so existing selections regain its red, green, blue, amber, and violet role differentiation. The achromatic industrial redesign remains available as the separate portable `foxwarm.550a-mono` built-in named `550A Mono`. Existing browser preferences are not rewritten: stored `foxwarm.550a` selections resolve to the restored colored theme, while explicit `foxwarm.550a-mono` selections retain the machine-console palette.

[2026-09-04] Built-in Default System/Event tag text must not reuse `systemAccent`, whose direction and contrast are intentionally suitable for low-emphasis thread lines rather than compact label text. Keep the existing standard System tag background, derive its foreground with a bounded `info`/`systemText` mix, and use `infoBorder`. The wiring remains portable because it depends only on semantic tokens, but custom manifests determine the derived contrast and the validator's warnings remain advisory; this decision does not promise AA for every legal token combination. Console treatment retains its separate exact override.

### D-webui-theme-v3-chrome

**Selected schema extension for independently controllable application chrome.** It serves [portable theme parity](#d-webui-theme-runtime-parity) without recoloring ordinary content. Version rejection and browser preference migration have different consumers: accepting the new design does not permit deleting older user files.

[2026-10-14] V3 explicitly requires separate Sidebar, tab-strip, workbench-header, status-bar, and filled-accent foreground roles. Chrome bindings must not recolor ordinary cards, and pastel accent fills must not borrow a foreground also used on neutral surfaces. Built-ins and imported packages use identical projection. V1/V2 portable packages fail visibly; only browser-local selection preferences migrate, and older custom files remain preserved.

### D-webui-token-utilities

**Decision 2 of the 2026-12-19 UI review (user).** Components should take geometry and type from the active theme instead of fixed Tailwind values, so a dense or rounded theme changes every surface the same way.

[2026-12-19] `tailwind.config.js` extends Tailwind with `fw`-keyed utilities, following the existing `bg-fw-*` and `font-fw-*` pattern: `<utility>-fw-<role>` always reads the active theme.

| Utilities | Value |
| --- | --- |
| `rounded-fw-sm`, `-md`, `-lg`, `-control`, `-tag` | `radiusSmallPx`, `radiusMediumPx`, `radiusLargePx`, `controlRadiusPx`, `tagRadiusPx` |
| `text-fw-ui`, `-control`, `-small` | the manifest's ui (with its line height), control and small sizes |
| `text-fw-title`, `text-fw-caption` | ui size + 1px; small size − 1px, at least 10px (badges, counters and key hints only) |
| `h-`/`min-h-fw-control`, `-fw-control-compact`, `-fw-menu-item` | `controlHeightPx`; control height − 4px; 32px. With a coarse primary pointer compact equals the control height and menu rows are 44px. |
| `shadow-fw-float` | `--foxwarm-panel-shadow`, for menus, popovers and dialogs |
| `duration-fw` | `transitionMs` |

The derived values are `:root` variables in `index.css`, computed from the projected variables, so they follow the document theme; locally projected previews don't recompute them. The manifest schema is unchanged and imported themes need nothing new. Size keys (`title`, `ui`, `control`, `small`, `caption`) are not color names, so `text-fw-small` and `text-fw-text-muted` don't collide.

Existing fixed `rounded-*`, `shadow-*` and arbitrary `text-[Npx]` values are not converted in bulk: converting them all at once would change every theme's appearance without review. Code converts as it is restyled. The console treatment's class remaps (`.rounded-lg`, `.text-sm`, `.shadow-xl`) stay for unconverted code; a token utility already yields the theme's own value.

## Browser and installed-app chrome

The runtime synchronizes the document theme-color and a path-scoped `foxwarm_canvas` cookie containing only the selected canvas hex color. Under the PWA window-controls overlay the live theme-color follows the surface under the window controls instead ([D-window-frame](./webui-window-frame.md#d-window-frame)); the cookie keeps the canvas. The authenticated Main manifest route projects that validated color into theme_color/background_color without changing its URL, start_url, scope or icons. Responses are private/no-store and vary by Cookie; absent or invalid preferences use the shipped manifest. Theme changes reinsert the same credentialed manifest link to refresh its metadata. Cookie denial does not block page theming. No keyboard sizing or safe-area padding is altered. Native installed-app chrome updates remain browser/OS controlled; a successful manifest fetch does not prove immediate native navigation-bar repaint. The dynamic manifest is excluded from the static-file branch but remains in the brand allowlist used for scoped authentication. Its private/no-store response prevents reuse of a color-specific representation after a theme change.

### Device verification (2026-11-11)

On an Android PLG110 device using Chrome 156 in installed standalone mode with system dark mode enabled, the live page canvas, theme-color meta tag and authenticated manifest all reported `#24262a`, while the bottom gesture navigation strip remained light. The installed WebAPK still contained the previous `#f3f4f6` theme/background colors with no dark-color fields. A temporary viewport-fit change had no effect and was reverted. Reinstalling only this PWA from the updated manifest resolved the light strip, confirmed on the device; Chrome data was not cleared. This verifies newly installed shell colors on this device, not immediate recoloring or automatic migration of existing WebAPKs, and does not establish behavior on other devices or browsers.

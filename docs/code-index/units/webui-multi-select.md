# Unit: webui-multi-select

Files: packages/webui/src/components/MultiSelect.tsx
Secondary files: packages/webui/src/components/MemberAccessDialog.tsx, packages/webui/src/components/MemberScopes.tsx, packages/webui/src/components/AgentSharing.tsx, packages/webui/test/selectDriver.mjs, packages/webui/test/componentGallery.e2e.mjs

## Purpose

The shared control for choosing several items from a list ([D-webui-multi-select](#d-webui-multi-select)). It reuses the [shared Select](./webui-small-components.md#d-webui-shared-select)'s option shape, search filter, keyboard helpers, menu surface and anchoring, and appears in the [component gallery](./webui-small-components.md#component-gallery).

## Key Exports

- `MultiSelect` — Picks several items from a list ([D-webui-multi-select](#d-webui-multi-select)): `value` (chips in the field), `options` (the `Select` option shape), `onChange(next)` with the whole new selection, `placeholder`, `searchPlaceholder`, `onSearchChange`, `chipLabel` for values outside `options`, `lockedNote` for values that can't be removed here, `emptyLabel`, `busy` while a change is being saved

## Behavior

- The field (`fw-field`, `data-multi-select-field`, the caller's `data-*` attributes) holds one chip per chosen value, in `value` order, each with a remove button (`data-multi-select-remove`, `common.removeItem`), or the `lockedNote` text for a value that can't be removed; then the trigger (`role="combobox"`, the caller's `id`, the `placeholder` text and a chevron). Chips wrap and the field grows; a caller may cap its height.
- Fine pointer: a press on the trigger or the field's empty space, Enter, Space or an arrow key opens an anchored panel (`data-multi-select-panel`, `fw-popover`) at least as wide as the field, with a search field that takes focus and a `role="listbox"` `aria-multiselectable` list of `role="option"` rows with a trailing check box. Typing a character on the closed trigger opens it with that search. Checking a row keeps the list open; chosen rows stay in place, checked. Up, Down, Home, End, PageUp and PageDown move the one highlight over rows that can change (a locked chosen row is `aria-disabled` and skipped like a disabled one), Enter checks or unchecks, Escape closes and returns focus to the trigger, Tab and Shift+Tab close and move from the trigger to the next or previous control. A chip's remove button doesn't take focus while the list is open, so the search keeps it and Escape still closes only the list; with the list closed focus moves to the trigger. The panel keeps the height it opened with, so filtering doesn't move it.
- Coarse pointer: a full-screen sheet (`data-multi-select-sheet`, native modal `<dialog>`) with the list's name as title, Done (`common.done`), a 44px search field and 44px rows; chips' remove buttons are 36px. The backdrop (from `sm` up) and the platform's close request (Back, a swipe, Escape) close it; the cancel stops at the sheet, so an enclosing form dialog keeps its draft. The focused list carries `aria-activedescendant` and the trigger's `aria-controls` names the sheet.
- An empty option list shows `emptyLabel` (loading, failure or `common.noOptions`); a search without matches shows `common.noMatches`. Presses inside the list stop there, so an enclosing dialog's outside-press handling ignores them. Both forms use `useMenuDismissal`, so a history navigation or a hidden owner (a retained Management page) closes them and the sheet leaves no modal behind; only the panel closes on resize. `busy` keeps the list open but ignores checks and removals until the save ends (`aria-busy`), for callers that save each change (Agent sharing); `disabled` closes it.
- Fixtures drive it with `openMultiSelect`, `toggleMultiSelectOption` and `closeMultiSelect` in `selectDriver.mjs`.

## Design Decisions

### D-webui-multi-select

[2026-12-22, user decision] Choosing several items from a list is one shared control, `MultiSelect`, instead of a single-choice Select that closes after each pick beside a separate list of chosen items: chips in the field with remove buttons, a searchable checkable list that stays open, a full keyboard flow, and a sheet on phones. It replaces the work-access and shared-Session pickers in `MemberAccessDialog` and `MemberScopes` and the work-access list in `AgentSharing`; each caller keeps its saving semantics (the member dialog saves on Save, Agent sharing grants or revokes on each change). Fixed short sets of toggles (a model's allowed efforts) and resident checklists (Add provider's model list) stay as they are.

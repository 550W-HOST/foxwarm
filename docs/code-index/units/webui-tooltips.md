# Unit: webui-tooltips

Files: packages/webui/src/tooltip.ts, packages/webui/test/tooltip.e2e.mjs
Secondary files: packages/webui/src/index.css, packages/webui/src/main.tsx, packages/webui/src/components/SegmentedControl.tsx, packages/webui/src/components/chatShared.tsx

## Purpose

The WebUI's own tooltip bubble for icon buttons, in place of the browser's `title` tooltip ([D-webui-tooltips](#d-webui-tooltips)).

## Key Exports

- `installTooltips()` — Installs the document listeners once per page (`main.tsx`, the [component gallery](./webui-small-components.md#component-gallery))
- `tooltip({ name, detail, keys, describe })` — The attributes of a tooltip with more than a name: `detail` is a second line, `keys` a shortcut label such as `Ctrl+B`; `describe` marks a `name` that says more than the accessible name

## Behavior

- A control asks for a tooltip with an attribute. `data-tooltip` alone shows its `aria-label`; `data-tooltip="text"` shows that text, for a tooltip shorter than the accessible name. `data-tooltip-detail` and `data-tooltip-keys` come from `tooltip()`, which also sets `aria-description` and `aria-keyshortcuts`, so a reason or explanation reaches assistive technology; one passed as plain `data-tooltip` text wouldn't. `data-tooltip-side` on the control or an ancestor sets the preferred side; the default is `top`, the Chat and page headers use `bottom`, the collapsed sidebars `right`.
- There is one bubble (`data-tooltip-bubble`), added to the body while it shows and removed when it hides. It is a manual popover, so it sits in the top layer above panes and modal dialogs, takes no pointer input and is `aria-hidden`.
- A mouse or pen that moves onto the control shows it at once; touch never does. Content that moves under a resting pointer shows nothing. It hides when the pointer leaves, on a press, Enter, Space or Escape (then it stays away until the pointer leaves), when a container of the control scrolls, when the control disappears, and when the window loses focus. Scrolling elsewhere, such as a reply streaming in the Chat, leaves it.
- Focus shows it only when a navigation key (Tab, arrows, Home, End) moved the focus and the control matches `:focus-visible`. Focus returned to a button when its menu closes shows nothing.
- A control with `aria-haspopup` and `aria-expanded="true"` shows none while its menu or panel is open, so every trigger sets both. A disclosure without `aria-haspopup` keeps its tooltip.
- A visible label isn't repeated: a tooltip equal to it isn't shown, so a button whose label hides in narrow layouts needs no condition, and `detail` on a labeled button shows alone.
- It takes the opposite side, then any other, when the preferred one lacks room, and stays 4px inside the window.
- Disabled buttons show theirs too; a reason goes in `detail`. Don't give them `pointer-events: none`.
- The browser shows an ancestor's `title` for a control without one, so the bubble sets an empty `title` on a control inside a titled row or tab.

## Design Decisions

### D-webui-tooltips

[2026-12-27, user decision] Icon buttons show the WebUI's own bubble immediately on hover instead of the browser's delayed `title` tooltip: the composer's buttons, the header's view switch and, by the same rule, every clickable control that has only an icon.

- **Use the bubble** for a control without visible text, and for a button with text when the tooltip adds a shortcut, a reason it is disabled or an explanation of its effect or abbreviations (Run queued, the status bar items, the usage badge).
- **Keep `title`** where it completes truncated or abbreviated text (names, paths, IDs, times), on menu and list rows, and on text links in dense tables and Management › Overview, where immediate bubbles would follow the pointer across the data.
- **Neither** when it would repeat the visible label.
- One delegated listener and one bubble, rather than a wrapper component per button: lists hold hundreds of icon buttons, and an attribute also works on disabled buttons and in portals.

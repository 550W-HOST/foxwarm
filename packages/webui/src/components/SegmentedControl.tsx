import type { LucideIcon } from 'lucide-react'
import { tooltip } from '../tooltip'

/**
 * A small two-to-four-way switch between views of the same content (Management › Sessions' List /
 * Timeline, Models' Overview / YAML), a short state filter (a Usage period) or a setting with two
 * or three values (the settings menu's color mode). Each option is a pressed-state button on a
 * faint borderless track; the pressed one is a single raised layer (a soft shadow on light
 * surfaces, a lighter fill on dark ones) with a medium-weight label. `attribute` names the data
 * attribute that carries each option's value for tests and styling. `compact` fits page headers;
 * `display="icon"` shows each option's icon, with its label as the accessible name and tooltip
 * (the label over its `description` when there is one). `fill` spreads equal options across the
 * container, for a row of its own in a menu or sheet; such a row is 44px tall under a coarse pointer.
 * An icon group in the settings or Session options panel is 48px tall there; elsewhere, as in the
 * Chat header or a toolbar, a group keeps the height of the controls beside it (`index.css`).
 *
 * The height is `--foxwarm-segmented-height`, and each icon segment takes its width from it too:
 * WebKit before 27 sizes the track without the width `aspect-ratio` gives a stretched button, which
 * squeezes every segment down to its icon.
 */
export default function SegmentedControl<T extends string>({ label, value, options, onChange, attribute, size = 'default', display = 'text', fill = false, className = '' }: {
  label: string
  /** `null` when no option applies, such as a list narrowed some other way. */
  value: T | null
  /**
   * `lang` names an option written in another language, such as a language's own name. `icon` is
   * required with `display="icon"`; `description` is a short line on what an icon option shows,
   * added under its label in the tooltip but not to its accessible name.
   */
  options: ReadonlyArray<{ value: T; label: string; title?: string; description?: string; lang?: string; icon?: LucideIcon }>
  onChange: (value: T) => void
  attribute: `data-${string}`
  /** `toolbar` matches the height of toolbar filters (`Select variant="toolbar"`) in the same row. */
  size?: 'default' | 'compact' | 'toolbar'
  display?: 'text' | 'icon'
  fill?: boolean
  className?: string
}) {
  const icons = display === 'icon'
  const height = size === 'compact'
    ? '[--foxwarm-segmented-height:var(--foxwarm-control-compact-height)]'
    : size === 'toolbar' ? '[--foxwarm-segmented-height:2.25rem]' : '[--foxwarm-segmented-height:var(--foxwarm-control-height-px)]'
  return (
    <div role="group" aria-label={label} data-segmented-control={size} data-segmented-display={display} data-segmented-fill={fill || undefined}
      className={`${fill ? 'flex w-full' : 'inline-flex max-w-full'} min-w-0 items-stretch gap-0.5 rounded-fw-control bg-fw-text-strong/[0.06] p-0.5 h-[var(--foxwarm-segmented-height)] ${height} ${className}`}>
      {options.map(option => {
        const active = option.value === value
        const Icon = option.icon
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            aria-label={icons ? option.label : undefined}
            data-active={active}
            {...(option.title ? tooltip({ detail: option.title }) : icons ? tooltip({ detail: option.description }) : {})}
            lang={option.lang}
            {...{ [attribute]: option.value }}
            onClick={() => onChange(option.value)}
            className={`foxwarm-system-view-tab inline-flex min-w-0 items-center justify-center whitespace-nowrap rounded-[max(0px,calc(var(--foxwarm-control-radius-px)-2px))] text-fw-control transition-colors duration-fw focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fw-focus-ring ${icons ? 'w-[calc(var(--foxwarm-segmented-height)-0.25rem)] shrink-0' : 'px-3'} ${fill ? 'flex-1' : ''} ${active ? 'bg-fw-surface font-medium text-fw-text-strong shadow-[0_1px_2px_color-mix(in_srgb,var(--foxwarm-color-overlay)_35%,transparent)] dark:bg-fw-text-strong/[0.12] dark:shadow-none' : 'text-fw-text-muted hover:text-fw-text-strong'}`}
          >
            {icons && Icon
              ? <Icon className="h-4 w-4" aria-hidden="true" />
              // The hidden medium-weight copy keeps the width when the pressed label turns medium.
              : <span data-label={option.label} className="flex min-w-0 max-w-[14rem] flex-col after:invisible after:h-0 after:overflow-hidden after:font-medium after:content-[attr(data-label)]"><span className="truncate">{option.label}</span></span>}
          </button>
        )
      })}
    </div>
  )
}

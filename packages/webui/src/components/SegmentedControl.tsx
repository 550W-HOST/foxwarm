/**
 * A small two-to-four-way switch between views of the same content (Management › Sessions' List /
 * Timeline, Models' Overview / YAML) or a short state filter (a Usage period). Each option is a
 * pressed-state button on a sunken track; the pressed one is raised. `attribute` names the data
 * attribute that carries each option's value for tests and styling. `compact` fits page headers.
 */
export default function SegmentedControl<T extends string>({ label, value, options, onChange, attribute, size = 'default', className = '' }: {
  label: string
  /** `null` when no option applies, such as a list narrowed some other way. */
  value: T | null
  /** `lang` names an option written in another language, such as a language's own name. */
  options: ReadonlyArray<{ value: T; label: string; title?: string; lang?: string }>
  onChange: (value: T) => void
  attribute: `data-${string}`
  /** `toolbar` matches the height of toolbar filters (`Select variant="toolbar"`) in the same row. */
  size?: 'default' | 'compact' | 'toolbar'
  className?: string
}) {
  return (
    <div role="group" aria-label={label} data-segmented-control={size}
      className={`inline-flex min-w-0 max-w-full items-stretch gap-0.5 rounded-fw-control border border-fw-border bg-fw-surface-sunken p-0.5 ${size === 'compact' ? 'h-fw-control-compact' : size === 'toolbar' ? 'h-9' : 'h-fw-control'} ${className}`}>
      {options.map(option => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            data-active={active}
            title={option.title}
            lang={option.lang}
            {...{ [attribute]: option.value }}
            onClick={() => onChange(option.value)}
            className={`foxwarm-system-view-tab inline-flex min-w-0 items-center whitespace-nowrap rounded-[max(0px,calc(var(--foxwarm-control-radius-px)-2px))] px-3 text-fw-control font-medium transition-colors duration-fw focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fw-focus-ring ${active ? 'bg-fw-surface text-fw-text-strong shadow-[0_0_0_1px_var(--foxwarm-color-border)]' : 'text-fw-text-muted hover:text-fw-text-strong'}`}
          >
            <span className="max-w-[14rem] truncate">{option.label}</span>
          </button>
        )
      })}
    </div>
  )
}

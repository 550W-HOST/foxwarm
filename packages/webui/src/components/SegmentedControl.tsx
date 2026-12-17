/**
 * A small two-or-more-way view switch, as in Management › Sessions (List / Timeline) and
 * Management › Models (Platform models / Your own models). Each option is a pressed-state button;
 * `attribute` names the data attribute that carries the option's value for tests and styling.
 */
export default function SegmentedControl<T extends string>({ label, value, options, onChange, attribute, className = '' }: {
  label: string
  value: T
  options: ReadonlyArray<{ value: T; label: string }>
  onChange: (value: T) => void
  attribute: `data-${string}`
  className?: string
}) {
  return (
    <div className={`inline-flex rounded-lg border border-fw-border bg-fw-section p-0.5 ${className}`} role="group" aria-label={label}>
      {options.map(option => {
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            data-active={active}
            {...{ [attribute]: option.value }}
            onClick={() => onChange(option.value)}
            className={`foxwarm-system-view-tab shrink-0 whitespace-nowrap rounded-md px-3 py-1 text-xs font-medium ${active ? 'bg-fw-text-strong text-fw-surface' : 'text-fw-text-muted hover:bg-fw-hover'}`}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

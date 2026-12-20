/**
 * Filtering for a searchable Select: every word of the query must appear in an option's label,
 * detail, tag or keywords, ignoring case and diacritics. Matches keep the options' order.
 */

export type SearchableOption = {
  label: string
  detail?: string
  tag?: string
  keywords?: string
  group?: string
}

/** Lowercase without diacritics, so `ürümqi` finds `Urumqi`; the minus sign matches `-`. */
export function foldSearchText(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').replace(/\u2212/g, '-').toLocaleLowerCase()
}

/** A filter over `options`, folding their text once; an empty query returns every option. */
export function createSelectFilter<T extends SearchableOption>(options: readonly T[]): (query: string) => readonly T[] {
  const haystacks = options.map(option => foldSearchText([option.label, option.detail, option.tag, option.keywords, option.group].filter(Boolean).join(' ')))
  return query => {
    const words = foldSearchText(query).split(/\s+/).filter(Boolean)
    if (words.length === 0) return options
    return options.filter((_, index) => words.every(word => haystacks[index].includes(word)))
  }
}

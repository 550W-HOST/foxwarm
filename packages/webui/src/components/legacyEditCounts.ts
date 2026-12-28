import { diffLines } from './diffRows'

export interface LegacyEditLineCounts {
  removed: number
  added: number
}

/**
 * Removed and added lines of a legacy edit, from the same line diff the expanded card shows, so
 * unchanged lines inside the replaced block count as neither.
 */
export const getLegacyEditLineCounts = (oldText: string, newText: string): LegacyEditLineCounts => {
  let removed = 0
  let added = 0
  for (const change of diffLines(oldText, newText)) {
    if (change.removed) removed += change.count ?? 0
    else if (change.added) added += change.count ?? 0
  }
  return { removed, added }
}

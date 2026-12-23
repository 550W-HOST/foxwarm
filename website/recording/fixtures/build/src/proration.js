const DAY = 24 * 60 * 60 * 1000

// Credit for the unused part of a billing period when a plan changes.
export function prorate(price, start, end, changedAt) {
  return price * ((end - changedAt) / DAY) / ((end - start) / DAY)
}

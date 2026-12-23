// Invoice totals. Amounts are rounded to cents per line, then for tax and total.
export const toCents = amount => Math.round((amount + Number.EPSILON) * 100) / 100

export function lineTotal({ unitPrice, quantity, discountPercent = 0 }) {
  const gross = unitPrice * quantity
  return toCents(gross - gross * discountPercent / 100)
}

export function invoiceTotal(items, taxRate) {
  const subtotal = toCents(items.reduce((sum, item) => sum + lineTotal(item), 0))
  const tax = toCents(subtotal * taxRate)
  return { subtotal, tax, total: toCents(subtotal + tax) }
}

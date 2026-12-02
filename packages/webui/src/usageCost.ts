import { t } from './i18n'

/** Saved USD estimates only; token counts and live model prices are not a pricing source. */
const formatCost = (value: number, compact: boolean): string => {
  if (value === 0) return '$0.00'
  if (value < 0.0001) return '<$0.0001'
  // Use the rounded cent value for the compact threshold so $99.996 is not shown as $100.00.
  const wholeDollars = compact && value >= 99.995
  const digits = wholeDollars ? 0 : value >= 1 ? 2 : Math.min(4, Math.max(2, 1 - Math.floor(Math.log10(value))))
  return new Intl.NumberFormat('en-US', {
    style: 'currency', currency: 'USD', minimumFractionDigits: wholeDollars ? 0 : 2, maximumFractionDigits: digits,
  }).format(value)
}

export const formatUsdCost = (value: number): string => t('format.usd', { amount: formatCost(value, false) })

/** The same estimate without the currency suffix, with whole dollars at $100 and above. */
export const formatUsdCostCompact = (value: number): string => formatCost(value, true)

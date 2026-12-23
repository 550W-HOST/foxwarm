import { invoiceTotal } from './invoice.js'

// Renews every active subscription and returns the invoices.
export function renewAll(subscriptions, taxRate) {
  return subscriptions.filter(subscription => subscription.active).map(subscription => ({
    customer: subscription.customer,
    ...invoiceTotal(subscription.items, taxRate),
  }))
}

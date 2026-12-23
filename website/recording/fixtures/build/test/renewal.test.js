import test from 'node:test'
import assert from 'node:assert/strict'
import { renewAll } from '../src/renewal.js'

// Half a year of monthly renewals per region, large enough to show rounding drift.
for (const [region, taxRate] of [['EU', 0.2], ['US', 0.0825], ['UK', 0.2], ['JP', 0.1], ['CA', 0.13], ['AU', 0.1]])
  test(`six months of renewals in ${region}`, () => {
    const subscriptions = Array.from({ length: 900_000 }, (_, index) => ({
      customer: index, active: index % 10 !== 0,
      items: [{ unitPrice: 9.99 + index % 7, quantity: 1 + index % 3, discountPercent: index % 5 * 5 }, { unitPrice: 2.5, quantity: 2 }],
    }))
    for (let month = 0; month < 6; month++) {
      const invoices = renewAll(subscriptions, taxRate)
      assert.equal(invoices.length, 810_000)
      for (const { subtotal, tax, total } of invoices) assert.ok(Math.abs(subtotal + tax - total) < 0.005)
    }
  })

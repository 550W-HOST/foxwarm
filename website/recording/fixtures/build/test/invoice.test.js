import test from 'node:test'
import assert from 'node:assert/strict'
import { invoiceTotal, lineTotal } from '../src/invoice.js'

for (const [unitPrice, quantity, discountPercent, expected] of [
  [19.99, 3, 15, 50.97], [5.74, 5, 0, 28.7], [0.1, 3, 0, 0.3], [99, 1, 100, 0], [12.5, 4, 10, 45], [1.005, 1, 0, 1.01],
]) test(`line: ${quantity} x ${unitPrice}, ${discountPercent}% off`, () => assert.equal(lineTotal({ unitPrice, quantity, discountPercent }), expected))

for (const [rate, total] of [[0, 79.67], [0.0825, 86.24], [0.2, 95.6]])
  test(`invoice with ${rate * 100}% tax`, () => assert.equal(invoiceTotal([
    { unitPrice: 19.99, quantity: 3, discountPercent: 15 }, { unitPrice: 5.74, quantity: 5 },
  ], rate).total, total))

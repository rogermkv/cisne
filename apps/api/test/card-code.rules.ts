import assert from 'node:assert/strict'
import { formatCardCode, normalizeCardCode } from '../src/modules/core/access/card-code.js'

assert.equal(normalizeCardCode('006206.02'), '00620602')
assert.equal(normalizeCardCode(' 00620602\n'), '00620602')
assert.equal(normalizeCardCode('006206-02'), '00620602')
assert.equal(normalizeCardCode(''), null)
assert.equal(normalizeCardCode(null), null)
assert.equal(normalizeCardCode('ab'), null)
assert.equal(normalizeCardCode('1'.repeat(21)), null)
assert.equal(formatCardCode('00620602'), '006206.02')
assert.equal(formatCardCode('123456'), '123456')
assert.equal(formatCardCode(null), '')
console.log('card-code rules PASS')

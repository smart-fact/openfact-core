'use strict'
/* Checks schema.json against the examples: node station/test-format.cjs */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { valid, schema } = require('./valid.cjs')

const folder = path.join(__dirname, 'examples')
const list = where => fs.readdirSync(where).filter(n => n.endsWith('.json'))
const load = (...name) => JSON.parse(fs.readFileSync(path.join(folder, ...name), 'utf8'))

for (const name of list(folder)) {
  test(name + ' is valid', () => assert.deepEqual(valid(name.split('.')[0], load(name)), []))
}
for (const name of list(path.join(folder, 'invalid'))) {
  test('invalid/' + name + ' has exactly one thing wrong', () => assert.equal(valid(name.split('.')[0], load('invalid', name)).length, 1))
}
test('every request and answer has an example', () => {
  const messages = Object.keys(schema.$defs).filter(n => /-(request|answer)$|^error$/.test(n))
  assert.deepEqual([...new Set(list(folder).map(n => n.split('.')[0]))].sort(), messages.sort())
})
test('a missing field is refused and an unknown one ignored', () => {
  assert.deepEqual(valid('sign-out-request', { session: 's', extra: 1 }), [])
  assert.deepEqual(valid('sign-out-request', {}), ['sign-out-request.session is missing'])
})

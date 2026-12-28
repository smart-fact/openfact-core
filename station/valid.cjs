'use strict'
/* A small JSON Schema checker: the draft 2020-12 keywords schema.json uses, and no others.
   valid('status-answer', value) returns what is wrong, in words; an empty list means valid. */
const schema = require('./schema.json')

const about = new Set(['$schema', '$comment', 'title', 'description'])
const kind = v => v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v
const size = v => [...v].length

const keywords = {
  $ref: (v, ref, at) => check(v, schema.$defs[ref.replace('#/$defs/', '')], at),
  type: (v, types, at) => [types].flat().some(t => t === kind(v) || t === 'number' && kind(v) === 'integer') ? [] : [at + ' is not ' + [types].flat().join(' or ')],
  const: (v, only, at) => v === only ? [] : [at + ' is not ' + JSON.stringify(only)],
  enum: (v, list, at) => list.includes(v) ? [] : [at + ' is not one of ' + list.join(', ')],
  pattern: (v, p, at) => typeof v !== 'string' || new RegExp(p, 'u').test(v) ? [] : [at + ' does not match ' + p],
  minLength: (v, n, at) => typeof v !== 'string' || size(v) >= n ? [] : [at + ' is too short'],
  maxLength: (v, n, at) => typeof v !== 'string' || size(v) <= n ? [] : [at + ' is too long'],
  minimum: (v, n, at) => typeof v !== 'number' || v >= n ? [] : [at + ' is below ' + n],
  maximum: (v, n, at) => typeof v !== 'number' || v <= n ? [] : [at + ' is above ' + n],
  minItems: (v, n, at) => !Array.isArray(v) || v.length >= n ? [] : [at + ' has too few items'],
  maxItems: (v, n, at) => !Array.isArray(v) || v.length <= n ? [] : [at + ' has too many items'],
  items: (v, s, at) => Array.isArray(v) ? v.flatMap((item, i) => check(item, s, at + '[' + i + ']')) : [],
  required: (v, names, at) => kind(v) === 'object' ? names.filter(n => !Object.hasOwn(v, n)).map(n => at + '.' + n + ' is missing') : [],
  properties: (v, all, at) => kind(v) === 'object' ? Object.keys(all).filter(n => Object.hasOwn(v, n)).flatMap(n => check(v[n], all[n], at + '.' + n)) : [],
  allOf: (v, list, at) => list.flatMap(s => check(v, s, at))
}

function check(value, rules, at) {
  if (!rules) throw Error('No such definition: ' + at)
  const { if: when, then, else: otherwise, ...rest } = rules
  const wrong = Object.entries(rest).flatMap(([word, rule]) => {
    if (about.has(word)) return []
    if (!keywords[word]) throw Error('valid.cjs does not know the keyword ' + word)
    return keywords[word](value, rule, at)
  })
  if (when) wrong.push(...check(value, (check(value, when, at).length ? otherwise : then) || {}, at))
  return wrong
}

const valid = (name, value) => check(value, schema.$defs[name], name)
module.exports = { valid, schema }

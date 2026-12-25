'use strict'
/* Tests of the connection tests themselves: node station/test-check.cjs
   That a good station passes them is shown by running them with the two drivers. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const path = require('node:path')
const { verify, serve } = require('./check.cjs')
const { valid } = require('./valid.cjs')
const { sign, key_id } = require('./client.cjs')
const vectors = require('./vectors.json')

const checks = v => verify({ ...v, body: Buffer.from(v.body) }, Buffer.from(vectors.test_keys[v.key].public_key, 'base64'))
for (const v of vectors.signed) test('signed: ' + v.name, () => assert.equal(checks(v), true))
for (const v of vectors.refused) test('refused: ' + v.name, () => assert.equal(checks(v), false))

test('the test server answers preflight from any origin, and never allows credentials', async t => {
  const s = await serve(0).listening
  t.after(s.close)
  const answer = await fetch(s.url + '/api/stations/v1/events', { method: 'OPTIONS', headers: { Origin: 'https://factory.example' } })
  assert.equal(answer.status, 204)
  assert.equal(answer.headers.get('Access-Control-Allow-Origin'), '*')
  assert.equal(answer.headers.get('Access-Control-Allow-Credentials'), null)
  for (const name of ['OF-Station-Key', 'OF-Station-Timestamp', 'OF-Station-Nonce', 'OF-Station-Signature', 'Content-Type']) {
    assert(answer.headers.get('Access-Control-Allow-Headers').includes(name), name)
  }
})

test('the test server refuses in the format: an unknown station, a wrong clock, a nonce used twice, a wrong code', async t => {
  const s = await serve(0).listening
  t.after(s.close)
  const pair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
  const key = { private: pair.privateKey, public: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) }
  const seconds = Math.floor(Date.now() / 1000)
  async function call(what, body, timestamp = seconds, nonce) {
    const [method, name] = what.split(' '), where = '/api/stations/v1' + name
    const headers = await sign(key, { method, path: where, timestamp, nonce, body: Buffer.from(body) })
    const answer = await fetch(s.url + where, { method, headers, body: body || undefined })
    const said = await answer.json()
    if (!answer.ok) assert.deepEqual(valid('error', said), [])
    return [answer.status, answer.ok ? said.state : said.error.code]
  }
  const enrol = code => JSON.stringify({ protocol: 'openfact.station/1', code, public_key: Buffer.from(key.public).toString('base64'), name: 'x', kind: 'x', software: 'x' })
  const good = enrol(s.code)
  assert.deepEqual(await call('GET /me', ''), [401, 'unauthenticated'])
  assert.deepEqual(await call('POST /enrol', good, seconds - 400), [401, 'clock_skew'])
  assert.deepEqual(await call('POST /enrol', enrol('000000000000')), [422, 'code_not_accepted'])
  assert.deepEqual(await call('POST /enrol', good), [202, 'waiting'])
  assert.deepEqual(await call('POST /status', '{"code":{"kind":"typed","value":"14284"},"bay":null}'), [403, 'station_waiting'])
  const nonce = 'n'.repeat(22)
  assert.deepEqual(await call('GET /me', '', seconds, nonce), [200, 'waiting'])
  assert.deepEqual(await call('GET /me', '', seconds, nonce), [401, 'nonce_used'])
  s.state = 'active'
  assert.deepEqual(await call('POST /events', '{"events":[]}'), [422, 'invalid'])
  assert.deepEqual(await call('GET /elsewhere', ''), [404, 'not_offered'])
  assert.equal(await key_id(key.public).then(id => id.length), 16)
})

test('a request that arrives twice because its answer was lost is no fault of the station', async t => {
  const s = await serve(0).listening
  t.after(s.close)
  const pair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
  const key = { private: pair.privateKey, public: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) }
  Object.assign(s, { key: Buffer.from(key.public), state: 'active', silent: true })
  const path = '/api/stations/v1/status', body = '{"code":{"kind":"typed","value":"14284"},"bay":null}'
  const headers = await sign(key, { method: 'POST', path, timestamp: Math.floor(Date.now() / 1000), body: Buffer.from(body) })
  const call = () => fetch(s.url + path, { method: 'POST', headers, body })
  await assert.rejects(call())
  assert.equal((await (await call()).json()).error.code, 'nonce_used')
  assert.deepEqual(s.wrong, [])
})

test('with a person who can do nothing every case is not tried, and that is no pass', async () => {
  const p = spawn(process.execPath, [path.join(__dirname, 'check.cjs')], { stdio: ['pipe', 'pipe', 'inherit'] })
  let said = ''
  p.stdout.on('data', part => { said += part })
  p.stdin.end('s\n')
  const code = await new Promise(done => p.once('exit', done))
  assert.equal(code, 1)
  assert.match(said, /0 passed, 0 failed, 17 not tried/)
})

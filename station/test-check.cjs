'use strict'
/* Tests of the connection tests themselves: node station/test-check.cjs
   That a good station passes them is shown by running them with the two drivers. */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { verify, serve, cases, run, driver } = require('./check.cjs')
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

const sleep = ms => new Promise(done => setTimeout(done, ms))

/* A driver in a few lines of JavaScript. ask(instruction) answers it, and folder is the one it was given. */
function made(t, ask) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'of-driver-'))
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }))
  fs.writeFileSync(path.join(folder, 'driver.cjs'), `const folder = process.argv[3], ask = ${ask}
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => console.log(JSON.stringify(ask(JSON.parse(line)))))`)
  return `"${process.execPath}" "${path.join(folder, 'driver.cjs')}"`
}
/* check.cjs as a program: how it ended, and what it printed. */
function checked(...args) {
  const p = spawn(process.execPath, [path.join(__dirname, 'check.cjs'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
  let said = '', wrong = ''
  p.stdout.on('data', part => { said += part })
  p.stderr.on('data', part => { wrong += part })
  return new Promise(done => p.once('close', code => done({ code, said, wrong })))
}

test('a case is left out only when it was named and the station itself said that it cannot', { timeout: 60000 }, async t => {
  const who = driver(made(t, `({ do: what }) => ({ present: {}, work: { error: 'person_needed' }, tag: { cannot: 'it has no reader' }, sign_in: { cannot: 'nobody signs in here' } })[what] || { cannot: 'it has one screen' }`), 'http://127.0.0.1:1')
  t.after(who.end)
  const few = {
    'can': () => who.does({ do: 'present' }, ''),
    'can, and was to be left out': () => who.does({ do: 'present' }, ''),
    'cannot': () => who.does({ do: 'tag' }, '', true),
    'cannot, and nobody said so': () => who.does({ do: 'tag' }, ''),
    'cannot sign in': () => who.signs_in(),
    'cannot show it': () => who.sees(() => true, ''),
    'refuses it now': () => who.does({ do: 'work' }, ''),
    'does it wrong': async () => { await who.does({ do: 'present' }, ''); throw Error('nothing came') }
  }
  const lines = [], left_out = Object.keys(few).filter(name => name !== 'can' && !name.includes('nobody'))
  const count = await run(few, { key: 'one' }, who, left_out, line => lines.push(line.split('\n')[0]))
  assert.deepEqual(count, { passed: 1, failed: 4, 'not tried': 0, 'left out': 3 })
  assert.deepEqual(lines, [
    'passed    can',
    'failed    can, and was to be left out: it was to be left out, and the station can do it',
    'left out  cannot: it has no reader',
    'failed    cannot, and nobody said so: the station cannot: it has no reader',
    'left out  cannot sign in: nobody signs in here',
    'left out  cannot show it: it has one screen',
    'failed    refuses it now: the station refused work: person_needed',
    'failed    does it wrong: Error: nothing came'])
})

test('a name that is no case is said at once', { timeout: 20000 }, async () => {
  const { code, wrong } = await checked('--driver', 'false', '--leave-out', 'two bays')
  assert.equal(code, 2)
  assert.match(wrong, /There is no case "two bays"[^]*two bays at once, one held and the other ready/)
})

test('a /me from before the approval does not count as the one after it', { timeout: 60000 }, async t => {
  const s = await serve(0).listening
  t.after(s.close)
  const pair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
  const key = { private: pair.privateKey, public: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) }
  let state = null
  async function call(method, name, body) {
    const where = '/api/stations/v1' + name
    const headers = await sign(key, { method, path: where, timestamp: Math.floor(Date.now() / 1000), body: Buffer.from(body || '') })
    state = (await (await fetch(s.url + where, { method, headers, body })).json()).state
  }
  const who = { // a good station with a heartbeat of 7 seconds, that calls /me at once
    async does({ code }) {
      await call('POST', '/enrol', JSON.stringify({ protocol: 'openfact.station/1', code: code.replace(/-/g, ''), public_key: Buffer.from(key.public).toString('base64'), name: 'x', kind: 'x', software: 'x' }))
      await call('GET', '/me')
      setTimeout(() => call('GET', '/me'), 7000)
    },
    async sees(test) {
      const fingerprint = (await key_id(key.public)).match(/.{4}/g).join(' ')
      for (let i = 0; i < 20; i++, await sleep(250)) if (test({ state, fingerprint })) return
      throw Error('the station still shows ' + state)
    }
  }
  await cases['enrolment, and proof of the key'](s, who)
  assert.equal(state, 'active')
})

test('the summary comes although something the driver started still writes in its folder', { timeout: 60000 }, async t => {
  // It goes on after the driver was killed, as a browser does while it closes.
  const writes = `const fs = require('node:fs'), end = Date.now() + 2500
    for (let i = 0; Date.now() < end; i++) try { fs.mkdirSync(process.argv[1] + '/profile/' + i % 50, { recursive: true }); fs.writeFileSync(process.argv[1] + '/profile/' + i % 50 + '/' + i, '') } catch {}`
  const command = made(t, `() => { require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(writes)}, folder], { detached: true, stdio: 'ignore' }).unref(); const end = Date.now() + 500; while (Date.now() < end); return { error: 'invalid', folder } }`)
  const { code, said, wrong } = await checked('--driver', command)
  assert.equal(code, 1)
  assert.match(said, /0 passed, 1 failed, 16 not tried, 0 left out\n$/)
  assert.equal(wrong, '')
})

test('with a person who can do nothing every case is not tried, and that is no pass', async () => {
  const p = spawn(process.execPath, [path.join(__dirname, 'check.cjs')], { stdio: ['pipe', 'pipe', 'inherit'] })
  let said = ''
  p.stdout.on('data', part => { said += part })
  p.stdin.end('s\n')
  const code = await new Promise(done => p.once('exit', done))
  assert.equal(code, 1)
  assert.match(said, /0 passed, 0 failed, 17 not tried, 0 left out/)
})

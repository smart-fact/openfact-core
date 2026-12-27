'use strict'
/* Tests of client.cjs in Node: node station/test-client.cjs
   test_client.py has the same tests under the same names. */
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const client = require('./client.cjs')
const { valid } = require('./valid.cjs')

const TAG = { kind: 'tag', value: '01020306' }
const OTHER = { kind: 'tag', value: '01020307' }
const ABOUT = { name: 'Cutting bench', kind: 'workstation', software: 'tests' }
const read = name => fs.readFileSync(path.join(__dirname, name), 'utf8')

/* Run as a child process, this file is a station that gets killed. */
if (process.argv[2] === 'child') child(...process.argv.slice(3))
else tests()

async function child(folder, server, what) {
  const station = await client.open({ server, store: client.folder_store(folder), ...ABOUT })
  if (what === 'record') for (let i = 0; i < 3; i++) await station.record('job.presented', { code: TAG, bay: i + 1 })
  if (what === 'send') station.start()
  console.log('ready')
  setInterval(() => {}, 1000)
}

function tests() {
  const folders = [], closing = []
  after(async () => {
    const ends = await Promise.allSettled(closing.map(async close => close()))
    for (const folder of folders) fs.rmSync(folder, { recursive: true, force: true })
    for (const end of ends) if (end.reason) throw end.reason
  })

  /* Time under the test's control. pass() is time going by; jump() is somebody changing the clock. */
  function clocks() {
    let passed = 0, jumped = 0
    return {
      wall: () => Date.now() + passed + jumped,
      steady: () => performance.now() + passed,
      pass: ms => { passed += ms },
      jump: ms => { jumped += ms },
      server: () => Date.now() + passed
    }
  }

  /* A server whose answers each test can replace: on['GET /me'] = (body, call) => [status, body, headers].
     'lost' in place of an answer closes the connection after the handler has done its work. */
  async function serve(clock = clocks()) {
    const s = { calls: [], wrong: [], held: new Map(), clock, state: 'active', again: null, shift: 0, on: {} }
    s.time = (ms = 0) => new Date(clock.server() + s.shift + ms).toISOString()
    s.error = (status, code, headers) => [status, { error: { code, words: 'Words for ' + code, server_time: s.time() } }, headers]
    s.ready = (answer = 'ready', seconds = 20, more = {}) => [200, { id: 'a' + s.calls.length, answer, words: 'Words for ' + answer,
      job: { label: 'Job 14284', lines: ['4 × 650 mm'] }, as_of: s.time(), valid_until: s.time(seconds * 1000), ask_again_seconds: 5, ...more }]
    s.take = body => [200, { server_time: s.time(), results: body.events.map(e => {
      const before = s.held.get(e.id), text = JSON.stringify(e)
      if (before && before !== text) return { id: e.id, result: 'refused', code: 'event_id_reused', words: 'Other content' }
      s.held.set(e.id, text)
      return { id: e.id, result: before ? 'already_held' : 'accepted', code: null, words: null }
    }) }]
    s.events = () => [...s.held.values()].map(t => JSON.parse(t))
    s.sent = what => s.calls.filter(c => c.what === what)
    const standard = {
      'POST /enrol': () => { s.state = 'waiting'; return [202, { state: 'waiting', fingerprint: s.fingerprint, station: { id: 'st1', name: ABOUT.name } }] },
      'GET /me': () => [200, { state: s.state, station: { id: 'st1', name: ABOUT.name }, place: { site: 'Unit 4', bench: 'CUT-01' },
        heartbeat_seconds: 30, offers: ['status', 'queue', 'tags', 'sign_in'], send_again_after: s.again, server_time: s.time() }],
      'POST /events': s.take,
      'POST /status': () => s.ready(),
      'GET /queue': () => [200, { jobs: [{ label: 'Job 14284', answer: 'ready', words: 'Cut next' }], as_of: s.time(), valid_until: s.time(20000), ask_again_seconds: 5 }],
      'POST /tags': () => s.ready('ready', 20, { job: { label: 'Job 14285', lines: [] } }),
      'POST /sign-ins': () => [201, { id: 'in1', url: 'http://localhost/sign-in/in1', check: '47', expires_at: s.time(300000), ask_again_seconds: 2 }],
      'GET /sign-ins/in1': () => [200, { state: 'signed_in', person: { name: 'OP-01', session: 'ses1', ends_at: s.time(3600000) } }],
      'POST /sign-outs': () => [204, '']
    }
    const web = http.createServer(async (req, res) => {
      let text = ''
      for await (const part of req) text += part
      const [prefix, name] = req.url.split('/api/stations/v1')
      const call = { what: req.method + ' ' + name, prefix, url: req.url, text, headers: req.headers, at: clock.steady() }
      s.calls.push(call)
      const request = { 'POST /enrol': 'enrol-request', 'POST /events': 'events-request', 'POST /status': 'status-request', 'POST /tags': 'tags-request', 'POST /sign-ins': 'sign-in-request', 'POST /sign-outs': 'sign-out-request' }[call.what]
      if (request) s.wrong.push(...valid(request, JSON.parse(text)))
      const id = req.headers['of-station-key'] || ''
      s.fingerprint = id.match(/.{4}/g)?.join(' ')
      const done = await (s.on[call.what] || standard[call.what])(text && JSON.parse(text), call)
      if (done === 'lost') return req.socket.destroy()
      const [status, body, headers] = done
      res.writeHead(status, headers)
      res.end(typeof body === 'string' ? body : JSON.stringify(body))
    })
    await new Promise(done => web.listen(0, 'localhost', done))
    s.url = 'http://localhost:' + web.address().port
    s.close = () => { web.closeAllConnections(); web.close(); assert.deepEqual(s.wrong, [], 'requests that break the format') }
    closing.push(s.close)
    return s
  }

  function folder() {
    const made = fs.mkdtempSync(path.join(os.tmpdir(), 'of-'))
    folders.push(made)
    return made
  }

  /* A store in memory, so a test can fill it or make it fail. */
  async function memory(state = null, records = []) {
    const pair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
    const key = { public: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)), private: pair.privateKey }
    return {
      records, fail: false,
      open: async () => ({ key, state, records }),
      dropped: [],
      write: async function ({ drop = [] }) {
        if (this.fail) throw Error('The disk is full')
        this.dropped.push(...drop)
      },
      close: async () => {}
    }
  }

  async function open(s, store = client.folder_store(folder()), enrolled = true) {
    const station = await client.open({ server: s.url, store, ...ABOUT, clock: s.clock })
    closing.push(() => station.close())
    if (enrolled) { await station.enrol('0123-4567-89AB'); s.state = 'active'; await station.me() }
    return station
  }

  async function signed_in(s, station) {
    await station.sign_in()
    await station.check_sign_in()
  }

  async function until(what, words = String(what)) {
    for (let i = 0; i < 500; i++) {
      if (await what()) return
      await new Promise(done => setTimeout(done, 10))
    }
    assert.fail('Never happened: ' + words)
  }
  const settle = (ms = 700) => new Promise(done => setTimeout(done, ms))
  const refuses = (promise, code) => assert.rejects(promise, e => e instanceof client.StationError && e.code === code || assert.fail(e.stack))

  function run(...args) {
    const p = spawn(process.execPath, [__filename, 'child', ...args], { stdio: ['ignore', 'pipe', 'inherit'] })
    p.ready = new Promise(done => p.stdout.once('data', done))
    p.gone = new Promise(done => p.once('exit', done))
    closing.push(() => p.kill('SIGKILL'))
    return p
  }

  test('the signatures client.py made are the ones this client makes', async () => {
    const vectors = JSON.parse(read('vectors.json'))
    let checked = 0
    for (const v of vectors.signed.filter(v => v.made_by === 'client.py')) {
      const { seed, public_key } = vectors.test_keys[v.key]
      const jwk = { kty: 'OKP', crv: 'Ed25519', d: Buffer.from(seed, 'hex').toString('base64url'), x: Buffer.from(public_key, 'base64').toString('base64url') }
      const key = { private: await crypto.subtle.importKey('jwk', jwk, 'Ed25519', false, ['sign']), public: Buffer.from(public_key, 'base64') }
      const body = Buffer.from(v.body)
      assert.equal(await client.signed_text({ ...v, body, key_id: await client.key_id(key.public) }), v.text, v.name)
      assert.deepEqual(await client.sign(key, { ...v, body }), v.headers, v.name)
      checked++
    }
    assert(checked >= 3)
  })

  test('addresses: https anywhere, http only to this computer, a path kept, a last slash dropped', () => {
    const { accepted, refused } = JSON.parse(read('vectors.json')).addresses
    for (const [given, base] of accepted) assert.equal(client.address(given), base, given)
    for (const given of refused) assert.throws(() => client.address(given), { code: 'address' }, given)
  })

  test('a server address with a path is called and signed under that path', async () => {
    const s = await serve()
    const station = await client.open({ server: s.url + '/works/', store: client.folder_store(folder()), ...ABOUT, clock: s.clock })
    closing.push(() => station.close())
    await station.enrol('0123456789AB')
    const call = s.calls[0]
    assert.equal(call.url, '/works/api/stations/v1/enrol')
    const h = call.headers
    const text = await client.signed_text({ method: 'POST', path: call.url, key_id: h['of-station-key'],
      timestamp: h['of-station-timestamp'], nonce: h['of-station-nonce'], body: Buffer.from(call.text) })
    const key = await crypto.subtle.importKey('raw', Buffer.from(JSON.parse(call.text).public_key, 'base64'), 'Ed25519', false, ['verify'])
    assert(await crypto.subtle.verify('Ed25519', key, Buffer.from(h['of-station-signature'], 'base64'), Buffer.from(text)))
  })

  test('enrolment sends the code without its dashes and offers the key', async () => {
    const s = await serve(), station = await open(s, undefined, false)
    assert.equal(station.state().state, 'new')
    await refuses(station.enrol('0123-4567'), 'invalid')
    const state = await station.enrol('o123-4567-89ab')
    const body = JSON.parse(s.calls[0].text)
    assert.deepEqual(valid('enrol-request', body), [])
    assert.equal(body.code, '0123456789AB')
    assert.equal(body.protocol, 'openfact.station/1')
    assert.equal(state.state, 'waiting')
    assert.match(state.fingerprint, /^[0-9a-f]{4}( [0-9a-f]{4}){3}$/)
    s.on['POST /enrol'] = () => s.error(422, 'code_not_accepted')
    s.on['GET /me'] = () => s.error(401, 'unauthenticated')
    await refuses(station.enrol('0123-4567-89AB'), 'code_not_accepted')
  })

  test('an enrolment whose answer is lost is found again, though its code is used', async () => {
    const s = await serve(), station = await open(s, undefined, false)
    s.on['POST /enrol'] = () => { s.state = 'waiting'; s.on['POST /enrol'] = () => s.error(422, 'code_not_accepted'); return 'lost' }
    s.on['GET /me'] = () => { delete s.on['GET /me']; return 'lost' }
    await refuses(station.enrol('0123-4567-89AB'), 'no_answer')
    assert.equal((await station.enrol('0123-4567-89AB')).state, 'waiting')
  })

  test('a call whose nonce the server has seen is signed again once: a browser repeats a request by itself', async () => {
    const s = await serve(), station = await open(s, undefined, false)
    s.on['POST /enrol'] = () => { s.state = 'waiting'; s.on['POST /enrol'] = () => s.error(422, 'code_not_accepted'); return s.error(401, 'nonce_used') }
    assert.equal((await station.enrol('0123-4567-89AB')).state, 'waiting')
    const [first, second] = s.sent('POST /enrol')
    assert.notEqual(first.headers['of-station-nonce'], second.headers['of-station-nonce'])
    s.on['GET /me'] = () => s.error(401, 'nonce_used')
    await refuses(station.me(), 'nonce_used')
    assert.equal(s.sent('GET /me').length, 3)
  })

  test('station folders and keys must be private and owned by this user', async () => {
    const where = folder()
    fs.chmodSync(where, 0o755)
    await refuses(client.folder_store(where).open(), 'unsafe_store')
    assert.deepEqual(fs.readdirSync(where), [])
    fs.chmodSync(where, 0o700)
    const store = client.folder_store(where)
    await store.open()
    await store.close()
    fs.chmodSync(path.join(where, 'key.json'), 0o644)
    await refuses(client.folder_store(where).open(), 'unsafe_store')
    const link = path.join(folder(), 'linked')
    fs.symlinkSync(where, link)
    await refuses(client.folder_store(link).open(), 'unsafe_store')
  })

  test('the key file is readable only by its user, and the store opens again as it was', async () => {
    const s = await serve(), where = folder()
    const station = await open(s, client.folder_store(where))
    assert.equal(fs.statSync(path.join(where, 'key.json')).mode & 0o777, 0o600)
    const { fingerprint } = station.state()
    await station.close()
    fs.writeFileSync(path.join(where, 'events', '000000000009.json.tmp'), '{"half')
    const again = await open(s, client.folder_store(where), false)
    assert.equal(again.state().fingerprint, fingerprint)
    assert.equal(again.state().state, 'active')
    assert.equal(again.state().place.bench, 'CUT-01')
    await again.close()
    await refuses(client.open({ server: 'https://other.example', store: client.folder_store(where), ...ABOUT }), 'other_server')
  })

  test('an event has every field of the format', async () => {
    const s = await serve(), station = await open(s)
    await signed_in(s, station)
    await station.ask(TAG, 2)
    const started = await station.record('work.started', { code: TAG, bay: 2 })
    assert.deepEqual(valid('event', started), [])
    assert.equal(started.person, 'ses1')
    assert.deepEqual(started.told, { answer: 'ready', confirmed: true })
    const problem = await station.record('work.problem', { code: TAG, work: started.work, data: { words: 'Säge stumpf' } })
    assert.deepEqual(valid('event', problem), [])
    assert.equal(problem.work, started.work)
    const weight = await station.record('weight.read', { data: { net_g: 1120, gross_g: 1760, tare_g: 640 } })
    assert.deepEqual(valid('event', weight), [])
    assert.deepEqual([started.number, problem.number, weight.number], [1, 2, 3])
  })

  test('an event that the format does not allow is refused before it gets a number', async () => {
    const s = await serve(), station = await open(s)
    await refuses(station.record('job.removed', { code: TAG }), 'invalid')
    await refuses(station.record('job.presented'), 'invalid')
    await refuses(station.record('job.presented', { code: { kind: 'tag', value: '0102030a' } }), 'invalid')
    await refuses(station.record('weight.read', { data: { net_g: 1 } }), 'invalid')
    await refuses(station.record('station.fault', { data: { words: 'x'.repeat(70000) } }), 'invalid')
    await refuses(station.record('work.finished', { work: '01JZ0000000000000000000000' }), 'person_needed')
    await signed_in(s, station)
    await refuses(station.record('work.finished', {}), 'invalid')
    await refuses(station.record('work.problem', { work: '01JZ0000000000000000000000', data: { words: 'ä'.repeat(201) } }), 'invalid')
    assert.equal((await station.record('job.presented', { code: TAG })).number, 1)
  })

  test('work starts without a confirmed status only by a choice that says so', async () => {
    const s = await serve(), station = await open(s)
    await signed_in(s, station)
    s.on['POST /status'] = () => 'lost'
    await station.ask(TAG)
    await refuses(station.record('work.started', { code: TAG }), 'not_confirmed')
    assert.equal((await station.record('work.started', { code: TAG, unconfirmed: true })).told, null)
    delete s.on['POST /status']
    await station.ask(TAG)
    await refuses(station.record('work.started', { code: OTHER }), 'not_confirmed')
    s.clock.pass(21000)
    const late = await station.record('work.started', { code: TAG, unconfirmed: true })
    assert.deepEqual(late.told, { answer: 'ready', confirmed: false })
  })

  test('what a station showed about one code is not told about another', async () => {
    const s = await serve(), station = await open(s)
    await station.ask(TAG)
    assert.equal((await station.record('job.presented', { code: OTHER })).told, null)
    assert.equal((await station.record('job.presented', { code: TAG })).told.answer, 'ready')
  })

  test('an answer to /events lost after the server took the batch: the same events, no doubles', async () => {
    const s = await serve(), station = await open(s)
    for (let i = 0; i < 3; i++) await station.record('job.presented', { code: TAG, bay: i + 1 })
    s.on['POST /events'] = body => { s.take(body); delete s.on['POST /events']; return 'lost' }
    station.start()
    await until(() => s.sent('POST /events').length === 1)
    await settle()
    assert.equal(station.state().waiting, 3)
    s.clock.pass(6100)
    await until(() => station.state().waiting === 0)
    const [first, second] = s.sent('POST /events')
    assert.equal(first.text, second.text)
    assert.notEqual(first.headers['of-station-nonce'], second.headers['of-station-nonce'])
    assert.deepEqual(s.events().map(e => e.number), [1, 2, 3])
    assert.equal(station.refused().length, 0)
  })

  test('killed between recording and sending: nothing lost, no number repeated or skipped', async () => {
    const s = await serve(), where = folder()
    await (await open(s, client.folder_store(where))).close()
    const p = run(where, s.url, 'record')
    await p.ready
    p.kill('SIGKILL'); await p.gone
    const station = await open(s, client.folder_store(where), false)
    assert.equal(station.state().waiting, 3)
    assert.equal((await station.record('job.presented', { code: TAG })).number, 4)
    station.start()
    await until(() => s.held.size === 4)
    assert.deepEqual(s.events().map(e => e.number), [1, 2, 3, 4])
  })

  test('killed between sending and hearing back: the same content again, and the numbers go on', async () => {
    const s = await serve(), where = folder()
    const before = await open(s, client.folder_store(where))
    for (let i = 0; i < 2; i++) await before.record('job.presented', { code: TAG })
    await before.close()
    s.on['POST /events'] = body => { s.take(body); return new Promise(() => {}) }
    const p = run(where, s.url, 'send')
    await until(() => s.held.size === 2)
    p.kill('SIGKILL'); await p.gone
    delete s.on['POST /events']
    const station = await open(s, client.folder_store(where), false)
    station.start()
    await until(() => station.state().waiting === 0)
    const [first, second] = s.sent('POST /events')
    assert.equal(first.text, second.text)
    assert.equal(station.refused().length, 0)
    await station.close()
    const later = await open(s, client.folder_store(where), false)
    assert.equal((await later.record('job.presented', { code: TAG })).number, 3)
  })

  test('two events recorded at once, and one the store could not keep: no number repeated or skipped', async () => {
    const s = await serve(), store = await memory(), station = await open(s, store)
    const pair = await Promise.all([1, 2].map(bay => station.record('job.presented', { code: TAG, bay })))
    assert.deepEqual(pair.map(e => e.number), [1, 2])
    store.fail = true
    await assert.rejects(station.record('job.presented', { code: TAG }), /disk is full/)
    store.fail = false
    assert.equal((await station.record('job.presented', { code: TAG })).number, 3)
    assert.equal(station.state().waiting, 3)
  })

  test('the time learned later in the same run corrects an event recorded before it', async () => {
    const s = await serve(), where = folder()
    await (await open(s, client.folder_store(where))).close()
    s.clock.jump(-86400000)
    s.on['GET /me'] = () => 'lost'
    const station = await open(s, client.folder_store(where), false)
    const happened = s.clock.server()
    const event = await station.record('job.presented', { code: TAG })
    assert.equal(event.time_known, false)
    s.clock.pass(600000)
    s.clock.jump(86400000)
    delete s.on['GET /me']
    s.on['POST /events'] = () => s.error(503, 'unavailable')
    await station.me()
    const [corrected] = station.waiting()
    assert.equal(corrected.time_known, true)
    assert(Math.abs(Date.parse(corrected.at) - happened) < 2000, corrected.at)
    await station.close()
    const later = await open(s, client.folder_store(where), false)
    assert.deepEqual(later.waiting(), [corrected])
  })

  test('the time learned only in a later run leaves the event as it was, and says so', async () => {
    const s = await serve(), where = folder()
    await (await open(s, client.folder_store(where))).close()
    s.clock.jump(-86400000)
    const station = await open(s, client.folder_store(where), false)
    const event = await station.record('job.presented', { code: TAG })
    await station.close()
    const later = await open(s, client.folder_store(where), false)
    later.start()
    await until(() => s.held.size === 1)
    assert.deepEqual(s.events()[0], event)
    assert.equal(event.time_known, false)
  })

  test('an event keeps the content it was first sent with, whatever the time does later', async () => {
    const s = await serve(), station = await open(s)
    const event = await station.record('job.presented', { code: TAG })
    s.on['POST /events'] = () => s.error(503, 'unavailable')
    station.start()
    await until(() => s.sent('POST /events').length === 1)
    s.shift = 200000
    await station.me()
    delete s.on['POST /events']
    s.clock.pass(6100)
    await until(() => s.held.size === 1)
    assert.deepEqual(s.events()[0], event)
  })

  test('a clock more than five minutes wrong is corrected once from the refusal, and only once', async () => {
    const s = await serve(), station = await open(s, undefined, false)
    s.clock.jump(-900000)
    const skewed = (body, call) => Math.abs(+call.headers['of-station-timestamp'] * 1000 - s.clock.server()) > 300000
    s.on['GET /me'] = (body, call) => { if (skewed(body, call)) return s.error(401, 'clock_skew'); delete s.on['GET /me']; return s.on['GET /me']?.() || [200, { state: 'active', station: { id: 'st1', name: 'x' }, place: null, heartbeat_seconds: 30, offers: [], send_again_after: null, server_time: s.time() }] }
    s.on['POST /enrol'] = (body, call) => skewed(body, call) ? s.error(401, 'clock_skew') : [202, { state: 'waiting', fingerprint: s.fingerprint, station: { id: 'st1', name: 'x' } }]
    await station.enrol('0123456789AB')
    assert.equal(s.sent('POST /enrol').length, 2)
    await station.me()
    assert.equal(s.sent('GET /me').length, 1)
    s.on['GET /me'] = () => s.error(401, 'clock_skew')
    await refuses(station.me(), 'clock_skew')
    assert.equal(s.sent('GET /me').length, 3)
  })

  test('now is the server\'s time once the station has heard it, whatever the computer\'s clock does', async () => {
    const s = await serve(), station = await open(s, undefined, false)
    s.shift = 420000
    assert.equal(station.state().time_known, false)
    assert(Math.abs(station.now() - s.clock.wall()) < 1000, 'the computer\'s own until then')
    await station.enrol('0123-4567-89AB')
    await station.me()
    assert.equal(station.state().time_known, true)
    for (const jump of [0, -7200000]) {
      s.clock.jump(jump)
      s.clock.pass(5000)
      assert(Math.abs(station.now() - Date.parse(s.time())) < 1000, String(jump))
    }
  })

  test('a ulid sorts by its time, and work can be given one before it starts', async () => {
    const s = await serve(), station = await open(s), work = client.ulid(station.now())
    assert.match(work, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/)
    assert.equal(client.ulid(Date.parse('2027-01-12T09:14:05.482Z')).slice(0, 10), '01MC4JT49A')
    assert(client.ulid(1000) < client.ulid(2000) && client.ulid(1000) !== client.ulid(1000))
    await signed_in(s, station)
    assert.equal((await station.record('work.started', { code: TAG, work, unconfirmed: true })).work, work)
  })

  test('a clock put back or forward does not move an event', async () => {
    const s = await serve(), station = await open(s)
    for (const jump of [-7200000, 14400000]) {
      s.clock.jump(jump)
      const event = await station.record('job.presented', { code: TAG })
      assert(Math.abs(Date.parse(event.at) - s.clock.server()) < 2000, event.at)
    }
  })

  test('confirmed is worked out when it is read, on time that passes', async () => {
    const s = await serve(), station = await open(s)
    const answer = await station.ask(TAG)
    assert.equal(answer.confirmed, true)
    s.clock.jump(-3600000)
    assert.equal(answer.confirmed, true)
    s.clock.pass(19000)
    assert.equal(answer.confirmed, true)
    s.clock.pass(1500)
    assert.equal(answer.confirmed, false)
    assert.equal(answer.answer, 'ready')
    assert.equal(station.answer().confirmed, false)
    assert.equal(JSON.parse(JSON.stringify(answer)).confirmed, false)
  })

  test('an answer is never good for longer than 60 seconds, nor past its own end', async () => {
    const s = await serve(), station = await open(s)
    s.on['POST /status'] = () => s.ready('ready', 3600)
    const long = await station.ask(TAG)
    s.clock.pass(59000)
    assert.equal(long.confirmed, true)
    s.clock.pass(1500)
    assert.equal(long.confirmed, false)
    s.on['POST /status'] = () => s.ready('ready', 5, { as_of: s.time(-50000) })
    const old = await station.ask(TAG)
    assert.equal(old.confirmed, true)
    s.clock.pass(6000)
    assert.equal(old.confirmed, false)
  })

  test('a computer that slept has nothing confirmed, and its time is asked for again', async () => {
    const s = await serve(), station = await open(s)
    const answer = await station.ask(TAG)
    s.clock.jump(3600000) // what a browser sees after sleep: the wall clock moved, the steady one did not
    assert.equal(answer.confirmed, false)
    const event = await station.record('job.presented', { code: TAG })
    assert.equal(event.time_known, false)
    station.start()
    await until(() => s.held.size === 1)
    assert.equal(s.events()[0].time_known, true)
  })

  test('a status answer that arrives after a newer one never replaces it', async () => {
    const s = await serve(), station = await open(s), release = []
    s.on['POST /status'] = () => new Promise(done => release.push(done))
    const first = station.ask(TAG)
    await until(() => release.length === 1)
    const second = station.ask(TAG)
    await until(() => release.length === 2)
    release[1](s.ready('held'))
    await second
    release[0](s.ready('ready'))
    await first
    assert.equal(station.answer().answer, 'held')
  })

  test('a status answer that arrives after another code was presented is dropped', async () => {
    const s = await serve(), station = await open(s), release = []
    s.on['POST /status'] = () => new Promise(done => release.push(done))
    const first = station.ask(TAG)
    await until(() => release.length === 1)
    const second = station.ask(OTHER)
    await until(() => release.length === 2)
    release[0](s.ready('ready'))
    await first
    assert.equal(station.answer().answer, null)
    assert.equal(station.answer().confirmed, false)
    assert.deepEqual(station.answer().code, OTHER)
    release[1](s.ready('held'))
    assert.equal((await second).answer, 'held')
    station.clear()
    assert.equal(station.answer(), null)
  })

  test('an old answer is not confirmed once a newer one replaced it', async () => {
    const s = await serve(), station = await open(s)
    const old = await station.ask(TAG)
    s.on['POST /status'] = () => s.ready('held')
    await station.ask(TAG)
    assert.equal(old.confirmed, false)
    assert.equal(station.answer().confirmed, true)
  })

  /* One answer for each bay: s.told[value] is what the server says about a code. */
  async function dock() {
    const s = await serve(), station = await open(s)
    s.told = { [TAG.value]: ['ready'], [OTHER.value]: ['held'] }
    s.on['POST /status'] = ({ code }) => s.ready(...s.told[code.value])
    s.asked = bay => s.sent('POST /status').filter(c => JSON.parse(c.text).bay === bay).length
    return [s, station]
  }

  test('each bay has its own answer, and a code presented at one touches no other', async () => {
    const [s, station] = await dock()
    const one = await station.ask(TAG, 1), two = await station.ask(OTHER, 2)
    assert.deepEqual([one.answer, one.confirmed, one.bay], ['ready', true, 1])
    assert.deepEqual([two.answer, two.confirmed, two.bay], ['held', true, 2])
    assert.equal(station.answer(1), one)
    assert.equal(station.answer(2), two)
    assert.equal(station.answer(), null)
    s.on['POST /status'] = () => 'lost'
    assert.equal((await station.ask(OTHER, 1)).answer, null)
    assert.equal(one.confirmed, false)
    assert.equal(station.answer(2), two)
    assert.equal(two.confirmed, true)
    station.clear(1)
    assert.equal(station.answer(1), null)
    assert.equal(station.answer(2), two)
    station.clear()
    assert.equal(station.answer(2), two)
  })

  test('a screen that clears a bay as soon as it changes breaks nothing', async () => {
    const [, station] = await dock()
    const forget = station.changed(() => { forget(); station.clear(1) })
    assert.equal(await station.ask(TAG, 1), null)
  })

  test('an answer that comes late goes to its own bay', async () => {
    const s = await serve(), station = await open(s), release = []
    s.on['POST /status'] = () => new Promise(done => release.push(done))
    const first = station.ask(TAG, 1)
    await until(() => release.length === 1)
    const second = station.ask(OTHER, 2)
    await until(() => release.length === 2)
    release[1](s.ready('held'))
    assert.equal((await second).answer, 'held')
    release[0](s.ready('ready'))
    assert.deepEqual([(await first).answer, (await first).confirmed], ['ready', true])
    assert.deepEqual([station.answer(2).answer, station.answer(2).confirmed], ['held', true])
  })

  test('each bay is asked about again at its own pace', async () => {
    const [s, station] = await dock()
    s.told = { [TAG.value]: ['ready', 60, { ask_again_seconds: 5 }], [OTHER.value]: ['held', 60, { ask_again_seconds: 30 }] }
    station.start()
    await station.ask(TAG, 1)
    await station.ask(OTHER, 2)
    s.told[TAG.value][0] = 'held'
    s.clock.pass(6000)
    await until(() => station.answer(1).answer === 'held')
    assert.deepEqual([s.asked(1), s.asked(2)], [2, 1])
    s.told[OTHER.value][0] = 'ready'
    s.clock.pass(25000)
    await until(() => station.answer(2).answer === 'ready')
    await until(() => s.asked(1) === 3)
    station.clear(1)
    s.clock.pass(31000)
    await until(() => s.asked(2) === 3)
    await settle()
    assert.deepEqual([s.asked(1), s.asked(2)], [3, 3])
  })

  test('the screen hears when the answer of any bay is no longer confirmed', async () => {
    const [s, station] = await dock(), heard = []
    s.told[OTHER.value] = ['held', 60]
    station.changed(() => heard.push([station.answer(1)?.confirmed, station.answer(2)?.confirmed].join()))
    station.start()
    await station.ask(TAG, 1)
    await station.ask(OTHER, 2)
    s.on['POST /status'] = () => new Promise(() => {}) // no answer yet, so only time has gone by
    s.clock.pass(21000)
    await until(() => heard.at(-1) === 'false,true')
  })

  test('an event is told what its own bay was showing', async () => {
    const [s, station] = await dock()
    await signed_in(s, station)
    await station.ask(TAG, 1)
    await station.ask(OTHER, 2)
    const told = async about => (await station.record('job.presented', about)).told
    assert.deepEqual(await told({ code: TAG, bay: 1 }), { answer: 'ready', confirmed: true })
    assert.deepEqual(await told({ code: OTHER, bay: 2 }), { answer: 'held', confirmed: true })
    assert.equal(await told({ code: TAG, bay: 2 }), null)
    assert.equal(await told({ code: TAG }), null)
    await refuses(station.record('work.started', { code: TAG, bay: 2 }), 'not_confirmed')
    assert.equal((await station.record('weight.read', { bay: 2, data: { net_g: 1, gross_g: 2, tare_g: 1 } })).told.answer, 'held')
  })

  test('200 with something that is not the format is no answer, never an acceptance', async () => {
    const s = await serve(), station = await open(s)
    const page = '<!DOCTYPE html><title>Sign in</title>'
    await station.record('job.presented', { code: TAG })
    const e = station.waiting()[0]
    const wrong = [
      () => [200, page, { 'Content-Type': 'text/html' }], () => [200, ''], () => [200, 'null'], () => [200, []], () => [204, ''],
      () => [302, page, { Location: '/api/stations/v1/moved' }],
      () => [200, { results: [] , server_time: s.time() }],
      () => [200, { results: [{ id: 'other', result: 'accepted', code: null, words: null }], server_time: s.time() }],
      () => [200, { results: [{ id: e.id, result: 'fine', code: null, words: null }], server_time: s.time() }],
      () => [200, { results: [{ id: e.id, result: 'accepted' }], server_time: s.time() }],
      () => [200, { results: [{ id: e.id, result: 'accepted', code: null, words: null }] }]
    ]
    s.on['GET /moved'] = () => [200, { results: [{ id: e.id, result: 'accepted', code: null, words: null }], server_time: s.time() }]
    station.start()
    for (const answer of wrong) {
      const before = s.sent('POST /events').length
      s.on['POST /events'] = answer
      await until(() => { s.clock.pass(20000); return s.sent('POST /events').length > before })
    }
    await station.stop()
    assert.equal(station.state().waiting, 1)
    assert.equal(station.state().problem.code, 'no_answer')
    for (const answer of [wrong[0], wrong[3], () => s.ready('fine'), () => s.ready('ready', 20, { job: undefined }), () => s.ready('ready', 20, { as_of: 'yesterday' })]) {
      s.on['POST /status'] = answer
      const shown = await station.ask(TAG)
      assert.deepEqual([shown.answer, shown.confirmed], [null, false])
    }
    s.on['GET /me'] = wrong[0]
    await refuses(station.me(), 'no_answer')
    s.on['GET /me'] = () => [403, page]
    await refuses(station.me(), 'no_answer')
    assert.equal(station.state().state, 'active')
  })

  test('one event refused among others accepted is kept where a person can see it, and not sent again', async () => {
    const s = await serve(), station = await open(s)
    const events = []
    for (let i = 0; i < 3; i++) events.push(await station.record('job.presented', { code: TAG, bay: i + 1 }))
    s.on['POST /events'] = body => {
      const answer = s.take(body)
      answer[1].results[1] = { id: events[1].id, result: 'refused', code: 'unknown_bay', words: 'There is no bay 2' }
      return answer
    }
    station.start()
    await until(() => station.state().waiting === 0)
    assert.deepEqual(station.refused(), [{ event: events[1], code: 'unknown_bay', words: 'There is no bay 2' }])
    s.clock.pass(400000)
    await settle()
    assert.equal(s.sent('POST /events').length, 1)
  })

  test('a refused event stays until a person clears it, and nothing else goes with it', async () => {
    const s = await serve(), where = folder(), station = await open(s, client.folder_store(where))
    for (let i = 0; i < 3; i++) await station.record('job.presented', { code: TAG, bay: i + 1 })
    s.on['POST /events'] = body => [200, { server_time: s.time(), results: body.events.map(e =>
      e.bay < 3 ? { id: e.id, result: 'refused', code: 'unknown_bay', words: 'There is no such bay' } : { id: e.id, result: 'accepted', code: null, words: null }) }]
    station.start()
    await until(() => station.state().waiting === 0)
    station.stop()
    const [first, second] = station.refused().map(r => r.event.id), late = await station.record('job.presented', { code: OTHER })
    let heard = 0
    station.changed(() => heard++)
    await station.clear_refused(first)
    assert.equal(heard, 1)
    await station.clear_refused(first)
    await station.clear_refused(late.id)
    assert.deepEqual(station.refused().map(r => r.event.id), [second])
    assert.deepEqual(station.waiting(), [late])
    await station.close()
    const again = await open(s, client.folder_store(where), false)
    assert.deepEqual(again.refused().map(r => r.event.id), [second])
    assert.deepEqual([again.state().waiting, again.state().sent], [1, 1])
    await again.clear_refused(second)
    assert.equal((await again.record('job.presented', { code: TAG })).number, 5)
  })

  test('a refused event the store could not drop is still there', async () => {
    const event = { id: '01JZ0000000000000000000000' }, refused = { code: 'unknown_bay', words: 'There is no bay 2' }
    const s = await serve(), store = await memory(null, [{ number: 1, text: JSON.stringify(event), refused, sent: null }])
    const station = await open(s, store, false)
    store.fail = true
    await assert.rejects(station.clear_refused(event.id), /The disk is full/)
    assert.deepEqual(station.refused(), [{ event, ...refused }])
  })

  const numbers = call => JSON.parse(call.text).events.map(e => e.number)
  const texts = call => JSON.parse(call.text).events.map(e => JSON.stringify(e))

  test('a restored server asks again for what it lost: unchanged, oldest first, once for each number', async () => {
    const s = await serve(), where = folder()
    let station = await open(s, client.folder_store(where))
    for (let i = 0; i < 4; i++) await station.record('job.presented', { code: TAG, bay: i + 1 })
    s.on['POST /events'] = body => {
      const answer = s.take(body)
      answer[1].results[1] = { id: body.events[1].id, result: 'refused', code: 'unknown_bay', words: 'There is no bay 2' }
      return answer
    }
    station.start()
    await until(() => station.state().waiting === 0)
    assert.equal(station.state().sent, 3)
    const first = texts(s.sent('POST /events')[0])
    delete s.on['POST /events']
    await station.close()
    for (const [id, text] of s.held) if (JSON.parse(text).number > 1) s.held.delete(id)
    s.again = 1
    station = await open(s, client.folder_store(where), false)
    station.start()
    await until(() => s.sent('POST /events').length === 2)
    assert.deepEqual(texts(s.sent('POST /events')[1]), [first[2], first[3]])
    s.clock.pass(31000)
    await settle()
    await station.close()
    station = await open(s, client.folder_store(where), false)
    await station.me()
    station.start()
    await settle()
    assert.equal(s.sent('POST /events').length, 2)
    s.again = 0
    s.clock.pass(31000)
    await until(() => s.sent('POST /events').length === 3)
    assert.deepEqual(numbers(s.sent('POST /events')[2]), [1, 3, 4])
    await settle(100)
    assert.deepEqual([station.state().sent, station.state().refused], [3, 1])
    assert.equal((await station.record('job.presented', { code: TAG })).number, 5)
  })

  test('sending again goes on where it stopped, before newer events, and does not count as waiting', async () => {
    const s = await serve(), where = folder()
    let station = await open(s, client.folder_store(where))
    for (let i = 0; i < 60; i++) await station.record('job.presented', { code: TAG })
    station.start()
    await until(() => station.state().waiting === 0)
    const before = s.sent('POST /events').length
    s.held.clear()
    s.again = 0
    s.on['POST /events'] = body => { s.on['POST /events'] = () => s.error(503, 'unavailable'); return s.take(body) }
    s.clock.pass(31000)
    await until(() => s.sent('POST /events').length === before + 2)
    assert.equal(station.state().waiting, 0)
    await station.record('job.presented', { code: TAG })
    await station.close()
    delete s.on['POST /events']
    station = await open(s, client.folder_store(where), false)
    s.again = 58 // a higher number does not end what a lower one began
    await station.me()
    station.start()
    await until(() => s.held.size === 61)
    const calls = s.sent('POST /events').slice(before)
    assert.deepEqual(numbers(calls[0]), Array.from({ length: 50 }, (_, i) => i + 1))
    assert.deepEqual(numbers(calls.at(-1)), Array.from({ length: 11 }, (_, i) => i + 51))
  })

  test('a lower number that comes while events are being sent again skips none', async () => {
    const s = await serve(), station = await open(s)
    for (let i = 0; i < 9; i++) await station.record('job.presented', { code: TAG })
    station.start()
    await until(() => station.state().waiting === 0)
    s.held.clear()
    let release
    s.on['POST /events'] = body => { delete s.on['POST /events']; return new Promise(done => { release = () => done(s.take(body)) }) }
    s.again = 6
    await station.me()
    await until(() => release)
    s.again = 2
    await station.me()
    release()
    await until(() => s.held.size === 7)
    assert.deepEqual(s.events().map(e => e.number).sort(), [3, 4, 5, 6, 7, 8, 9])
  })

  test('sent events are kept for 30 days, at most the newest 10,000', async () => {
    const s = await serve(), event = await (await open(s, undefined, false)).record('job.presented', { code: TAG })
    const records = Array.from({ length: 10000 }, (_, i) => ({ number: i + 1, text: JSON.stringify({ ...event, number: i + 1 }), refused: null, sent: s.clock.server() }))
    const store = await memory(null, records), station = await open(s, store)
    await station.record('job.presented', { code: TAG })
    station.start()
    await until(() => station.state().waiting === 0)
    assert.equal(station.state().sent, 10000)
    assert.deepEqual(store.dropped, [1])
    s.clock.pass(29 * 86400000)
    await station.me()
    assert.equal(station.state().sent, 10000)
    s.clock.pass(2 * 86400000)
    await station.me()
    assert.equal(station.state().sent, 0)
    assert.equal(station.state().waiting, 0)
  })

  test('the numbers go on after every event was forgotten', async () => {
    const s = await serve(), where = folder()
    let station = await open(s, client.folder_store(where))
    await station.record('job.presented', { code: TAG })
    station.start()
    await until(() => station.state().sent === 1)
    s.clock.pass(31 * 86400000)
    await station.me()
    assert.equal(station.state().sent, 0)
    await station.close()
    station = await open(s, client.folder_store(where), false)
    assert.equal((await station.record('job.presented', { code: TAG })).number, 2)
  })

  test('no answer, 503 and 429: tried again after 5 seconds, doubling, and Retry-After is obeyed', async () => {
    const s = await serve(), station = await open(s)
    await station.record('job.presented', { code: TAG })
    s.on['POST /events'] = () => s.error(503, 'unavailable')
    station.start()
    const tries = () => s.sent('POST /events').length
    await until(() => tries() === 1)
    for (const [seconds, n] of [[3, 1], [4, 2], [7, 2], [6, 3], [16, 3], [9, 4]]) {
      if (n === 3 && seconds === 16) s.on['POST /events'] = () => s.error(429, 'throttled', { 'Retry-After': '900' })
      await settle(400)
      s.clock.pass(seconds * 1000)
      await until(() => tries() === n)
      await settle(400)
      assert.equal(tries(), n)
    }
    s.clock.pass(890000)
    await settle()
    assert.equal(tries(), 4)
    delete s.on['POST /events']
    s.clock.pass(12000)
    await until(() => s.held.size === 1)
  })

  test('when the server answers again after an outage, the events that wait go at once', async () => {
    const s = await serve(), station = await open(s), all = ['POST /events', 'POST /status', 'GET /me']
    station.start()
    await station.ask(TAG)
    for (const what of all) s.on[what] = () => 'lost'
    await station.record('job.presented', { code: TAG })
    for (const [i, seconds] of [7, 13, 25, 0].entries()) { // the next try would be 40 seconds away
      await until(() => s.sent('POST /events').length === i + 1)
      await settle(400)
      s.clock.pass(seconds * 1000)
    }
    for (const what of all) delete s.on[what]
    s.clock.pass(6000) // the status is asked again
    await until(() => s.held.size === 1)
    assert.equal(s.sent('POST /events').length, 5)
  })

  test('a try that was under way when the server came back is made again at once', async () => {
    const s = await serve(), station = await open(s)
    let let_go
    s.on['POST /events'] = () => new Promise(done => { let_go = () => done('lost') })
    s.on['POST /status'] = () => 'lost'
    await station.record('job.presented', { code: TAG })
    station.start()
    await until(() => let_go)
    await station.ask(TAG).catch(() => {})
    delete s.on['POST /status']
    await station.ask(TAG)
    delete s.on['POST /events']
    const back = performance.now()
    let_go()
    await until(() => s.held.size === 1)
    assert(performance.now() - back < 3000, 'it waited as after any other failure')
  })

  test('a server that gives no answer about events alone, or says when to come back, is left its time', async () => {
    const s = await serve(), station = await open(s), tries = () => s.sent('POST /events').length
    s.on['POST /events'] = () => 'lost'
    await station.record('job.presented', { code: TAG })
    station.start()
    await until(() => tries() === 1)
    for (const [seconds, n] of [[3, 1], [4, 2], [7, 2]]) {
      await settle(400)
      s.clock.pass(seconds * 1000)
      await station.ask(TAG) // answered each time
      await until(() => tries() === n)
      await settle(400)
      assert.equal(tries(), n)
    }
    s.on['POST /events'] = () => [502, 'Bad gateway', { 'Retry-After': '900' }]
    s.clock.pass(6000)
    await until(() => tries() === 3)
    await settle(400)
    s.on['POST /status'] = () => 'lost'
    await station.ask(TAG).catch(() => {})
    delete s.on['POST /status']
    await station.ask(TAG)
    await settle()
    assert.equal(tries(), 3)
  })

  test('at most 50 events and 64 KiB in one batch, one batch at a time, oldest first', async () => {
    const s = await serve(), station = await open(s)
    let open_now = 0, most = 0
    s.on['POST /events'] = async (body, call) => {
      most = Math.max(most, ++open_now)
      assert(body.events.length <= 50 && Buffer.byteLength(call.text) <= 65536)
      await settle(30)
      open_now--
      return s.take(body)
    }
    for (let i = 0; i < 60; i++) await station.record('job.presented', { code: TAG })
    for (let i = 0; i < 3; i++) await station.record('station.fault', { data: { words: 'é'.repeat(15000) } })
    station.start()
    await until(() => station.state().waiting === 0)
    assert.equal(most, 1)
    assert.deepEqual(s.events().map(e => e.number), Array.from({ length: 63 }, (_, i) => i + 1))
  })

  test('revoked while events wait: kept, shown, not sent, and no more calls', async () => {
    const s = await serve(), where = folder(), station = await open(s, client.folder_store(where))
    const answer = await station.ask(TAG)
    await station.record('job.presented', { code: TAG })
    s.on['GET /me'] = s.on['POST /events'] = s.on['POST /status'] = () => s.error(403, 'station_revoked')
    station.start()
    await until(() => station.state().state === 'revoked')
    await settle(100)
    assert.equal(answer.confirmed, false)
    const calls = s.calls.length
    s.clock.pass(400000)
    await settle()
    await station.ask(TAG)
    await refuses(station.me(), 'station_revoked')
    await station.close()
    const later = await open(s, client.folder_store(where), false)
    later.start()
    await settle()
    assert.equal(s.calls.length, calls)
    assert.equal(later.state().state, 'revoked')
    assert.equal(later.waiting().length, 1)
  })

  test('a late answer to /me does not bring a revoked station back', async () => {
    const s = await serve(), station = await open(s)
    let release
    s.on['GET /me'] = () => new Promise(done => { release = done })
    const late = station.me()
    await until(() => release)
    s.on['POST /status'] = () => s.error(403, 'station_revoked')
    await station.ask(TAG)
    release([200, { state: 'active', station: { id: 'st1', name: 'x' }, place: null, heartbeat_seconds: 30, offers: [], send_again_after: null, server_time: s.time() }])
    await late.catch(() => {})
    assert.equal(station.state().state, 'revoked')
  })

  test('while waiting for approval only /me is called, and events are kept for later', async () => {
    const s = await serve(), station = await open(s, undefined, false)
    await station.enrol('0123456789AB')
    await station.record('job.presented', { code: TAG })
    station.start()
    await station.ask(TAG)
    await settle()
    assert.deepEqual([...new Set(s.calls.map(c => c.what))], ['POST /enrol', 'GET /me'])
    s.state = 'active'
    s.clock.pass(31000)
    await until(() => s.held.size === 1)
  })

  test('two processes on one store: the second is told, and a killed one leaves it free', async () => {
    const s = await serve(), where = folder()
    await (await open(s, client.folder_store(where))).close()
    const p = run(where, s.url, 'hold')
    await p.ready
    await refuses(open(s, client.folder_store(where), false), 'store_held')
    p.kill('SIGKILL'); await p.gone
    const station = await open(s, client.folder_store(where), false)
    await refuses(open(s, client.folder_store(where), false), 'store_held')
    await station.close()
    await (await open(s, client.folder_store(where), false)).close()
    assert.deepEqual(fs.readdirSync(where).filter(n => n.startsWith('hold')), [])
  })

  test('at 10,000 waiting events the station refuses to record more and says so', async () => {
    const s = await serve(), station = await open(s, undefined, false)
    const event = await station.record('job.presented', { code: TAG })
    const records = Array.from({ length: 9999 }, (_, i) => ({ number: i + 1, text: JSON.stringify({ ...event, number: i + 1 }), refused: null, sent: null }))
    const full = await open(s, await memory(null, records), false)
    assert.equal((await full.record('job.presented', { code: TAG })).number, 10000)
    assert.equal(full.state().full, true)
    await refuses(full.record('job.presented', { code: TAG }), 'full')
    assert.equal(full.state().waiting, 10000)
  })

  test('sign-in: a person opens the address, the station finds out, and the session ends by itself', async () => {
    const s = await serve(), station = await open(s)
    let answer = [200, { state: 'waiting', person: null }]
    s.on['GET /sign-ins/in1'] = () => answer
    const offered = await station.sign_in()
    assert.equal(offered.check, '47')
    assert.equal(station.state().sign_in.check, '47')
    assert.equal(offered.url, 'http://localhost/sign-in/in1')
    station.start()
    await until(() => s.sent('GET /sign-ins/in1').length === 1)
    assert.equal(station.state().person, null)
    answer = [200, { state: 'signed_in', person: { name: 'OP-01', session: 'ses1', ends_at: s.time(3600000) } }]
    s.clock.pass(2100)
    await until(() => station.state().person)
    assert.equal(station.state().person.name, 'OP-01')
    assert.equal(station.state().sign_in, null)
    s.clock.pass(3601000)
    assert.equal(station.state().person, null)
    await refuses(station.record('work.started', { code: TAG, unconfirmed: true }), 'person_needed')
  })

  test('sign-out counts at once, and the server hears of it when it can', async () => {
    const s = await serve(), where = folder(), station = await open(s, client.folder_store(where))
    await signed_in(s, station)
    s.on['POST /sign-outs'] = () => 'lost'
    station.start()
    await station.sign_out()
    assert.equal(station.state().person, null)
    await until(() => s.sent('POST /sign-outs').length === 1)
    await station.close()
    delete s.on['POST /sign-outs']
    const later = await open(s, client.folder_store(where), false)
    assert.equal(later.state().person, null)
    later.start()
    await until(() => s.sent('POST /sign-outs').length === 2)
    assert.equal(s.sent('POST /sign-outs')[1].text, '{"session":"ses1"}')
    s.clock.pass(20000)
    await settle()
    assert.equal(s.sent('POST /sign-outs').length, 2)
  })

  const JOB = { kind: 'typed', value: '14285' }

  test('a person puts a tag on a job, and the answer is about the tag', async () => {
    const s = await serve(), station = await open(s)
    await refuses(station.tag(TAG.value, JOB), 'person_needed')
    assert.equal(s.sent('POST /tags').length, 0)
    await signed_in(s, station)
    await refuses(station.tag('0102030a', JOB), 'invalid')
    await refuses(station.tag(TAG.value, OTHER), 'invalid')
    assert.equal(s.sent('POST /tags').length, 0)
    s.on['POST /status'] = () => s.ready('unknown', 20, { job: null })
    await station.ask(TAG, 2)
    const answer = await station.tag(TAG.value, JOB)
    assert.deepEqual(JSON.parse(s.sent('POST /tags')[0].text), { tag: TAG.value, job: JOB, session: 'ses1', replace: false })
    assert.deepEqual([answer.answer, answer.confirmed, answer.job.label, answer.code, answer.bay], ['ready', true, 'Job 14285', TAG, 2])
    assert.equal(station.answer(2), answer)
    await station.tag(TAG.value, JOB, true)
    await station.tag(TAG.value, null)
    assert.deepEqual(s.sent('POST /tags').slice(1).map(c => [JSON.parse(c.text).job, JSON.parse(c.text).replace]), [[JOB, true], [null, false]])
    await station.tag(OTHER.value, JOB)
    assert.deepEqual(station.answer().code, OTHER)
  })

  test('a tag that is refused, or cannot be sent, changes nothing and is not kept for later', async () => {
    const s = await serve(), station = await open(s)
    await signed_in(s, station)
    const shown = await station.ask(OTHER)
    station.start()
    for (const code of ['tag_in_use', 'job_unknown', 'person_needed']) {
      s.on['POST /tags'] = () => s.error(422, code)
      await refuses(station.tag(TAG.value, JOB), code)
    }
    for (const answer of ['lost', [200, '<html>']]) {
      s.on['POST /tags'] = () => answer
      await refuses(station.tag(TAG.value, JOB), 'no_answer')
    }
    assert.equal(station.answer(), shown)
    s.clock.pass(100000)
    await settle()
    assert.equal(s.sent('POST /tags').length, 5)
  })

  test('a status asked before a tag was put on a job does not replace what is known since', async () => {
    const s = await serve(), station = await open(s)
    await signed_in(s, station)
    let release
    s.on['POST /tags'] = () => { s.on['POST /status'] = () => new Promise(done => { release = done }); return new Promise(done => { s.go = () => done(s.ready('ready')) }) }
    await station.ask(TAG)
    const putting = station.tag(TAG.value, JOB)
    await until(() => s.go)
    const asking = station.ask(TAG)
    await until(() => release)
    s.go()
    await putting
    release(s.ready('unknown', 20, { job: null }))
    await asking
    assert.equal(station.answer().answer, 'ready')
  })

  test('a code presented while a tag is put on a job stays on the screen', async () => {
    const s = await serve(), station = await open(s)
    await signed_in(s, station)
    let go
    s.on['POST /tags'] = () => new Promise(done => { go = () => done(s.ready('ready')) })
    const putting = station.tag(TAG.value, JOB)
    await until(() => go)
    const shown = await station.ask(OTHER)
    go()
    assert.equal((await putting).confirmed, false)
    assert.equal(station.answer(), shown)
  })

  test('the answer to a tag put on a job is shown at the bay that shows the tag', async () => {
    const [s, station] = await dock()
    await signed_in(s, station)
    const one = await station.ask(OTHER, 1)
    await station.ask(TAG, 2)
    s.clock.pass(4000)
    const answer = await station.tag(TAG.value, JOB)
    assert.deepEqual([answer.job.label, answer.bay, answer.confirmed], ['Job 14285', 2, true])
    assert.equal(station.answer(2), answer)
    assert.equal(station.answer(1), one)
    assert.equal(station.answer(), null)
    s.clock.pass(2000)
    station.start()
    await until(() => s.asked(1) === 2)
    await settle()
    assert.equal(s.asked(2), 1) // its 5 seconds began again with the newer answer
  })

  test('a tag that left its bay while it was put on a job is shown nowhere', async () => {
    const [s, station] = await dock()
    await signed_in(s, station)
    let go
    s.on['POST /tags'] = () => new Promise(done => { go = () => done(s.ready('ready')) })
    await station.ask(TAG, 2)
    const putting = station.tag(TAG.value, JOB)
    await until(() => go)
    station.clear(2)
    go()
    assert.equal((await putting).confirmed, false)
    assert.deepEqual([station.answer(2), station.answer()], [null, null])
  })

  test('not_confirmed is never confirmed, however fresh it is', async () => {
    const s = await serve(), station = await open(s)
    await signed_in(s, station)
    s.on['POST /status'] = () => s.ready('not_confirmed')
    const answer = await station.ask(TAG)
    assert.deepEqual([answer.answer, answer.confirmed], ['not_confirmed', false])
    await refuses(station.record('work.started', { code: TAG }), 'not_confirmed')
    const event = await station.record('work.started', { code: TAG, unconfirmed: true })
    assert.deepEqual(event.told, { answer: 'not_confirmed', confirmed: false })
    assert.deepEqual(valid('event', event), [])
  })

  test('the queue says whether it is confirmed, like any other answer', async () => {
    const s = await serve(), station = await open(s)
    assert.equal(station.jobs(), null)
    const queue = await station.queue()
    assert.equal(queue.jobs[0].label, 'Job 14284')
    assert.equal(queue.confirmed, true)
    s.on['GET /queue'] = () => [200, '<html>']
    s.clock.pass(21000)
    await station.queue()
    assert.equal(station.jobs().jobs.length, 1)
    assert.equal(station.jobs().confirmed, false)
  })

  test('the background work: a heartbeat, the job on the screen asked about again, a new hold heard', async () => {
    const s = await serve(), station = await open(s)
    const heard = []
    const forget = station.changed(() => heard.push([station.answer()?.answer, station.answer()?.confirmed].join()))
    station.start()
    await station.ask(TAG)
    const beats = s.sent('GET /me').length
    s.on['POST /status'] = () => s.ready('held')
    s.clock.pass(5100)
    await until(() => heard.at(-1) === 'held,true')
    s.on['POST /status'] = () => 'lost'
    s.clock.pass(21000)
    await until(() => heard.at(-1) === 'held,false')
    s.clock.pass(10000)
    await until(() => s.sent('GET /me').length > beats)
    station.clear()
    const asked = s.sent('POST /status').length
    s.clock.pass(31000)
    await settle()
    assert.equal(s.sent('POST /status').length, asked)
    forget()
    const n = heard.length
    await station.ask(OTHER)
    assert.equal(heard.length, n)
    await station.stop()
    const calls = s.calls.length
    s.clock.pass(100000)
    await settle()
    assert.equal(s.calls.length, calls)
  })

  test('a fault on the screen stops no event', async () => {
    const s = await serve(), station = await open(s), said = console.error
    let faults = 0
    console.error = () => { faults++ }
    try {
      station.changed(() => { throw Error('the screen') })
      station.start()
      await station.record('job.presented', { code: TAG })
      await until(() => s.held.size === 1 && station.state().waiting === 0)
      await station.close()
    } finally { console.error = said }
    assert(faults > 0)
  })

  test('the file works as text inside a page, where there is no module', async () => {
    const text = read('client.cjs')
    assert(!/<\/script|<!--/i.test(text))
    const page = vm.createContext({ crypto, TextEncoder, TextDecoder, URL, btoa, performance })
    vm.runInContext(text, page)
    assert.deepEqual(Object.keys(page.OpenFactStation), Object.keys(client))
    assert.equal(page.OpenFactStation.address('https://example.org/'), 'https://example.org')
  })
}

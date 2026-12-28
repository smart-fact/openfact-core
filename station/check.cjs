'use strict'
/* The connection tests: a small server on this computer that a station is pointed at.

     node station/check.cjs                                  a person does what it asks
     node station/check.cjs --driver "node station/drive.cjs"    a program does

   --leave-out "name of a case", as often as needed, is for what the station cannot do. A case is left out only
   when it was named and the station itself said that it cannot. One that the station can do after all fails.

   It prints each case as passed, failed, not tried or left out, and exits 0 only when none failed and every other was tried.
   It is a test server: it keeps nothing, and it says yes to everybody who knows the code. */
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const readline = require('node:readline')
const { valid } = require('./valid.cjs')

const ROOT = '/api/stations/v1'
const PORT = 47833
const sleep = seconds => new Promise(done => setTimeout(done, seconds * 1000))
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const id_of = public_key => sha256(public_key).slice(0, 16)
/* The same for two messages that say the same, whatever the order of their fields. */
const content = v => JSON.stringify(v, (_, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x)
const grouped = id => id.match(/.{4}/g).join(' ')

/* Whether the headers sign this request with this key. path is what the station sent, before any proxy. */
function verify({ method, path, body, headers }, public_key) {
  const get = name => headers[name] ?? headers[name.toLowerCase()] ?? ''
  const signature = Buffer.from(get('OF-Station-Signature'), 'base64')
  if (signature.length !== 64 || signature.toString('base64') !== get('OF-Station-Signature')) return false
  if (get('OF-Station-Key') !== id_of(public_key)) return false
  const text = ['OFSTATION-V1', method.toUpperCase(), path, get('OF-Station-Key'), get('OF-Station-Timestamp'), get('OF-Station-Nonce'), sha256(body)].join('\n')
  const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(public_key).toString('base64url') }, format: 'jwk' })
  return crypto.verify(null, Buffer.from(text), key, signature)
}

// ---- The server ----

const REQUESTS = { 'POST /enrol': 'enrol-request', 'POST /events': 'events-request', 'POST /status': 'status-request', 'POST /tags': 'tags-request',
  'POST /sign-ins': 'sign-in-request', 'POST /sign-outs': 'sign-out-request' }
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Retry-After' }
const PREFLIGHT = { ...CORS, 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Max-Age': '600',
  'Access-Control-Allow-Headers': 'Content-Type, OF-Station-Key, OF-Station-Timestamp, OF-Station-Nonce, OF-Station-Signature' }

function serve(port) {
  const s = {
    code: Array.from(crypto.randomBytes(12), b => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[b % 32]).join(''),
    key: null, station: null, state: null, sessions: new Map(), sign_ins: new Map(), nonces: new Map(),
    calls: [], // {what, body, at, status}, every call whose signature was right
    signed: 0, wrong: [], // what broke the protocol, in words
    events: new Map(), // by ID: {event, text, answered}
    shift: 0, // seconds this server's clock differs from the computer's
    answer: 'ready', silent: false, // for /status
    send_again_after: null, // for /me
    tags: new Map(), // which job a tag was put on: '14284'
    batch: null // for /events: a function that decides about one batch, or null to accept
  }
  const now = () => Date.now() + s.shift * 1000
  const time = (seconds = 0) => new Date(now() + seconds * 1000).toISOString()
  const refuse = (status, code, words, headers) => ({ status, headers, body: { error: { code, words, server_time: time() } } })
  const breaks = words => { if (!s.wrong.includes(words)) s.wrong.push(words) }

  function authorised(call, req) {
    const key = call.what === 'POST /enrol' ? Buffer.from(String(call.body?.public_key), 'base64') : s.key
    const { 'of-station-timestamp': timestamp = '', 'of-station-nonce': nonce = '' } = req.headers
    if (!key || key.length !== 32 || !verify({ method: req.method, path: req.url, body: call.bytes, headers: req.headers }, key)) {
      breaks(call.what + ' came with a signature that is wrong or missing')
      return refuse(401, 'unauthenticated', 'The signature is not right.')
    }
    if (!/^\d+$/.test(timestamp) || Math.abs(now() / 1000 - timestamp) > 300) return refuse(401, 'clock_skew', 'The time of this call is more than five minutes out.')
    if (!/^[A-Za-z0-9_-]{22,64}$/.test(nonce)) breaks('a nonce is not 22 to 64 URL-safe characters')
    for (const [old, first] of s.nonces) if (call.at - first.at > 600000) s.nonces.delete(old)
    if (s.nonces.has(nonce)) {
      // A browser repeats a request by itself when its connection is cut, as `lost` does.
      if (!s.nonces.get(nonce).lost) breaks('a nonce was used twice')
      return refuse(401, 'nonce_used', 'This nonce was used before.')
    }
    s.nonces.set(nonce, call)
    s.signed++
  }

  function take(events) {
    const decide = s.batch ? s.batch(events) : {}
    if (decide.status) return decide
    const results = events.map((event, i) => {
      const text = content(event), before = s.events.get(event.id)
      if (before?.answered) breaks('event ' + event.number + ' was sent again after it was answered')
      if (before && before.text !== text) {
        breaks('event ' + event.number + ' was sent again with other content')
        return { id: event.id, result: 'refused', code: 'event_id_reused', words: 'This ID was used for another event.' }
      }
      const twin = [...s.events.values()].find(e => e.event.number === event.number && e.event.id !== event.id)
      if (twin) breaks('two events have the number ' + event.number)
      if (event.person && !s.sessions.has(event.person)) breaks('event ' + event.number + ' names a session that was never given')
      s.events.set(event.id, { event, text, answered: !decide.lost, refused: decide.refuse === i, at: now() })
      if (decide.refuse === i) return { id: event.id, result: 'refused', code: 'refused_by_the_test', words: 'The test refuses this event.' }
      return { id: event.id, result: before ? 'already_held' : 'accepted', code: null, words: null }
    })
    return decide.lost ? { lost: true } : { status: 200, body: { results, server_time: time() } }
  }

  const status = (number = '14284', answer = s.answer) => ({ status: 200, body: { id: 'an-' + s.calls.length, answer: number ? answer : 'unknown',
    words: { held: 'Inspection hold', not_confirmed: 'Not known now. Ready a minute ago.' }[answer] || 'Cut the frame rails',
    job: number ? { label: 'Job ' + number, lines: ['4 × 650 mm', '3 × 900 mm'] } : null, as_of: time(), valid_until: time(10), ask_again_seconds: 5 } })

  const calls = {
    'POST /enrol': ({ body }) => {
      if (body.code !== s.code) return refuse(422, 'code_not_accepted', 'This code is not accepted.')
      s.code = null
      s.key = Buffer.from(body.public_key, 'base64')
      s.state = 'waiting'
      s.station = { id: 'st-1', name: body.name }
      return { status: 202, body: { state: 'waiting', fingerprint: grouped(id_of(s.key)), station: s.station } }
    },
    'GET /me': () => ({ status: 200, body: { state: s.state, station: s.station, place: s.state === 'active' ? { site: 'Connection tests', bench: 'Bench 1' } : null,
      heartbeat_seconds: 5, offers: ['status', 'queue', 'tags', 'sign_in'], send_again_after: s.send_again_after, server_time: time() } }),
    'POST /events': ({ body }) => take(body.events),
    'POST /status': ({ body: { code } }) => s.silent ? { lost: true } : status(s.tags.get(code.value), s.held === code.value ? 'held' : s.answer),
    'POST /tags': ({ body: { tag, job, session, replace } }) => {
      if (s.sessions.get(session) !== 'open') return refuse(422, 'person_needed', 'Sign in to put a tag on a job.')
      const number = job && job.value.match(/1428[345]$/)?.[0], before = s.tags.get(tag)
      if (job && !number) return refuse(422, 'job_unknown', 'There is no job ' + job.value + '.')
      if (before && before !== number && !replace) return refuse(422, 'tag_in_use', 'This tag is on job ' + before + ', which is not finished.')
      s.tags.set(tag, number)
      return status(number)
    },
    'GET /queue': () => ({ status: 200, body: { jobs: [{ label: 'Job 14284', answer: 'ready', words: '8 kits' }, { label: 'Job 14283', answer: 'held', words: 'Inspection hold' }],
      as_of: time(), valid_until: time(30), ask_again_seconds: 30 } }),
    'POST /sign-ins': () => {
      const id = crypto.randomBytes(8).toString('hex')
      s.sign_ins.set(id, null)
      return { status: 201, body: { id, url: s.url + '/sign-in/' + id, check: '47', expires_at: time(300), ask_again_seconds: 2 } }
    },
    'POST /sign-outs': ({ body }) => {
      s.sessions.set(body.session, 'over')
      return { status: 204 }
    }
  }
  function sign_in_state(id) {
    if (!s.sign_ins.has(id)) return refuse(404, 'not_offered', 'There is no such sign-in.')
    const person = s.sign_ins.get(id)
    return { status: 200, body: { state: person ? 'signed_in' : 'waiting', person } }
  }

  function decide(call, req) {
    if (call.bytes.length > 65536) breaks('a body is larger than 64 KiB')
    if (s.key === null && call.what !== 'POST /enrol') return refuse(401, 'unauthenticated', 'This station is not known.')
    const refused = authorised(call, req)
    if (refused) return refused
    s.calls.push(call)
    if (s.state === 'revoked') return refuse(403, 'station_revoked', 'This station was revoked.')
    const wrong = REQUESTS[call.what] ? valid(REQUESTS[call.what], call.body) : []
    for (const words of wrong) breaks(words)
    if (wrong.length) return refuse(422, 'invalid', wrong[0])
    if (s.state === 'waiting' && call.what !== 'GET /me') return refuse(403, 'station_waiting', 'This station waits for approval.')
    if (call.what.startsWith('GET /sign-ins/')) return sign_in_state(call.what.slice(14))
    return calls[call.what] ? calls[call.what](call) : refuse(404, 'not_offered', 'This server has no such call.')
  }

  const web = http.createServer(async (req, res) => {
    const parts = []
    for await (const part of req) parts.push(part)
    if (req.method === 'OPTIONS') return res.writeHead(204, PREFLIGHT).end()
    if (req.url.startsWith('/sign-in/')) { // the page a person opens to sign in
      const id = req.url.slice(9)
      if (s.sign_ins.get(id) === null) {
        const person = { name: 'OP-01', session: 'ses-' + id, ends_at: time(3600) }
        s.sign_ins.set(id, person)
        s.sessions.set(person.session, 'open')
      }
      return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!DOCTYPE html><title>Signed in</title><p>OP-01 is signed in at the station.')
    }
    if (!req.url.startsWith(ROOT + '/')) return res.writeHead(404).end()
    const call = { what: req.method + ' ' + req.url.slice(ROOT.length), bytes: Buffer.concat(parts), at: Date.now() }
    try { call.body = call.bytes.length ? JSON.parse(call.bytes) : undefined } catch { call.body = null }
    const { status, body, headers, lost } = decide(call, req)
    Object.assign(call, { status, lost })
    if (lost) return req.socket.destroy()
    res.writeHead(status, { ...CORS, ...headers, ...(body && { 'Content-Type': 'application/json' }) }).end(body && JSON.stringify(body))
  })
  Object.assign(s, {
    now, refuse,
    sent: what => s.calls.filter(c => c.what === what),
    from_now() { // the calls of one kind that come after this moment
      const before = s.calls.length
      return what => s.calls.slice(before).filter(c => c.what === what)
    },
    close: () => { web.closeAllConnections(); web.close() },
    listening: new Promise((done, fail) => web.once('error', fail).listen(port, '127.0.0.1', () => {
      s.url = 'http://127.0.0.1:' + web.address().port
      done(s)
    }))
  })
  return s
}

// ---- Who does what a person does ----

class NotTried extends Error {}
class Cannot extends Error {} // the station itself said so
class Failed extends Error {}

/* Asks somebody at the keyboard. */
function person(left_out) {
  let cannot = NotTried // what it means here that this station cannot
  const lines = readline.createInterface({ input: process.stdin, output: process.stdout })
  const ended = new Promise(done => lines.once('close', () => done('s')))
  const question = words => Promise.race([ended, new Promise(done => lines.question(words, done))]).then(a => a.trim().toLowerCase())
  return {
    next(name) {
      cannot = left_out.includes(name) ? Cannot : NotTried
      console.log('\n' + name)
    },
    async does(instruction, words) {
      if (await question('  ' + words + '\n  Press Enter when it is done, or s and Enter if this station cannot: ') === 's') throw new cannot('a person said so')
    },
    async sees(test, words) {
      const answer = await question('  ' + words + ' [y, n, or s to leave it out] ')
      if (answer === 's') throw new cannot('a person said so')
      if (answer !== 'y') throw new Failed('a person answered no to: ' + words)
    },
    restarts() { return this.does(null, 'Restart the station: end its program or close its page, and open it again.') },
    signs_in() { return this.does(null, 'Sign in at the station: open the address it shows.') },
    end: () => lines.close()
  }
}

/* Asks the station's test driver. */
function driver(command, server) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'of-check-'))
  let child, answers
  function start() {
    child = spawn('/bin/sh', ['-c', 'exec ' + command + ' "$@"', 'driver', server, folder], { stdio: ['pipe', 'pipe', 'inherit'] })
    child.stdin.on('error', () => {})
    answers = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  }
  async function kill() {
    const gone = new Promise(done => child.exitCode !== null || child.signalCode ? done() : child.once('exit', done))
    child.kill('SIGKILL')
    await gone
  }
  async function ask(instruction) {
    child.stdin.write(JSON.stringify(instruction) + '\n')
    const { value, done } = await Promise.race([answers.next(), sleep(30).then(() => ({ done: true }))])
    if (done) throw new Failed('the test driver did not answer ' + JSON.stringify(instruction))
    return JSON.parse(value)
  }
  async function asks(instruction) {
    const answer = await ask(instruction)
    if (answer.cannot) throw new Cannot(answer.cannot)
    return answer
  }
  start()
  return {
    async does(instruction, words, may_refuse) {
      const { error } = await asks(instruction)
      if (error && !may_refuse) throw new Failed('the station refused ' + instruction.do + ': ' + error)
    },
    async sees(test, words, bay = null) {
      let shown
      for (let i = 0; i < 20; i++, await sleep(.25)) if (test(shown = await asks({ do: 'look', bay }))) return
      throw new Failed('no to: ' + words + ' The station shows ' + JSON.stringify(shown))
    },
    async restarts() { await kill(); start() },
    async signs_in() {
      const { url, error } = await asks({ do: 'sign_in' })
      if (error) throw new Failed('the station could not sign in: ' + error)
      await (await fetch(url)).text()
      await this.sees(look => look.person === 'OP-01', 'Does the station show that OP-01 is signed in?')
    },
    async end() {
      await kill()
      // What the driver started, a browser above all, may still be closing and writing here.
      try {
        fs.rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
      } catch (e) { console.error('The folder ' + folder + ' could not be removed: ' + e.message) }
    }
  }
}

// ---- The cases ----

const TAG = { kind: 'tag', value: '01020306' }
const present = (who, words = 'Present a tag now, or scan or type a code.', code = TAG, bay = null) => who.does({ do: 'present', code, bay }, words)

async function until(test, seconds, words) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(.05)) {
    const found = test()
    if (found) return found
  }
  throw new Failed(words + ' within ' + seconds + ' seconds')
}
const expect = (truth, words) => { if (!truth) throw new Failed(words) }
const busy = s => () => s.refuse(503, 'unavailable', 'The test is not taking events now.')

const cases = {
  async 'enrolment, and proof of the key'(s, who) {
    const code = s.code.match(/.{4}/g).join('-')
    console.log('  Server ' + s.url + '   Code ' + code)
    await who.does({ do: 'enrol', code }, 'Enter this server and this code at the station.')
    await until(() => s.key, 5, 'no enrolment with a right signature came')
    const mine = grouped(id_of(s.key))
    await who.sees(look => look.fingerprint === mine && look.state === 'waiting', 'Does the station show that it waits, with the fingerprint ' + mine + '?')
    const calls = s.from_now()
    s.state = 'active'
    await until(() => calls('GET /me').length, 40, 'the station did not call /me after it was approved')
    await who.sees(look => look.state === 'active', 'Does the station show that it is connected?')
  },

  async 'the heartbeat'(s) {
    await until(() => s.sent('GET /me').some(c => c.status === 200), 40, 'the station did not call /me')
    const calls = s.from_now()
    await sleep(16)
    const n = calls('GET /me').length
    expect(n >= 2 && n <= 5, 'the station was told to call /me every 5 seconds and called ' + n + ' times in 16')
  },

  async 'status asked, and asked again'(s, who) {
    const calls = s.from_now(), asked = () => calls('POST /status')
    await present(who)
    await until(() => asked().length, 5, 'the station did not ask for the status')
    await who.sees(look => look.answer === 'ready' && look.confirmed, 'Does the station show READY, confirmed, with the job 14284?')
    const n = asked().length, before = asked().at(-1).at
    await until(() => asked().length > n, 9, 'the station did not ask again')
    const gap = (asked()[n].at - before) / 1000
    expect(gap > 4, 'the station asked again after ' + gap + ' seconds and was told 5')
  },

  async 'a hold set while the job is on the screen'(s, who) {
    s.answer = 'held'
    const calls = s.from_now()
    await until(() => calls('POST /status').length, 9, 'the station did not ask again')
    await who.sees(look => look.answer === 'held', 'Does the station now show the job as held?')
    s.answer = 'ready'
  },

  async 'an answer that cannot be refreshed is not shown as confirmed'(s, who) {
    const calls = s.from_now()
    await until(() => calls('POST /status').length, 9, 'the station did not ask again')
    s.silent = true
    await sleep(11)
    await who.sees(look => !look.confirmed, 'Does the station say that its answer is not confirmed?')
    s.silent = false
  },

  async 'two bays at once, one held and the other ready'(s, who) {
    const calls = s.from_now(), bays = []
    for (const [n, value] of [['a tag in the first', '01020306'], ['another tag in the second', '01020307']]) {
      await present(who, 'Present ' + n + ' bay, and leave it there.', { kind: 'tag', value }, bays.length + 1)
      const other = ({ body }) => body.bay && bays.every(b => b.bay !== body.bay && b.code.value !== body.code.value)
      bays.push((await until(() => calls('POST /status').find(c => c.status === 200 && other(c)), 5, 'the station did not ask for the status of ' + n + ' bay')).body)
    }
    s.held = bays[0].code.value
    const later = s.from_now()
    await until(() => bays.every(b => later('POST /status').some(c => c.body.bay === b.bay)), 9, 'the station did not ask again for both bays')
    await who.sees(look => look.answer === 'held' && look.confirmed, 'Does the station show the first bay as held, confirmed?', 1)
    await who.sees(look => look.answer === 'ready' && look.confirmed, 'Does it show the second bay, at the same time, as READY, confirmed?', 2)
  },

  async 'a batch answered 503, and sent again'(s, who) {
    const tries = []
    s.batch = events => {
      tries.push({ at: Date.now(), ids: events.map(e => e.id) })
      return tries.length === 1 ? s.refuse(503, 'unavailable', 'Try again later.', { 'Retry-After': '7' }) : {}
    }
    await present(who)
    await until(() => tries.length > 1, 20, 'the station did not send the batch twice')
    const wait = (tries[1].at - tries[0].at) / 1000
    expect(wait >= 6.9, 'Retry-After said 7 seconds and the station waited ' + wait)
    expect(tries[0].ids.every((id, i) => tries[1].ids[i] === id), 'the second batch does not begin with the events of the first')
  },

  async 'a batch taken but its answer lost, sent again and not doubled'(s, who) {
    let lost = null, held = null
    s.batch = events => {
      if (!lost) { lost = events; return { lost: true } }
      if (events.some(e => e.id === lost[0].id)) held = events
      return {}
    }
    await present(who)
    await until(() => held, 20, 'the station did not send the batch again')
    expect(lost.every((e, i) => content(e) === content(held[i])), 'the events came again with other content')
  },

  async 'one event refused among others accepted'(s, who) {
    let open = false, refused = null
    s.batch = events => {
      if (!open) return busy(s)()
      if (refused || events.length < 3) return {}
      refused = events[1]
      return { refuse: 1 }
    }
    for (const n of ['one', 'a second', 'a third']) await present(who, 'Present ' + n + ' tag, or the same one again.')
    open = true
    await until(() => refused, 40, 'no batch of three events came')
    await who.sees(look => look.refused === 1 && look.waiting === 0, 'Does the station show one refused event, with the reason?')
  },

  async 'numbers without a gap across a restart'(s, who) {
    const last = Math.max(0, ...[...s.events.values()].map(e => e.event.number))
    let tried = false
    s.batch = () => { tried = true; return busy(s)() }
    await present(who)
    await until(() => tried, 5, 'the station did not send the event')
    await who.restarts()
    s.batch = null
    await present(who)
    const numbers = () => [...s.events.values()].map(e => e.event.number).sort((a, b) => a - b)
    await until(() => numbers().at(-1) >= last + 2, 20, 'the event from before the restart and the one after it did not both come')
    const gap = numbers().findIndex((n, i, all) => i && n !== all[i - 1] + 1)
    expect(gap < 0, 'the numbers are not counted up by one: ' + numbers().join(' '))
  },

  async 'accepted events asked for again after a restore'(s) {
    const accepted = [...s.events.values()].filter(e => e.answered && !e.refused).sort((a, b) => a.event.number - b.event.number)
    expect(accepted.length > 3, 'there are not enough accepted events to try this')
    const after = accepted[Math.floor(accepted.length / 2)].event.number, lost = accepted.filter(e => e.event.number > after)
    const again = []
    s.batch = events => { again.push(...events); return {} }
    for (const e of lost) s.events.delete(e.event.id) // what a server restored from a backup has forgotten
    s.send_again_after = after
    await until(() => again.length >= lost.length, 40, 'the station did not send ' + lost.length + ' events again')
    expect(lost.every((e, i) => e.text === content(again[i])), 'the events did not come again unchanged and oldest first')
    await sleep(11)
    expect(again.length === lost.length, 'the station sent events again more than once for one number')
  },

  async 'a clock five minutes and more wrong'(s, who) {
    for (const shift of [420, -420, 0]) {
      s.shift = shift
      const calls = s.from_now()
      if (shift === 420) await who.restarts()
      await until(() => calls('GET /me').some(c => c.status === 200), 40, 'after the refusal clock_skew no call with the right time came')
      if (!shift) break
      await sleep(1)
      const before = s.events.size
      await present(who)
      await until(() => s.events.size > before, 20, 'no event came')
      const { event, at } = [...s.events.values()].at(-1)
      const off = Math.abs(at - Date.parse(event.at)) / 1000
      expect(event.time_known && off < 60, 'the event\'s time is ' + off + ' seconds from the server\'s, with time_known ' + event.time_known)
    }
  },

  async 'a tag put on a job, refused while it is in use, and replaced'(s, who) {
    await who.signs_in()
    const calls = s.from_now(), put = () => calls('POST /tags')
    const tag = (number, replace) => ({ do: 'tag', tag: '01020308', job: { kind: 'typed', value: number }, replace })
    await who.does(tag('14284', false), 'Put a tag on job 14284.')
    await until(() => put().length === 1, 5, 'the tag was not put on a job')
    await who.sees(look => look.job === 'Job 14284', 'Does the station show the tag on job 14284?')
    await who.does(tag('14285', false), 'Put the same tag on job 14285. The station should say that it is in use: do not go on yet.', true)
    await until(() => put().length === 2, 5, 'the tag was not put on another job')
    await who.does(tag('14285', true), 'Now choose to go on.')
    await until(() => put().length === 3, 5, 'the tag was not replaced')
    expect(put().map(c => c.status).join() === '200,422,200', 'the server answered ' + put().map(c => c.status).join(', ') + ' and not 200, 422, 200')
    await who.sees(look => look.job === 'Job 14285', 'Does the station show the tag on job 14285?')
    await who.does({ do: 'sign_out' }, 'Sign out.')
    await until(() => ![...s.sessions.values()].includes('open'), 10, 'the station did not say that the session is over')
  },

  async 'an answer of not_confirmed never shown as ready'(s, who) {
    s.answer = 'not_confirmed'
    const calls = s.from_now()
    await present(who)
    await until(() => calls('POST /status').length, 9, 'the station did not ask for the status')
    await who.sees(look => look.answer === 'not_confirmed' && !look.confirmed, 'Does the station show that the job is not confirmed, and not that it is ready?')
  },

  async 'work by a person, and a finish without one never sent'(s, who) {
    await present(who)
    await who.signs_in()
    await until(() => [...s.sessions.values()].includes('open'), 5, 'nobody opened the address')
    const work = () => [...s.events.values()].map(e => e.event).filter(e => e.type.startsWith('work.'))
    for (const [type, words] of [['work.started', 'Start work on the job.'], ['work.paused', 'Pause it.'], ['work.resumed', 'Resume it.'],
      ['work.problem', 'Report a problem.'], ['work.finished', 'Finish the job, and confirm it.']]) {
      await who.does({ do: 'work', type, code: TAG, ...(type === 'work.problem' && { words: 'Saw blade blunt' }) }, words)
      await until(() => work().some(e => e.type === type), 20, 'no ' + type + ' came')
    }
    expect(new Set(work().map(e => e.work)).size === 1, 'the events of one piece of work do not share one ID in `work`')
    await who.does({ do: 'sign_out' }, 'Sign out.')
    await until(() => ![...s.sessions.values()].includes('open'), 10, 'the station did not say that the session is over')
    const n = work().length
    for (const [type, words] of [['work.started', 'With nobody signed in, try to start work.'], ['work.finished', 'With nobody signed in, try to finish work.']]) {
      await who.does({ do: 'work', type, code: TAG }, words + ' It should not let you.', true)
    }
    await sleep(3)
    expect(work().length === n && !s.wrong.some(w => w.includes('person')), 'the station sent work that nobody did')
  },

  async 'revocation obeyed'(s, who) {
    let tried = false
    s.batch = () => { tried = true; return busy(s)() }
    await present(who)
    await until(() => tried, 5, 'the station did not send the event')
    s.state = 'revoked'
    await until(() => s.calls.at(-1).status === 403, 40, 'the station did not call')
    await sleep(1)
    const n = s.calls.length
    await sleep(12)
    expect(s.calls.length === n, 'the station called ' + (s.calls.length - n) + ' times after it was told that it is revoked')
    await who.sees(look => look.state === 'revoked' && look.waiting > 0, 'Does the station say that it was revoked, and that an event was not sent?')
  },

  async 'every signature right, and every message in the format'(s) {
    expect(s.signed > 0 && !s.wrong.length, s.wrong.join('; ') || 'nothing was signed')
  }
}

/* Tries each case, says how it went, and counts. left_out are the names of those that the station cannot do. */
async function run(cases, s, who, left_out, say) {
  const count = { passed: 0, failed: 0, 'not tried': 0, 'left out': 0 }
  for (const [name, tries] of Object.entries(cases)) {
    const named = left_out.includes(name)
    let result = 'passed', why = ''
    who.next?.(name)
    try {
      if (name !== Object.keys(cases)[0] && !s.key) throw new NotTried()
      await tries(s, who)
      if (named) throw new Failed('it was to be left out, and the station can do it')
    } catch (e) {
      result = e instanceof NotTried ? 'not tried' : e instanceof Cannot && named ? 'left out' : 'failed'
      if (result !== 'not tried') why = ': ' + (e instanceof Cannot ? (named ? '' : 'the station cannot: ') + e.message : e instanceof Failed ? e.message : e.stack)
    }
    Object.assign(s, { batch: null, silent: false, held: null, answer: 'ready', shift: 0 })
    count[result]++
    say(result.padEnd(9) + ' ' + name + why)
  }
  return count
}

function read_arguments(args) {
  let command = null
  const left_out = []
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i + 1]) return null
    if (args[i] === '--driver') command = args[i + 1]
    else if (args[i] === '--leave-out') left_out.push(args[i + 1])
    else return null
  }
  return { command, left_out }
}

async function main(args) {
  const given = read_arguments(args)
  if (!given) {
    console.error('Usage: node station/check.cjs [--driver "command of the station\'s test driver"] [--leave-out "name of a case"]...')
    return 2
  }
  const { command, left_out } = given, unknown = left_out.find(name => !Object.hasOwn(cases, name))
  if (unknown !== undefined) {
    console.error('There is no case "' + unknown + '". The cases are:\n  ' + Object.keys(cases).join('\n  '))
    return 2
  }
  const s = await serve(command ? 0 : PORT).listening
  const who = command ? driver(command, s.url) : person(left_out)
  const count = await run(cases, s, who, left_out, line => console.log(line))
  await who.end()
  s.close()
  console.log(Object.entries(count).map(([result, n]) => n + ' ' + result).join(', '))
  return count.passed && !count.failed && !count['not tried'] ? 0 : 1
}

module.exports = { verify, serve, cases, run, driver }
if (require.main === module) main(process.argv.slice(2)).then(code => process.exit(code))

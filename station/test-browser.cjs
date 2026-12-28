'use strict'
/* Tests of client.cjs in a real browser: CHROME=/path/to/chrome node station/test-browser.cjs
   The client is text inside a single page, as in the bench models, and calls the test server of check.cjs
   from another origin. The browser runs without a window, on a new empty profile.
   To run the connection tests on the client in a browser:
   node station/check.cjs --driver "node station/test-browser.cjs drive" */
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { serve } = require('./check.cjs')
const { instructions, obey } = require('./drive.cjs')

/* A browser spoken to over a pipe. tab() opens a page and returns run(expression) and close(). */
function browser(profile) {
  const chrome = spawn(process.env.CHROME, ['--headless', '--remote-debugging-pipe', '--no-first-run', '--user-data-dir=' + profile], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  const waiting = new Map(), loaded = new Map()
  let last = 0, rest = ''
  chrome.stdio[4].setEncoding('utf8').on('data', part => {
    const messages = (rest + part).split('\0')
    rest = messages.pop()
    for (const { id, result, error, method, sessionId } of messages.map(m => JSON.parse(m))) {
      if (method === 'Page.loadEventFired') loaded.get(sessionId)?.()
      if (id) waiting.get(id)(error ? Promise.reject(Error(error.message)) : result)
    }
  })
  const send = (method, params = {}, sessionId) => new Promise(done => {
    waiting.set(++last, done)
    chrome.stdio[3].write(JSON.stringify({ id: last, method, params, sessionId }) + '\0')
  })
  return {
    async tab(url) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
      await send('Page.enable', {}, sessionId)
      const ready = new Promise(done => loaded.set(sessionId, done))
      await send('Page.navigate', { url }, sessionId)
      await ready
      return {
        async run(expression) {
          const { result, exceptionDetails } = await send('Runtime.evaluate', { expression: '(async () => (' + expression + '))()', awaitPromise: true, returnByValue: true }, sessionId)
          if (exceptionDetails) throw Error(exceptionDetails.exception.description)
          return result.value
        },
        close: () => send('Target.closeTarget', { targetId })
      }
    },
    close: () => new Promise(done => { chrome.once('exit', done); chrome.kill() })
  }
}

/* A single-file page with the client in it, on an origin of its own. */
async function page(port = 0) {
  const html = '<!DOCTYPE html><title>Bench</title><script>' + fs.readFileSync(path.join(__dirname, 'client.cjs'), 'utf8') + '</script>'
  const web = http.createServer((req, res) => res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html))
  await new Promise(done => web.listen(port, '127.0.0.1', done))
  return { url: 'http://127.0.0.1:' + web.address().port + '/', close: () => { web.closeAllConnections(); web.close() } }
}

const opening = server => `OpenFactStation.open({ server: '${server}', store: OpenFactStation.browser_store(), name: 'Bench', kind: 'workstation', software: 'client.cjs' })
  .then(made => { window.station = made; return made.state() })`

async function drive(server, folder) {
  const site = await page(47834) // the same origin after each restart, so the same store
  const tab = await browser(path.join(folder, 'profile')).tab(site.url)
  await tab.run(opening(server))
  await tab.run(`station.start(), window.can = (${instructions})(station), true`)
  await obey(asked => tab.run(`Promise.resolve(can.${asked.do}(${JSON.stringify(asked)})).catch(e => ({ error: e.code || String(e) }))`))
}

if (!process.env.CHROME) {
  console.error('Set CHROME to the program file of Chrome, Chromium or Edge.')
  process.exit(2)
} else if (process.argv[2] === 'drive') {
  drive(...process.argv.slice(3))
} else {
  test('in a browser: one tab holds the station, its key cannot be read, and nothing is lost when it closes', { timeout: 60000 }, async t => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'of-browser-'))
    const s = await serve(0).listening, site = await page(), chrome = browser(profile)
    t.after(async () => {
      await chrome.close()
      site.close()
      s.close()
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    })
    const open = opening(s.url)
    const event = `station.record('job.presented', { code: { kind: 'tag', value: '01020306' }, bay: 1 }).then(e => e.number)`

    const first = await chrome.tab(site.url)
    assert.equal((await first.run(open)).state, 'new')
    assert.equal((await first.run(`station.enrol('${s.code}')`)).state, 'waiting')
    s.state = 'active'
    assert.equal((await first.run('station.me()')).state, 'active')
    assert.equal((await first.run(`station.ask({ kind: 'tag', value: '01020306' }).then(a => a.confirmed + ' ' + a.answer)`)), 'true ready')
    assert.deepEqual([await first.run(event), await first.run(event)], [1, 2])

    const key = `new Promise(done => { const r = indexedDB.open('openfact-station'); r.onsuccess = () => {
      r.result.transaction('station').objectStore('station').get('key').onsuccess = e => { r.result.close(); done(e.target.result) } } })`
    assert.equal(await first.run(`${key}.then(k => k.private.extractable)`), false)
    await assert.rejects(first.run(`${key}.then(k => crypto.subtle.exportKey('pkcs8', k.private))`), /not extractable/)

    const second = await chrome.tab(site.url)
    await assert.rejects(second.run(open), /already open in another tab/)
    await first.close()
    let state
    for (let i = 0; i < 50 && !state; i++) state = await second.run(open).catch(() => new Promise(done => setTimeout(done, 100)))
    assert.equal(state.state, 'active')
    assert.equal(state.waiting, 2)
    assert.equal(await second.run(event), 3)
    await second.run('station.start()')
    for (let i = 0; i < 50 && s.events.size < 3; i++) await new Promise(done => setTimeout(done, 100))
    assert.deepEqual([...s.events.values()].map(e => e.event.number), [1, 2, 3])
    assert.equal(await second.run('station.state().sent'), 3)
    assert.deepEqual(s.wrong, [])
  })
}

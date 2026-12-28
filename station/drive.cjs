'use strict'
/* The test driver for client.cjs: it does what check.cjs asks, in the place of a person.
   check.cjs starts it with a server and a folder, writes one JSON instruction a line and reads one JSON
   answer a line. README.md lists the instructions, so that a station in another language can have one. */
const readline = require('node:readline')
const { open, folder_store } = require('./client.cjs')

/* What a driver can be asked, for one open station. test-browser.cjs runs the text of this function in a page. */
function instructions(station) {
  let work = null
  return {
    enrol: ({ code }) => station.enrol(code),
    present: async ({ code, bay }) => {
      await station.record('job.presented', { code, bay })
      station.ask(code, bay)
    },
    work: async ({ type, code, words }) => {
      const event = await station.record(type, { code, work: type === 'work.started' ? null : work, data: words ? { words } : {} })
      work = event.work
    },
    tag: ({ tag, job, replace }) => station.tag(tag, job, replace).then(() => null),
    sign_in: () => station.sign_in(),
    sign_out: () => station.sign_out(),
    look: ({ bay }) => {
      const { state, fingerprint, waiting, refused, person } = station.state(), shown = station.answer(bay)
      return { state, fingerprint, waiting, refused, person: person && person.name, answer: shown && shown.answer,
        job: shown && shown.job && shown.job.label, confirmed: Boolean(shown && shown.confirmed) }
    }
  }
}

/* Answers each line of JSON with a line of JSON. */
async function obey(perform) {
  for await (const line of readline.createInterface({ input: process.stdin })) {
    const asked = JSON.parse(line)
    let answer
    try { answer = await perform(asked) || {} } catch (e) { answer = { error: e.code || String(e) } }
    console.log(JSON.stringify(answer))
  }
}

async function main(server, folder) {
  const station = await open({ server, store: folder_store(folder), name: 'Test bench', kind: 'workstation', software: 'client.cjs' })
  const can = instructions(station)
  station.start()
  await obey(asked => can[asked.do](asked))
  await station.close()
}

module.exports = { instructions, obey }
if (require.main === module) main(...process.argv.slice(2))

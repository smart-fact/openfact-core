# The OpenFACT station protocol, version 1

How a station on a workbench talks to a server: a workstation, a clipboard dock, a box station, or something you build yourself. The station tells the server what happened at the bench. The server tells the station whether a job may go ahead there. Any server may speak it.

This page is enough to write a station or a server without reading our code. There are two clients you can use as they are, and connection tests for a station in any language.

Six rules explain most of what follows.

1. **The station always calls.** It sends JSON over HTTPS to a server address that a person entered. Nothing at the bench accepts a connection.
2. **A station works alone.** Without a server it does what it did before.
3. **A missing reading is not an event.** A lifted clipboard or a silent reader proves nothing, so there is no message for it.
4. **A stale answer never looks fresh.** The station knows whether its answer is confirmed, and shows it.
5. **Nothing is dropped in silence.** The server accepts an event, already holds it, or refuses it with a reason that the station keeps and shows.
6. **Never a control or a safety device.** No message starts, stops or releases a machine.

| File | What it is |
| --- | --- |
| [client.cjs](client.cjs) | A client for a browser and for Node 20 or later. Nothing to install |
| [client.py](client.py) | The same client for Python 3.11 or later. Needs the package `cryptography` |
| [check.cjs](check.cjs) | The connection tests |
| [schema.json](schema.json) | JSON Schema for every message, with [examples](examples) |
| [vectors.json](vectors.json) | Signing cases with fixed test keys |

## Addresses

A person enters a server address such as `https://factory.example` or `https://factory.example/works/`. Drop a slash at the end and add `/api/stations/v1` and the call: `https://factory.example/works/api/stations/v1/me`.

Refuse an address that does not start with `https://`. Plain `http://` is only for the same computer: `localhost`, `127.0.0.1` and `[::1]`. Do not follow redirects.

Bodies are UTF-8 JSON of at most 64 KiB. Ignore a field you do not know. Refuse a message in which a field is missing. Every time is UTC with exactly three decimals and a Z: `2027-01-12T09:14:03.120Z`.

## Signing

Every call is signed with Ed25519. The station makes its own key and the private half never leaves it.

Sign these seven lines, joined by a line feed (`\n`), with none at the end:

1. `OFSTATION-V1`
2. the method in capitals
3. the path and query, exactly as sent
4. the key ID: the first 16 characters of the SHA-256 of the 32-byte public key, in lower-case hexadecimal
5. the time in whole seconds since 1970
6. a nonce, new for every call: 24 random bytes in URL-safe base64, 32 characters
7. the SHA-256 of the body's bytes, in lower-case hexadecimal. A call without a body has the SHA-256 of nothing

Send four headers with the call: `OF-Station-Key` (line 4), `OF-Station-Timestamp` (line 5), `OF-Station-Nonce` (line 6) and `OF-Station-Signature`, the 64 bytes in standard base64 with its padding.

### A worked example

The key is test key 1 in [vectors.json](vectors.json). It is published, so never use it for a station.

```text
Private key (seed)  9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60
Public key, base64  11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=
Body                {"code":{"kind":"tag","value":"01020306"},"bay":2}
```

The text to sign:

```text
OFSTATION-V1
POST
/api/stations/v1/status
21fe31dfa154a261
1799745245
Jd8_Pw2nXk5vQ0rTz7mLsB4yHc1gUe-A
22b6c4a944861da4af132297616833555da6e7a7f3d2c6985b29e31850a7fbe1
```

The headers:

```text
OF-Station-Key: 21fe31dfa154a261
OF-Station-Timestamp: 1799745245
OF-Station-Nonce: Jd8_Pw2nXk5vQ0rTz7mLsB4yHc1gUe-A
OF-Station-Signature: kYK/nMRl6vo3he5lVH/vsmPCkpUE/OPMw0/Qhwk0QO12gf7NxlqqZgVau9+sb+a2w7Irj6Tv9Dm8+WGV0RoGDg==
```

Ed25519 gives the same signature every time, so your code must give exactly this one. Then try the other cases in vectors.json: those under `signed` must match, and a server must refuse those under `refused`.

Sign a call when you send it. A call that is tried again gets a new time and a new nonce.

### The time

The server allows 300 seconds either way. A station's clock may be wrong, a Raspberry Pi's most of all after a restart without a network. So when the server answers `clock_skew`, take the `server_time` in that answer, keep the difference, sign again and try once more. Never change the computer's clock.

After that, work out the server's time from the last `server_time` you heard and a clock that only counts forward. Somebody may set the computer's clock while the station runs.

## Joining a server

The server gives a person a code of 12 characters, shown as `XXXX-XXXX-XXXX`. It works once, for 15 minutes. Its letters and digits are Crockford's base32: no I, L, O or U. Send it without the dashes.

`POST /enrol` is signed with the key it offers, which proves that the station holds it. `kind` is free text such as `workstation`, `clipboard-dock` or `box-station`.

```json
{
  "protocol": "openfact.station/1",
  "code": "7K3MQ2X9RT4V",
  "public_key": "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=",
  "name": "Cutting bench",
  "kind": "workstation",
  "software": "openfact-workstation 1.0"
}
```

The answer is 202. The fingerprint is the key ID in groups of four.

```json
{
  "state": "waiting",
  "fingerprint": "21fe 31df a154 a261",
  "station": { "id": "st-7", "name": "Cutting bench" }
}
```

Show the fingerprint that the station worked out itself, not the one in the answer. A person compares it with the one at the server and approves the station. Until then only `/me` answers.

If the answer to `/enrol` is lost, the code may be used already. Call `/me`: when it answers, the station is enrolled.

## The heartbeat

`GET /me` answers 200 with who the station is, where it stands and what this server offers. Call it every `heartbeat_seconds`, never more often than every 5.

```json
{
  "state": "active",
  "station": { "id": "st-7", "name": "Cutting bench" },
  "place": { "site": "Unit 4", "bench": "CUT-01" },
  "heartbeat_seconds": 30,
  "offers": ["status", "queue", "tags", "sign_in"],
  "send_again_after": null,
  "server_time": "2027-01-12T09:14:03.120Z"
}
```

| `state` | The station |
| --- | --- |
| `waiting` | calls only `/me` |
| `active` | works |
| `revoked` | stops calling for good, says so, and keeps what it had not sent. A refusal `station_revoked` means the same |

`place` is null until somebody gives the station one. `send_again_after` is explained under [Events](#events-sent-again).

## Status: may this job go ahead here?

Send what was read to `POST /status`. `kind` is `tag`, `barcode` or `typed`. A tag is upper-case hexadecimal and keeps its leading zeroes. `bay` is the position in a rack, from 1, or null.

```json
{ "code": { "kind": "tag", "value": "01020306" }, "bay": null }
```

```json
{
  "id": "an-904",
  "answer": "ready",
  "words": "Cut the frame rails",
  "job": { "label": "Job 14284", "lines": ["4 × 650 mm", "3 × 900 mm", "1 × 1200 mm"] },
  "as_of": "2027-01-12T09:14:05.900Z",
  "valid_until": "2027-01-12T09:14:35.900Z",
  "ask_again_seconds": 10
}
```

| `answer` | Meaning |
| --- | --- |
| `ready` | Work may start at this bench |
| `held` | Somebody stopped the job |
| `elsewhere` | It belongs at another bench next |
| `unknown` | No job has this code |
| `ambiguous` | More than one job could be meant |
| `not_confirmed` | The server is there but could not find out. Its words may give the last known answer and its time |

`words` is what to show, at most 200 characters. `job` is null unless exactly one was found, and has at most 8 lines. `valid_until` is at most 60 seconds after `as_of`.

While the job is on the screen, ask again every `ask_again_seconds` (5 to 30). This is how a new hold reaches the bench.

**One answer for each bay.** A rack shows several jobs at once. Keep the newest answer of each bay, and ask again for each at its own pace. A code presented at one bay changes no other. A station without bays has one answer, and its `bay` is null.

**Confirmed** means that the newest answer came from the server, is not `not_confirmed`, and is still valid. Work it out each time you draw the screen, on a clock that only counts forward. Show green only for `ready` and confirmed together. An answer that comes late never replaces a newer one, nor one about another code at the same bay.

An answer never stops work that is under way. Show it and let the person decide. When the status is not confirmed, new work starts only if a person chooses to start without it.

## The queue

`GET /queue` answers what is next at this bench, at most 20 jobs. The same rule decides whether it is confirmed.

```json
{
  "jobs": [
    { "label": "Job 14284", "answer": "ready", "words": "8 kits" },
    { "label": "Job 14283", "answer": "held", "words": "Inspection hold" },
    { "label": "Job 14285", "answer": "ready", "words": "6 kits" }
  ],
  "as_of": "2027-01-12T09:14:06.200Z",
  "valid_until": "2027-01-12T09:15:06.200Z",
  "ask_again_seconds": 30
}
```

## Signing in

The key says which station it is. A session says which person. Only a person can record work or put a tag on a job.

1. `POST /sign-ins` with `{}`. The answer is 201 with an address for the person to open, on a phone for example. Show it as text or as a code to scan, with the digits in `check` beside it. The page shows the same digits and the station's name, and the person signs in only if both are right: that is how they know they are not signing in at somebody else's station.

   ```json
   {
     "id": "in-310",
     "url": "https://factory.example/sign-in/in-310",
     "check": "47",
     "expires_at": "2027-01-12T09:19:03.120Z",
     "ask_again_seconds": 2
   }
   ```

2. `GET /sign-ins/in-310` every `ask_again_seconds`, until `state` is no longer `waiting`. It ends as `signed_in`, or as `expired` with `person` null.

   ```json
   {
     "state": "signed_in",
     "person": { "name": "OP-01", "session": "ses-51", "ends_at": "2027-01-12T17:00:00.000Z" }
   }
   ```

3. `POST /sign-outs` when the person leaves. The answer is 204 without a body. The station forgets the person at once, connected or not, and tells the server when it can.

   ```json
   { "session": "ses-51" }
   ```

After `ends_at` nobody is signed in.

## Tags

A tag means nothing until a person puts it on a job. `POST /tags` does that. `job` names the job by its barcode or typed number. A `job` of null takes the tag off.

```json
{
  "tag": "01020306",
  "job": { "kind": "typed", "value": "14284" },
  "session": "ses-51",
  "replace": false
}
```

The answer is the one `/status` gives for that tag now. The refusals are `job_unknown`, `tag_in_use` and `person_needed`. On `tag_in_use`, tell the person that the tag is on unfinished work. Send the call again with `replace` true only if they choose to go on.

This is a call and not an event, because the job has to be known first. Without a connection the station says that it cannot, and keeps nothing for later. Nothing else takes a tag off a job. Its absence never does.

## Events

What happened at the bench goes to `POST /events`, 1 to 50 at a time, oldest first.

```json
{
  "events": [
    {
      "id": "01KDB2N4C0STAT10NEXAMPWXY2",
      "number": 41,
      "at": "2027-01-12T09:14:05.482Z",
      "time_known": true,
      "type": "job.presented",
      "code": { "kind": "tag", "value": "01020306" },
      "bay": null,
      "person": null,
      "work": null,
      "told": null,
      "data": {}
    },
    {
      "id": "01KDB2N4C0STAT10NEXAMPWXY3",
      "number": 42,
      "at": "2027-01-12T09:14:21.007Z",
      "time_known": true,
      "type": "work.started",
      "code": { "kind": "tag", "value": "01020306" },
      "bay": null,
      "person": "ses-51",
      "work": "01KDB2N4C0STAT10NEXAMPWXY1",
      "told": { "answer": "ready", "confirmed": true },
      "data": {}
    },
    {
      "id": "01KDB2N4C0STAT10NEXAMPWXY4",
      "number": 43,
      "at": "2027-01-12T09:31:44.650Z",
      "time_known": true,
      "type": "work.problem",
      "code": { "kind": "tag", "value": "01020306" },
      "bay": null,
      "person": "ses-51",
      "work": "01KDB2N4C0STAT10NEXAMPWXY1",
      "told": { "answer": "ready", "confirmed": false },
      "data": { "words": "Saw blade blunt" }
    },
    {
      "id": "01KDB2N4C0STAT10NEXAMPWXY5",
      "number": 44,
      "at": "2027-01-12T09:40:02.318Z",
      "time_known": true,
      "type": "weight.read",
      "code": null,
      "bay": null,
      "person": null,
      "work": null,
      "told": null,
      "data": { "net_g": 1120, "gross_g": 1760, "tare_g": 640 }
    }
  ]
}
```

| Field | Value |
| --- | --- |
| `id` | A [ULID](https://github.com/ulid/spec) made at the station |
| `number` | Goes up by one for each event of this station, through every restart, so the server can see a gap |
| `at` | When it happened, by the server's time |
| `time_known` | False when the station has not heard the time since it started |
| `code`, `bay` | What was read and where, or null. Give the code with `work.started`, or the server cannot know which job it is |
| `person` | The session of whoever is signed in, or null |
| `work` | For `work.*`: a ULID made when the work started, the same until it finishes. Null for the others |
| `told` | What the station was showing about this code at this bay when it happened, or null when it had no answer |
| `data` | The type's own fields, or `{}` |

| `type` | When | `data` |
| --- | --- | --- |
| `job.presented` | A tag or code was positively read | |
| `work.started`, `work.paused`, `work.resumed` | A person pressed it | |
| `work.problem` | A person reported a problem | `words`, at most 200 characters |
| `work.finished` | A person confirmed it on the station's own confirmation step | |
| `weight.read` | A steady weight | `net_g`, `gross_g`, `tare_g`, whole grams |
| `station.fault`, `station.cleared` | A reader or scale failed, or recovered | `words` |

Every `work.*` event needs a person. With nobody signed in the station records none, and still shows the status.

If an event was recorded before the station knew the time, and it learns the time in the same run, it corrects `at` and sets `time_known` to true. After a restart it leaves the event as it is. Once an event has been sent, nothing in it ever changes.

The answer has one result for each event, in the order sent.

```json
{
  "results": [
    { "id": "01KDB2N4C0STAT10NEXAMPWXY2", "result": "accepted", "code": null, "words": null },
    { "id": "01KDB2N4C0STAT10NEXAMPWXY3", "result": "already_held", "code": null, "words": null },
    { "id": "01KDB2N4C0STAT10NEXAMPWXY4", "result": "accepted", "code": null, "words": null },
    {
      "id": "01KDB2N4C0STAT10NEXAMPWXY5",
      "result": "refused",
      "code": "scale_not_expected",
      "words": "No scale is set up at this bench."
    }
  ],
  "server_time": "2027-01-12T09:40:03.001Z"
}
```

`accepted` and `already_held` both mean that the server has the event. The station moves it from its waiting list to its sent list. It moves a refused event to a list that a person can see, and never sends it again by itself. The event stays there until that person clears it.

### Events sent again

A server that is restored from a backup has lost the events it accepted since. So a station keeps its sent events for 30 days, at most the newest 10,000. When `send_again_after` in `/me` is a number, the station sends every sent event with a higher number again: unchanged, oldest first, once for each different value. The server answers `already_held` for those it still has.

## When the connection fails

Treat everything that is not the format as no answer: a page from a login screen, a redirect, an answer with a field missing, results about other events. It is never an acceptance, even with status 200.

| What | The station |
| --- | --- |
| Events | Writes each event to its store before it says that it is recorded, and deletes nothing until the server has answered about it. After no answer, 429 or a 5xx it tries the same batch again after 5 seconds, then 10, doubling to 5 minutes, with some randomness. When there was no answer at all and another call is answered again, it tries at once. One batch at a time |
| `Retry-After` | Waits at least that long |
| Status and queue | Shows the last answer as not confirmed once it is no longer valid, and goes on asking |
| Work under way | Goes on. A person can pause and finish it |
| New work | Starts only when a person chooses to start without a confirmed status |
| Tags | Says that it cannot |
| 10,000 events waiting | Refuses to record more, and says so |
| A restart | Loses nothing, and the numbers go on |

## Refusals

A call that is refused gets this body.

```json
{
  "error": {
    "code": "clock_skew",
    "words": "This station's clock is more than five minutes out.",
    "server_time": "2027-01-12T09:14:03.120Z"
  }
}
```

| Code | HTTP | Meaning |
| --- | --- | --- |
| `invalid` | 422 | The message is not in the format |
| `unauthenticated` | 401 | The key is not known, or the signature is not right |
| `clock_skew` | 401 | The time is more than 300 seconds out. Take `server_time` and try once more |
| `nonce_used` | 401 | This nonce was used before. Sign again |
| `code_not_accepted` | 422 | The enrolment code is wrong, used or expired. The answer does not say which |
| `station_waiting` | 403 | Nobody has approved this station yet |
| `station_revoked` | 403 | This station may not call any more |
| `job_unknown` | 422 | No job has this number |
| `tag_in_use` | 422 | The tag is on unfinished work |
| `person_needed` | 422 | The session is not one of this station's, or it is over |
| `not_offered` | 404 | This server does not have this call |
| `throttled` | 429 | Too many calls. See `Retry-After` |
| `unavailable` | 503 | Try again later |

## If you build a server

- Check in this order: the signature, the time, the nonce, the state of the station, the body. Use up an enrolment code only after all of them. A station with a wrong clock enrols on its second try.
- Verify the path as the station sent it. A proxy in front of you may have changed it.
- Accept only standard base64 of exactly 64 bytes. Decode the signature, encode it again and compare.
- A nonce has 22 to 64 characters from `A-Z a-z 0-9 _ -`. Remember each for 600 seconds.
- A browser may repeat a request by itself when its connection is cut. The copy has the same nonce. Refuse it with `nonce_used`: the station signs again.
- An event you hold already is `already_held` when the same ID has the same content. Compare the values, not the bytes. With other content it is `refused` with the code `event_id_reused`.
- Refuse one bad event in its own result. A refusal of the whole batch keeps every event in it waiting.
- Judge a session at the event's `at`, not when it arrives. Work recorded during an outage counts. Refuse a session that belongs to another station.
- Two stations that reconnect can report one job's steps out of order. Sort by `at`.
- After a restore, answer `send_again_after` with the last number you still have, and 0 if you have none. A station acts once for each different value. If you restore again and need the same number, use one lower.
- Put `Retry-After` on 429 and 503 when you know it.
- For stations in a browser, answer preflight (`OPTIONS`) for these calls from any origin: `Access-Control-Allow-Origin: *`, the four `OF-Station-` headers and `Content-Type` in `Access-Control-Allow-Headers`, and `Access-Control-Expose-Headers: Retry-After` on every answer. Never allow credentials. The signature is the authority, not a cookie.

## The two clients

Both have the same names and do the same. This is the whole of a small station in JavaScript:

```js
const { open, folder_store } = require('./client.cjs')

const station = await open({
  server: 'https://factory.example',
  store: folder_store('/home/bench/station'), // in a browser: browser_store()
  name: 'Cutting bench', kind: 'workstation', software: 'my-station 1.0'
})
station.changed(() => draw(station.state(), station.answer()))
station.start()

if (station.state().state === 'new') await station.enrol('7K3M-Q2X9-RT4V')

const code = { kind: 'tag', value: '01020306' }
await station.record('job.presented', { code })
const answer = await station.ask(code)
if (answer.answer === 'ready' && answer.confirmed) {
  const { work } = await station.record('work.started', { code })
  // later
  await station.record('work.finished', { code, work })
}
```

And in Python:

```python
from client import folder_store, open

station = open('https://factory.example', folder_store('/home/bench/station'),
               name='Cutting bench', kind='workstation', software='my-station 1.0')
station.changed(lambda: draw(station.state(), station.answer()))
station.start()

if station.state()['state'] == 'new':
    station.enrol('7K3M-Q2X9-RT4V')

code = {'kind': 'tag', 'value': '01020306'}
station.record('job.presented', code=code)
answer = station.ask(code)
if answer.answer == 'ready' and answer.confirmed:
    work = station.record('work.started', code=code)['work']
    # later
    station.record('work.finished', code=code, work=work)
```

| Call | What it does |
| --- | --- |
| `enrol(code)` | Joins the server with a code |
| `me()` | Calls `/me` now |
| `state()` | The station's state, fingerprint, place, person, sign-in under way, counts of waiting, refused and sent events, whether it is full, and the last problem in words |
| `now()` | The server's time in milliseconds, or this computer's while `time_known` in `state()` is false |
| `record(type, ...)` | Records an event and returns it. Takes `code`, `bay`, `work`, `data`, and `unconfirmed` for a person's choice to start without a confirmed status |
| `ask(code, bay)` | Puts a code on the screen at this bay and asks about it. Leave `bay` out here and below if the station has none |
| `answer(bay)` | What to show at this bay now, or null. `confirmed` is worked out each time you read it |
| `clear(bay)` | Takes the code at this bay off the screen, which ends the asking |
| `queue()`, `jobs()` | Asks for the queue; reads the last one |
| `tag(tag, job, replace)` | Puts a tag on a job, or takes it off. The answer is shown at the bay that shows the tag, or without a bay when none does |
| `sign_in()`, `check_sign_in()`, `sign_out()` | Starts a sign-in and returns its address; looks whether it is done; signs out |
| `start()`, `stop()` | The background work: the heartbeat, sending, asking again, looking whether a sign-in is done |
| `changed(fn)` | Calls `fn` when something to show has changed. Returns a function that ends it |
| `waiting()`, `refused()` | The events themselves |
| `clear_refused(id)` | Takes the refused event with this ID off the list, once a person has seen it. Nothing else does |
| `close()` | Stops, and lets go of the store |

Beside `open` there is `ulid(ms)`, which makes an ID that sorts by its time. `record` gives work its ID when it starts. A station that has to write the ID down first makes one with `ulid(station.now())` and passes it as `work`.

What goes wrong is a `StationError` with a `code` and words for a person. The codes are the protocol's, and `no_answer`, `not_confirmed`, `full`, `store_held`, `unsafe_store`, `other_server`, `address`, `closed` and `unsupported`. `ask` and `queue` do not raise when there is no answer: what they return is not confirmed.

One program at a time holds a store, and a second gets `store_held`. A store belongs to one server. To join another one, or to join again after a revocation, use a new store.

- **In a browser** the store is IndexedDB. The private key is made so that no script can read it, and one tab holds the station. The page must come from `https://` or this computer. `client.cjs` also works as text inside a single-file page, where it is the global `OpenFactStation`.
- **In Node** the store is a folder, on Linux or macOS. **In Python** it is a folder with an SQLite file. On Linux and macOS use a dedicated local folder outside the repository owned by the station user (0700). Keep the key private (0600). The clients refuse unsafe stores with `unsafe_store`. Python tightens an existing SQLite database inside the private folder to 0600. On other systems restrict access using the platform's access controls. Check ownership and prior access before fixing permissions. Revoke and re-enrol if private material may have been exposed. Never publish a store, an event queue or an enrolled browser profile.
- In a browser the clock for passing time can stand still while the computer sleeps. When the computer's own clock has gained 5 seconds on it, the station takes nothing as confirmed until it has asked again.
- In Python your `changed` function runs on another thread. A window toolkit needs it passed on to its own.

## The connection tests

`check.cjs` is a small server that takes a station through every case above. It runs on the computer the station runs on, and needs Node 20 or later.

```sh
node station/check.cjs
```

It prints an address and a code to enter at the station. Then it asks you for what only a person can do ("Present a tag now") and what only a person can see. Each case ends as passed, failed or not tried. It takes about two minutes and your own time.

For a station on another computer, such as a Raspberry Pi, bring the address there with `ssh -R 47833:127.0.0.1:47833 pi@raspberrypi.local` and enter the same address at the station.

### What a station cannot do

A dock has no buttons, and a scale has no bays. Name each case that the station cannot do:

```sh
node station/check.cjs --leave-out "work by a person, and a finish without one never sent"
```

Such a case counts as left out only when the station itself says that it cannot, or you answer `s`. If the station can do it after all, the case fails. So does one that stops for another reason. The tests exit 0 only when no case failed and none was left untried without being named. A name that is no case lists them all.

### Without a person

Give it a program that does what a person would do:

```sh
node station/check.cjs --driver "node station/drive.cjs"
node station/check.cjs --driver "python station/drive.py"
CHROME=/path/to/chrome node station/check.cjs --driver "node station/test-browser.cjs drive"
```

These are the drivers for our clients. For your own station write one like them. It is started with two arguments, the server's address and an empty folder to keep its store in. It opens the station, starts its background work, and then reads one JSON object a line and answers each with one JSON object a line. The tests end it without warning and start it again with the same folder.

| Instruction | Do this |
| --- | --- |
| `{"do": "enrol", "code"}` | Enrol with this code |
| `{"do": "present", "code", "bay"}` | Record `job.presented`, and put the code on the screen |
| `{"do": "sign_in"}` | Start a sign-in and answer with its `url` |
| `{"do": "sign_out"}` | Sign out |
| `{"do": "tag", "tag", "job", "replace"}` | Put the tag on the job |
| `{"do": "work", "type", "code", "words"}` | Record this `work.*` event. `words` comes with a problem |
| `{"do": "look", "bay"}` | Answer with what the station shows at this bay, or without one when it is null: `state`, `fingerprint`, `waiting` and `refused` as counts, `person` as a name, `answer`, `job` as its label, and `confirmed` |

Answer `{}` when it is done and `{"error": "code"}` when the station refused. Answer `{"cannot": "why"}` when this kind of station has no such thing, to `look` as well. Only that leaves out a case named with `--leave-out`.

## Tests of this folder

```sh
node station/test-format.cjs
node station/test-client.cjs
python station/test_client.py
node station/test-check.cjs
CHROME=/path/to/chrome node station/test-browser.cjs
```

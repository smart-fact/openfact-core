"""The OpenFACT station protocol, version 1: the client in Python.

Needs Python 3.11 or later and the package cryptography. README.md describes the protocol;
client.cjs is the same in JavaScript, with the same names.
"""
import base64
import hashlib
import http.client
import json
import os
import random
import re
import secrets
import sqlite3
import stat
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import quote, urlsplit

try:
    from cryptography.exceptions import UnsupportedAlgorithm
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
except ImportError as e:
    raise ImportError('A station needs the Python package cryptography, for its Ed25519 key.') from e

PROTOCOL = 'openfact.station/1'
LABEL = 'OFSTATION-V1'
ROOT = '/api/stations/v1'
MOST_WAITING = 10000
MOST_SENT = 10000
KEEP_SENT = 30 * 24 * 3600 * 1000
MOST_BYTES = 65536
MOST_EVENTS = 50
PATIENCE = 10  # seconds for one call


class StationError(Exception):
    """Every refusal and failure: `code` for the program, the message for a person.

    Codes from the server are those of the protocol. The client adds no_answer, not_confirmed,
    full, store_held, unsafe_store, other_server, address, closed and unsupported.
    """

    def __init__(self, code, words, retry_after=0):
        super().__init__(words)
        self.code = code
        self.retry_after = retry_after


def invalid(words):
    return StationError('invalid', words)


def no_answer(words, retry_after=0):
    return StationError('no_answer', words, retry_after)


# ---- Signing ----

def key_id(public_key):
    return hashlib.sha256(public_key).hexdigest()[:16]


def fingerprint(id):
    return ' '.join(re.findall('.{4}', id))


def signed_text(method, path, key_id, timestamp, nonce, body):
    return '\n'.join([LABEL, method.upper(), path, key_id, str(timestamp), nonce, hashlib.sha256(body).hexdigest()])


def raw_public(key):
    return key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)


def sign(key, method, path, timestamp, body, nonce=None):
    """The four headers. key is an Ed25519PrivateKey."""
    nonce = nonce or base64.urlsafe_b64encode(secrets.token_bytes(24)).decode()
    id = key_id(raw_public(key))
    signature = key.sign(signed_text(method, path, id, timestamp, nonce, body).encode())
    return {'OF-Station-Key': id, 'OF-Station-Timestamp': str(timestamp), 'OF-Station-Nonce': nonce,
            'OF-Station-Signature': base64.b64encode(signature).decode()}


def address(given):
    """The server as a person entered it, without a last slash."""
    given = given.strip()
    try:
        url = urlsplit(given)
        host, port = (url.hostname or '').encode('idna').decode(), url.port
    except ValueError:
        host = ''
    if not re.fullmatch(r'[a-z0-9.-]+|[0-9a-f:.]*:[0-9a-f:.]*', host) or re.search(r'[\s\\]', url.netloc):
        raise StationError('address', 'Enter the whole address, starting with https://')
    if url.scheme != 'https' and not (url.scheme == 'http' and host in ('localhost', '127.0.0.1', '::1')):
        raise StationError('address', 'The address must start with https://. Plain http is only for this computer.')
    if '@' in url.netloc or '?' in given or '#' in given:
        raise StationError('address', 'The address must not hold a password, a question mark or a #.')
    host = f'[{host}]' if ':' in host else host
    if port and port != {'http': 80, 'https': 443}[url.scheme]:
        host += f':{port}'
    return f'{url.scheme}://{host}' + quote(url.path, safe="/%:@!$&'()*+,;=~-._").rstrip('/')


# ---- What the server may answer ----

# A shape is a set of allowed words, a test, [one shape] for a list, or a dict of shapes. A field that
# is not in the shape is ignored; one that is missing makes the whole answer no answer.
def text(v):
    return isinstance(v, str)


def whole(v):
    return type(v) in (int, float) and v % 1 == 0


def count(v):
    return whole(v) and v >= 0


def when(v):
    try:
        return text(v) and bool(re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z', v)) and ms(v) > 0
    except ValueError:
        return False


def link(v):
    return text(v) and re.match('https?://', v) is not None


def maybe(shape):
    return lambda v: v is None or fits(v, shape)


def fits(v, shape):
    if callable(shape):
        return shape(v)
    if isinstance(shape, set):
        return text(v) and v in shape
    if isinstance(shape, list):
        return isinstance(v, list) and all(fits(item, shape[0]) for item in v)
    return isinstance(v, dict) and all(name in v and fits(v[name], inner) for name, inner in shape.items())


def ms(iso):
    return round(datetime.fromisoformat(iso).timestamp() * 1000)


def iso(ms):
    ms = int(ms)
    return datetime.fromtimestamp(ms // 1000, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S') + f'.{ms % 1000:03}Z'


WORDS = {'ready', 'held', 'elsewhere', 'unknown', 'ambiguous', 'not_confirmed'}
STATION = {'id': text, 'name': text}
FRESH = {'as_of': when, 'valid_until': when, 'ask_again_seconds': count}
SHAPES = {
    'enrol': {'state': {'waiting'}, 'fingerprint': text, 'station': STATION},
    'me': {'state': {'waiting', 'active', 'revoked'}, 'station': STATION, 'place': maybe({'site': text, 'bench': text}),
           'heartbeat_seconds': count, 'offers': [text], 'send_again_after': maybe(count), 'server_time': when},
    'events': {'results': [{'id': text, 'result': {'accepted', 'already_held', 'refused'}, 'code': maybe(text), 'words': maybe(text)}],
               'server_time': when},
    'status': {'id': text, 'answer': WORDS, 'words': text, 'job': maybe({'label': text, 'lines': [text]}), **FRESH},
    'queue': {'jobs': [{'label': text, 'answer': WORDS, 'words': text}], **FRESH},
    'sign_in': {'id': text, 'url': link, 'check': lambda v: text(v) and re.fullmatch('[0-9]{2,6}', v) is not None, 'expires_at': when, 'ask_again_seconds': count},
    'sign_in_state': {'state': {'waiting', 'signed_in', 'expired'}, 'person': maybe({'name': text, 'session': text, 'ends_at': when})},
    'error': {'error': {'code': text, 'words': text, 'server_time': when}},
}


# ---- What an event may hold ----

DATA = {
    'job.presented': {}, 'work.started': {}, 'work.paused': {}, 'work.resumed': {}, 'work.finished': {},
    'work.problem': {'words': lambda v: text(v) and len(v) <= 200},
    'weight.read': {'net_g': whole, 'gross_g': whole, 'tare_g': whole},
    'station.fault': {'words': text}, 'station.cleared': {'words': text},
}
CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
ULID = re.compile('[0-7][0-9A-HJKMNP-TV-Z]{25}')


def ulid(ms):
    """An ID that sorts by its time. Give it now() of the station, for work that needs one before it is started."""
    ms = int(ms)
    return ''.join(CROCKFORD[ms >> shift & 31] for shift in range(45, -1, -5)) + ''.join(CROCKFORD[b % 32] for b in secrets.token_bytes(16))


def check_code(code):
    if not fits(code, {'kind': {'tag', 'barcode', 'typed'}, 'value': text}) or not code['value']:
        raise invalid('A code is {kind, value}, its kind tag, barcode or typed.')
    if code['kind'] == 'tag' and not re.fullmatch('[0-9A-F]+', code['value']):
        raise invalid('A tag is upper-case hexadecimal, its leading zeroes kept.')
    return {'kind': code['kind'], 'value': code['value']}


def check_bay(bay):
    if bay is not None and not (type(bay) is int and bay > 0):
        raise invalid('A bay is a whole number from 1, or None.')


def dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


# ---- The station ----

class Clock:
    """Milliseconds. wall() can be changed by a person or a time service while the station runs, so time
    that passes is measured on steady(), which also counts the time a computer sleeps."""
    _steady = getattr(time, 'CLOCK_BOOTTIME', None) or (time.CLOCK_MONOTONIC_RAW if sys.platform == 'darwin' else None)

    def wall(self):
        return time.time() * 1000

    def steady(self):
        return (time.monotonic() if self._steady is None else time.clock_gettime(self._steady)) * 1000


class View:
    """What the screen gets. `confirmed` is worked out each time it is read: the newest answer came from the
    server, is not not_confirmed, and is still valid."""

    def __init__(self, fields, confirmed):
        self.__dict__.update(fields)
        self._confirmed = confirmed

    @property
    def confirmed(self):
        return self._confirmed(self)

    def __repr__(self):
        shown = {**{k: v for k, v in vars(self).items() if k != '_confirmed'}, 'confirmed': self.confirmed}
        return f'View({shown})'


class Task:
    """Runs when it is wanted and due, and one that is under way is finished first. `next` is the wait in
    seconds after it went well. After a failure events and sign-outs, the patient ones, wait 5 seconds, doubling
    to 5 minutes, or until the server is back; the others go on at their own pace. Retry-After is obeyed by all."""

    def __init__(self, wanted, work, next, patient=False):
        self.wanted, self.work, self.next, self.patient = wanted, work, next, patient
        self.due = self.failed = self.busy = 0
        self.lost = False
        self.problem = None


class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None


NEW = {'state': 'new', 'server': None, 'key_id': None, 'number': 0, 'station': None, 'place': None, 'offers': [],
       'heartbeat_seconds': 30, 'person': None, 'sign_outs': [], 'send_again_after': None, 'again': None}


def open(server, store, name, kind, software, clock=None):
    return Station(server, store, name, kind, software, clock or Clock())


class Station:
    """Its methods may be called from any thread. What changed() was given is called from any thread too."""

    def __init__(self, server, store, name, kind, software, clock):
        self._base = address(server)
        self._about = {'name': name, 'kind': kind, 'software': software}
        self._store, self._clock = store, clock
        # An event is {number, text, refused, sent}, and has `steady` while its time is not known. _records are those the
        # server has not accepted. _sent are those it has, kept in case it is restored from a backup and asks again.
        # _kept is what outlives a restart.
        self._key, state, events = store.open()
        self._records, self._sent = [r for r in events if not r['sent']], [r for r in events if r['sent']]
        self._key_id = key_id(raw_public(self._key))
        self._kept = {**NEW, **(state or {})}
        self._kept['number'] = max([self._kept['number'], *(r['number'] for r in events)])
        if self._kept['state'] == 'new':
            self._kept.update(server=self._base, key_id=self._key_id)
        other = (f'This store belongs to the station at {self._kept["server"]}. Use a new one for another server.' if self._kept['server'] != self._base
                 else 'The key this store was enrolled with is missing.' if self._kept['key_id'] != self._key_id else None)
        if other:
            store.close()
            raise StationError('other_server', other)

        self._lock = threading.RLock()  # held for one change to the store at a time, never during a call
        self._http = urllib.request.build_opener(NoRedirects)
        self._time = None  # what the server last said: {server, spread, steady}
        self._shown = {}  # what each bay shows; a station without bays has one, under None
        self._jobs = self._signing = None
        self._turns = 0
        self._out, self._returns = False, 0  # whether the server gives no answer, and how often it came back
        self._stopping = None
        self._closed = False
        self._listeners = []
        self._seen = None
        active, may = self._active, self._may
        self._tasks = {
            'me': Task(lambda: active() or self._kept['state'] == 'waiting', self.me, lambda: self._kept['heartbeat_seconds']),
            'events': Task(lambda: active() and (self._kept['again'] or self._waiting()), self._send, lambda: 0, patient=True),
            'queue': Task(lambda: self._jobs and may('queue'), self._ask_queue, lambda: self._jobs['again']),
            'sign_in': Task(lambda: self._signing and active(), self.check_sign_in, lambda: (self._signing or {}).get('again', 0)),
            'sign_outs': Task(lambda: active() and self._kept['sign_outs'], self._send_sign_out, lambda: 0, patient=True),
        }

    def _tell(self):
        for fn in list(self._listeners):
            try:
                fn()
            except Exception:  # a fault on the screen stops no event
                traceback.print_exc()

    def _write(self, **what):  # with the lock held
        if self._closed:
            raise StationError('closed', 'This station was closed.')
        self._store.write(**what)

    def _keep(self, **changes):
        with self._lock:
            following = {**self._kept, **changes}
            if self._kept['state'] == 'revoked':
                following['state'] = 'revoked'
            if following != self._kept:
                self._write(state=following)
                self._kept = following

    # ---- Time ----

    def _since(self, moment):
        return self._clock.steady() - moment

    def now(self):
        """The server's time in milliseconds, or this computer's while time_known in state() is false."""
        known = self._time
        return known['server'] + self._since(known['steady']) if known else self._clock.wall()

    def _learn(self, server_time, sent):
        with self._lock:
            steady = self._clock.steady()
            self._time = {'server': ms(server_time), 'spread': steady - sent, 'steady': steady}
            # Events of this run that were recorded without the time get it now. None of them has been sent.
            changed = []
            for r in self._records:
                if 'steady' in r:
                    event = {**json.loads(r['text']), 'at': iso(self.now() - self._since(r['steady'])), 'time_known': True}
                    changed.append({'number': r['number'], 'text': dump(event), 'refused': None, 'sent': None})
            if changed:
                self._write(put=changed)
                by_number = {r['number']: r for r in changed}
                self._records = [by_number.get(r['number'], r) for r in self._records]

    # ---- Calls ----

    def _heard(self, path, answered):
        """Without an answer everything waits, and the patient tasks ever longer. When any other call is answered
        again the server is back, and they go at once: a station that is heard must not be behind with its events.
        A server that gives no answer about events alone is left its time."""
        if path in ('/events', '/sign-outs'):
            return
        with self._lock:
            back, self._out = self._out and answered, not answered
            if back:
                self._returns += 1
                for t in self._tasks.values():
                    if t.lost:
                        t.due = 0

    def _call(self, method, path, body, status, shape, again=True):
        """Sends one signed request. Returns the answer, or raises a StationError: one of the protocol's
        refusals, or no_answer for everything that is not the format."""
        if self._kept['state'] == 'revoked':
            raise StationError('station_revoked', 'This station was revoked.')
        if path not in ('/me', '/enrol') and not self._time:
            self.me()
        url, body, sent = self._base + ROOT + path, body.encode(), self._clock.steady()
        headers = sign(self._key, method, urlsplit(url).path, int(self.now() // 1000), body)
        if body:
            headers['Content-Type'] = 'application/json'
        try:
            code, answered, received = self._fetch(urllib.request.Request(url, body or None, headers, method=method))
        except (OSError, http.client.HTTPException, ValueError) as e:
            self._heard(path, False)
            raise no_answer('The server could not be reached.') from e
        if code == status and not shape:
            return None
        try:
            answer = json.loads(received.decode())
        except (ValueError, RecursionError):
            answer = None
        if code == status and fits(answer, SHAPES[shape]):
            self._heard(path, True)
            if 'server_time' in SHAPES[shape]:
                self._learn(answer['server_time'], sent)
            return answer
        retry_after = self._wait_asked(answered.get('Retry-After'))
        if code < 400 or not fits(answer, SHAPES['error']):
            self._heard(path, False)
            raise no_answer(f'What answered (HTTP {code}) is not a station server.', retry_after)
        self._heard(path, True)
        error = answer['error']
        self._learn(error['server_time'], sent)
        # What lies between may repeat a request when a connection is cut. The server refuses the copy.
        if error['code'] in ('clock_skew', 'nonce_used') and again:
            return self._call(method, path, body.decode(), status, shape, False)
        if error['code'] in ('station_revoked', 'station_waiting'):
            self._keep(state=error['code'][8:])
        raise StationError(error['code'], error['words'], retry_after)

    def _fetch(self, request):
        until = time.monotonic() + PATIENCE
        try:
            response = self._http.open(request, timeout=PATIENCE)
        except urllib.error.HTTPError as e:
            response = e
        with response:
            received = b''
            while part := response.read1(MOST_BYTES):
                received += part
                if len(received) > MOST_BYTES or time.monotonic() > until:
                    raise ValueError('Too long')
            return response.status, response.headers, received

    def _wait_asked(self, header):
        try:
            if header and re.fullmatch('[0-9]+', header.strip()):
                return int(header) * 1000
            return max(0, parsedate_to_datetime(header).timestamp() * 1000 - self.now()) if header else 0
        except ValueError:
            return 0

    def me(self):
        answer = self._call('GET', '/me', '', 200, 'me')
        with self._lock:
            self._keep(**{k: answer[k] for k in ('state', 'station', 'place', 'offers')}, heartbeat_seconds=max(5, answer['heartbeat_seconds']),
                       **self._sending_again(answer['send_again_after']))
            self._forget()
        self._tasks['me'].problem = None
        self._tell()
        return self.state()

    def enrol(self, code):
        code = re.sub(r'[\s-]', '', code.upper()).translate(str.maketrans('OIL', '011'))
        if not re.fullmatch('[0-9A-HJKMNP-TV-Z]{12}', code):
            raise invalid('An enrolment code has 12 letters and digits.')
        body = dump({'protocol': PROTOCOL, 'code': code, 'public_key': base64.b64encode(raw_public(self._key)).decode(), **self._about})
        try:
            answer = self._call('POST', '/enrol', body, 202, 'enrol')
            if answer['fingerprint'] != fingerprint(self._key_id):
                raise no_answer("The server answered with another key's fingerprint.")
            self._keep(state='waiting', station=answer['station'])
            self._tell()
        except StationError as e:
            # The code may have been taken and its answer lost. Then the server knows this key.
            if e.code not in ('no_answer', 'code_not_accepted'):
                raise
            try:
                self.me()
            except StationError:
                raise e
        return self.state()

    # ---- Events ----

    def _waiting(self):
        return [r for r in self._records if not r['refused']]

    def record(self, type, code=None, bay=None, work=None, data=None, unconfirmed=False):
        if type not in DATA:
            raise invalid(f'There is no event type {type}.')
        data = {} if data is None else data
        if code or type == 'job.presented':
            code = check_code(code)
        check_bay(bay)
        if not fits(data, DATA[type]):
            raise invalid(f'The data of {type} is {", ".join(DATA[type]) or "a dict"}.')
        with self._lock:
            answer, someone, at_work = self.answer(bay), self._person(), type.startswith('work.')
            about = answer if answer and answer.answer and (not code or code == answer.code) else None
            told = about and {'answer': about.answer, 'confirmed': about.confirmed}
            if at_work and not someone:
                raise StationError('person_needed', 'Sign in to record work.')
            if type == 'work.started':
                if not (told and told['confirmed']) and not unconfirmed:
                    raise StationError('not_confirmed', 'The status of this job is not confirmed. A person must choose to start without it.')
                work = work or ulid(self.now())
            if not (text(work) and ULID.fullmatch(work)) if at_work else work:
                raise invalid('Work events, and no others, carry the ID their work.started was given.')
            if len(self._waiting()) >= MOST_WAITING:
                raise StationError('full', 'This station holds 10,000 events it could not send. It records no more until it can.')
            number, steady, at = self._kept['number'] + 1, self._clock.steady(), self.now()
            r = {'number': number, 'refused': None, 'sent': None}
            try:
                r['text'] = dump({'id': ulid(at), 'number': number, 'at': iso(at), 'time_known': bool(self._time), 'type': type, 'code': code, 'bay': bay,
                                  'person': someone['session'] if someone else None, 'work': work or None, 'told': told, 'data': data})
                size = len(r['text'].encode())
            except (TypeError, ValueError) as e:
                raise invalid('This event cannot be written as JSON.') from e
            if size + 13 > MOST_BYTES:
                raise invalid('This event is larger than 64 KiB.')
            self._write(put=[r])
            self._kept = {**self._kept, 'number': number}
            self._records = [*self._records, r if self._time else {**r, 'steady': steady}]
        self._tell()
        self._tick()
        return json.loads(r['text'])

    def clear_refused(self, id):
        """A person has seen a refused event. Nothing else ever takes one off the list."""
        with self._lock:
            seen = [r['number'] for r in self._records if r['refused'] and json.loads(r['text'])['id'] == id]
            if seen:
                self._write(drop=seen)
                self._records = [r for r in self._records if r['number'] not in seen]
        self._tell()

    def _sending_again(self, after):
        """A server restored from a backup names the last number it still has. What was sent after it goes again,
        once for each new number; `again` says how far that has come, through a restart too."""
        if after is None or after == self._kept['send_again_after']:
            return {}
        start = min(self._kept['again']['after'], after) if self._kept['again'] else after
        upto = self._sent[-1]['number'] if self._sent else 0
        return {'send_again_after': after, 'again': {'after': start, 'upto': upto} if start < upto else None}

    def _forget(self):  # with the lock held
        if self._time:
            oldest, extra = self.now() - KEEP_SENT, len(self._sent) - MOST_SENT
            old = {r['number'] for i, r in enumerate(self._sent) if r['sent'] < oldest or i < extra}
            if old:
                self._write(drop=old)
                self._sent = [r for r in self._sent if r['number'] not in old]

    def _send(self):
        if not self._time:
            self.me()
        with self._lock:
            again, following = self._kept['again'], self._waiting()
            if again:
                following = [r for r in self._sent if again['after'] < r['number'] <= again['upto']] + following
        batch, size = [], 12
        for r in following:
            size += len(r['text'].encode()) + 1
            if len(batch) == MOST_EVENTS or size > MOST_BYTES:
                break
            batch.append(r)
        if not batch:
            return self._keep(again=None)
        results = self._call('POST', '/events', '{"events":[' + ','.join(r['text'] for r in batch) + ']}', 200, 'events')['results']
        if [r['id'] for r in results] != [json.loads(r['text'])['id'] for r in batch]:
            raise no_answer('The server answered about other events.')
        with self._lock:
            refused, accepted, last = [], [], batch[-1]['number']
            for r, a in zip(batch, results):
                if a['result'] == 'refused':
                    refused.append({**r, 'sent': None, 'refused': {'code': a['code'], 'words': a['words']}})
                elif not r['sent']:
                    accepted.append({**r, 'sent': self.now()})
            state = dict(self._kept)
            if again and state['again'] is again:
                state['again'] = {**again, 'after': last} if last < again['upto'] else None
            self._write(state=state, put=refused + accepted)  # with the last number, which must outlive the events
            self._kept = state
            moved = {r['number'] for r in refused + accepted}
            self._records = sorted([r for r in self._records if r['number'] not in moved] + refused, key=lambda r: r['number'])
            self._sent = [r for r in self._sent if r['number'] not in moved] + accepted
            self._forget()
        self._tell()

    # ---- Status and queue ----

    def _active(self):
        return self._kept['state'] == 'active'

    def _may(self, offer):
        return self._active() and offer in self._kept['offers']

    def _view(self, fields, answer, sent, newest):
        # How long the answer is good for, from when the question was sent.
        until = ms(answer['valid_until'])
        lasts = min(60000, until - ms(answer['as_of']), until - self.now() - self._time['spread'] + self._since(sent))
        return View(fields, lambda view: self._active() and fields.get('answer') != 'not_confirmed' and newest() is view and self._since(sent) < lasts)

    @staticmethod
    def _pace(seconds):
        return min(30, max(5, seconds))

    def _presented(self, code, bay):
        blank = {'code': code, 'bay': bay, 'id': None, 'answer': None, 'words': None, 'job': None, 'as_of': None}
        about = {'code': code, 'bay': bay, 'newest': 0, 'again': 10, 'view': View(blank, lambda _: False)}
        about['task'] = Task(lambda: self._may('status'), lambda: self._status(about), lambda: about['again'])
        return about

    def _show(self, about, turn, answer, sent):
        fields = {'code': about['code'], 'bay': about['bay'], **{k: answer[k] for k in ('id', 'answer', 'words', 'job', 'as_of')}}
        about.update(newest=turn, again=self._pace(answer['ask_again_seconds']),
                     view=self._view(fields, answer, sent, lambda: self.answer(about['bay'])))

    def ask(self, code, bay=None):
        code = check_code(code)
        check_bay(bay)
        with self._lock:
            about = self._shown.get(bay)
            new = not about or about['code'] != code
            if new:
                about = self._shown[bay] = self._presented(code, bay)
        if new:
            self._tell()
        self._run(about['task'])
        return self.answer(bay)

    def _status(self, about):
        with self._lock:
            sent = self._clock.steady()
            if not self._may('status'):
                return
            self._turns += 1
            turn = self._turns
        answer = self._call('POST', '/status', dump({'code': about['code'], 'bay': about['bay']}), 200, 'status')
        with self._lock:
            if turn < about['newest']:
                return  # a newer answer is on the screen; if another code is, `about` is not shown any more
            self._show(about, turn, answer, sent)

    def tag(self, tag, job, replace=False):
        """Puts a tag on a job, or takes it off when job is None. replace is True only when a person has been told
        that the tag is in use and chose to go on. It is never kept for later: it works now, or it raises.
        The answer is shown where the tag is; a tag shown nowhere is presented without a bay."""
        code = check_code({'kind': 'tag', 'value': tag})
        if job is not None and check_code(job)['kind'] == 'tag':
            raise invalid('A job is named by its barcode or its typed number.')

        def showing():
            return [about for about in self._shown.values() if about['code'] == code]
        with self._lock:
            someone, before, somewhere, sent = self._person(), self._shown.get(None), showing(), self._clock.steady()
        if not someone:
            raise StationError('person_needed', 'Sign in to put a tag on a job.')
        answer = self._call('POST', '/tags', dump({'tag': tag, 'job': job, 'session': someone['session'], 'replace': replace}), 200, 'status')
        with self._lock:
            places = showing()
            if not places:
                places = [self._presented(code, None)]
                if not somewhere and self._shown.get(None) is before:
                    self._shown[None] = places[0]  # unless the screen changed meanwhile
            for about in places:
                self._turns += 1
                self._show(about, self._turns, answer, sent)  # newer than any status asked before this moment
                about['task'].due = sent + about['again'] * 1000
        self._tell()
        return places[0]['view']

    def answer(self, bay=None):
        about = self._shown.get(bay)
        return about and about['view']

    def clear(self, bay=None):
        with self._lock:
            self._shown.pop(bay, None)
        self._tell()

    def queue(self):
        with self._lock:
            self._jobs = self._jobs or {'newest': 0, 'again': 10, 'view': None}
        self._run(self._tasks['queue'])
        return self.jobs()

    def _ask_queue(self):
        with self._lock:
            sent = self._clock.steady()
            if not self._may('queue'):
                return
            self._turns += 1
            turn = self._turns
        answer = self._call('GET', '/queue', '', 200, 'queue')
        with self._lock:
            if turn < self._jobs['newest']:
                return
            view = self._view({'jobs': answer['jobs'], 'as_of': answer['as_of']}, answer, sent, lambda: self._jobs['view'])
            self._jobs = {'newest': turn, 'again': self._pace(answer['ask_again_seconds']), 'view': view}

    def jobs(self):
        return self._jobs and self._jobs['view']

    # ---- Who is at the station ----

    def _person(self):
        person = self._kept['person']
        return person if person and ms(person['ends_at']) > self.now() else None

    def sign_in(self):
        answer = self._call('POST', '/sign-ins', '{}', 201, 'sign_in')
        again = max(1, answer['ask_again_seconds'])
        with self._lock:
            self._signing = {**{k: answer[k] for k in ('id', 'url', 'check', 'expires_at')}, 'again': again}
            self._tasks['sign_in'].due = self._clock.steady() + again * 1000
        self._tell()
        return {'url': answer['url'], 'check': answer['check'], 'expires_at': answer['expires_at']}

    def check_sign_in(self):
        mine = self._signing
        if not mine:
            return self._person()
        answer = self._call('GET', '/sign-ins/' + quote(mine['id'], safe=''), '', 200, 'sign_in_state')
        if answer['state'] == 'signed_in' and not answer['person']:
            raise no_answer('The server signed in nobody.')
        with self._lock:
            if self._signing is not mine or answer['state'] == 'waiting':
                return self._person()
            if answer['state'] == 'signed_in':
                self._keep(person=answer['person'], sign_outs=self._leaving(answer['person']['session']))
            self._signing = None
        self._tell()
        return self._person()

    def _leaving(self, following):
        """The sessions the server has still to hear are over."""
        before, person = self._kept['sign_outs'], self._kept['person']
        return [*before, person['session']] if person and person['session'] != following else before

    def sign_out(self):
        with self._lock:
            self._signing = None
            self._keep(person=None, sign_outs=self._leaving(None))
        self._tell()
        self._tick()

    def _send_sign_out(self):
        session = self._kept['sign_outs'][0]
        try:
            self._call('POST', '/sign-outs', dump({'session': session}), 204, None)
        except StationError as e:
            if e.code != 'invalid':
                raise
        with self._lock:
            self._keep(sign_outs=[s for s in self._kept['sign_outs'] if s != session])

    # ---- Background work ----

    def start(self):
        with self._lock:
            if self._stopping or self._closed:
                return
            self._stopping = threading.Event()
            threading.Thread(target=self._work, args=(self._stopping,), daemon=True).start()

    def _work(self, stopping):
        while not stopping.is_set():
            self._tick()
            stopping.wait(.25)

    def stop(self):
        with self._lock:
            if self._stopping:
                self._stopping.set()
            self._stopping = None

    def _all_tasks(self):  # with the lock held
        return [*self._tasks.values(), *(about['task'] for about in self._shown.values())]

    def _tick(self):
        with self._lock:
            if not self._stopping:
                return
            for t in self._all_tasks():
                if not t.busy and t.wanted() and self._clock.steady() >= t.due:
                    t.busy += 1
                    threading.Thread(target=self._run, args=(t, True), daemon=True).start()
            # An answer that is no longer confirmed, or a session that ended, is a change the screen must hear of.
            jobs, person = self.jobs(), self._person()
            seeing = ([about['view'].confirmed for about in self._shown.values()], jobs and jobs.confirmed, person and person['session'])
            changed, self._seen = seeing != self._seen, seeing
        if changed:
            self._tell()

    def _run(self, t, counted=False):
        began = self._clock.steady()
        with self._lock:
            t.busy += not counted
            before = self._returns
        try:
            t.work()
            t.failed, t.lost, t.problem, t.due = 0, False, None, began + t.next() * 1000
        except Exception as e:
            wait = min(300, 5 * 2 ** min(t.failed, 9)) * (1 + random.random() / 5) if t.patient else t.next()
            t.failed += 1
            asked = getattr(e, 'retry_after', 0)
            with self._lock:
                t.lost = t.patient and getattr(e, 'code', '') == 'no_answer' and not asked
                t.due = 0 if t.lost and self._returns != before else self._clock.steady() + max(wait * 1000, asked)  # or it came back meanwhile
            t.problem = {'code': getattr(e, 'code', 'failed'), 'words': str(e)}
        with self._lock:
            t.busy -= 1
        if self._closed:
            return
        self._tell()
        if not t.failed:
            self._tick()

    # ---- What the program can read ----

    def state(self):
        """Everything about the station but the answers on its screen."""
        with self._lock:
            kept, signing, waiting = self._kept, self._signing, len(self._waiting())
            return {
                'state': kept['state'], 'server': self._base, 'fingerprint': fingerprint(self._key_id), 'station': kept['station'],
                'place': kept['place'], 'offers': kept['offers'], 'time_known': bool(self._time), 'person': self._person(),
                'sign_in': signing and {'url': signing['url'], 'check': signing['check'], 'expires_at': signing['expires_at']},
                'waiting': waiting, 'refused': len(self._records) - waiting, 'sent': len(self._sent), 'full': waiting >= MOST_WAITING,
                'problem': next((t.problem for t in self._all_tasks() if t.problem), None),
            }

    def waiting(self):
        with self._lock:
            return [json.loads(r['text']) for r in self._waiting()]

    def refused(self):
        with self._lock:
            return [{'event': json.loads(r['text']), **r['refused']} for r in self._records if r['refused']]

    def changed(self, fn):
        self._listeners.append(fn)
        return lambda: self._listeners.remove(fn) if fn in self._listeners else None

    def close(self):
        self.stop()
        with self._lock:
            if not self._closed:
                self._closed = True
                self._store.close()


# ---- The store ----

class folder_store:
    """A folder with key.pem, which only its user can read, and station.db. SQLite's own lock on that file
    keeps a second program out, and the system releases it however the first one ends.

    open() takes the lock and returns key, state and records. write() replaces records by number and
    drops numbers, all of it or nothing."""

    def __init__(self, folder):
        self._folder = Path(folder)
        self._db = None

    def open(self):
        self._folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        # mkdir(exist_ok=True) does not secure a folder that already exists.
        if os.name == 'posix':
            info = self._folder.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
                raise StationError('unsafe_store', 'Use a private station folder owned by this user (mode 0700).')
            for name in ('key.pem', 'station.db', 'station.db-journal', 'station.db-wal', 'station.db-shm'):
                path = self._folder / name
                try:
                    info = path.lstat()
                except FileNotFoundError:
                    continue
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid():
                    raise StationError('unsafe_store', 'Use regular station files owned by this user, without links.')
                if name == 'key.pem' and info.st_mode & 0o077:
                    raise StationError('unsafe_store', 'The station key must be private (mode 0600).')
            # SQLite otherwise inherits the caller's umask. Narrow older databases in this private folder.
            fd = os.open(self._folder / 'station.db', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
            try:
                os.fchmod(fd, 0o600)
            finally:
                os.close(fd)
        self._db = sqlite3.connect(self._folder / 'station.db', timeout=0, isolation_level=None, check_same_thread=False)
        try:
            self._db.execute('PRAGMA locking_mode = EXCLUSIVE')
            self._db.execute('PRAGMA synchronous = FULL')
            self._db.execute('BEGIN EXCLUSIVE')
            self._db.execute('CREATE TABLE IF NOT EXISTS station (one INTEGER PRIMARY KEY, state TEXT NOT NULL)')
            self._db.execute('CREATE TABLE IF NOT EXISTS events (number INTEGER PRIMARY KEY, text TEXT NOT NULL, refused TEXT, sent REAL)')
            self._db.execute('COMMIT')
            key = self._load_key()
            state = self._db.execute('SELECT state FROM station').fetchone()
            records = [{'number': n, 'text': t, 'refused': r and json.loads(r), 'sent': s}
                       for n, t, r, s in self._db.execute('SELECT number, text, refused, sent FROM events ORDER BY number')]
            return key, state and json.loads(state[0]), records
        except Exception as e:
            self.close()
            if isinstance(e, sqlite3.OperationalError) and e.sqlite_errorcode == sqlite3.SQLITE_BUSY:
                raise StationError('store_held', 'This station is already open in another program.') from e
            raise

    def _load_key(self):
        where = self._folder / 'key.pem'
        if not where.exists():
            try:
                key = Ed25519PrivateKey.generate()
            except UnsupportedAlgorithm as e:
                raise StationError('unsupported', 'This station needs Ed25519 keys and this computer cannot make them.') from e
            written = where.with_suffix('.tmp')
            written.unlink(missing_ok=True)
            with os.fdopen(os.open(written, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as f:
                f.write(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
                f.flush()
                os.fsync(f.fileno())
            written.replace(where)
            folder = os.open(self._folder, os.O_RDONLY)
            os.fsync(folder)
            os.close(folder)
        return serialization.load_pem_private_key(where.read_bytes(), None)

    def write(self, state=None, put=(), drop=()):
        self._db.execute('BEGIN')
        try:
            if state:
                self._db.execute('REPLACE INTO station VALUES (1, ?)', [json.dumps(state)])
            self._db.executemany('REPLACE INTO events VALUES (?, ?, ?, ?)',
                                 [(r['number'], r['text'], r['refused'] and json.dumps(r['refused']), r['sent']) for r in put])
            self._db.executemany('DELETE FROM events WHERE number = ?', [(n,) for n in drop])
            self._db.execute('COMMIT')
        except BaseException:
            self._db.rollback()
            raise

    def close(self):
        if self._db:
            self._db.close()
        self._db = None

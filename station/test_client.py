"""Tests of client.py: python station/test_client.py

test-client.cjs has the same tests under the same names, but for what only a browser needs.
"""
import base64
import contextlib
import json
import os
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import client
from client import StationError
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

TAG = {'kind': 'tag', 'value': '01020306'}
OTHER = {'kind': 'tag', 'value': '01020307'}
ABOUT = {'name': 'Clipboard dock', 'kind': 'clipboard-dock', 'software': 'tests'}
JOB = {'kind': 'typed', 'value': '14285'}
WORK = '01JZ0000000000000000000000'
VECTORS = json.loads((HERE / 'vectors.json').read_text())
LOST = object()


def child(folder, server, what):
    """Run as a child process, this file is a station that gets killed."""
    station = client.open(server, client.folder_store(folder), **ABOUT)
    if what == 'record':
        for i in range(3):
            station.record('job.presented', code=TAG, bay=i + 1)
    if what == 'send':
        station.start()
    print('ready', flush=True)
    while True:
        time.sleep(1)


class Clocks:
    """Time under the test's control. go() is time going by; jump() is somebody changing the clock."""

    def __init__(self):
        self.passed = self.jumped = 0

    def wall(self):
        return time.time() * 1000 + self.passed + self.jumped

    def steady(self):
        return time.monotonic() * 1000 + self.passed

    def go(self, seconds):
        self.passed += seconds * 1000

    def jump(self, seconds):
        self.jumped += seconds * 1000

    def server(self):
        return time.time() * 1000 + self.passed


class Server:
    """Its answers can be replaced by each test: on['GET /me'] = lambda body, call: (status, body, headers).
    LOST in place of an answer closes the connection after the handler has done its work."""

    def __init__(self):
        self.calls, self.held, self.on, self.clock = [], {}, {}, Clocks()
        self.state, self.again, self.shift, self.fingerprint = 'active', None, 0, None
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def answer(self):
                text = self.rfile.read(int(self.headers.get('Content-Length', 0))).decode()
                call = {'what': f'{self.command} {self.path.split("/api/stations/v1")[1]}', 'url': self.path, 'text': text,
                        'headers': self.headers, 'at': outer.clock.steady()}
                outer.calls.append(call)
                outer.fingerprint = ' '.join(re.findall('.{4}', self.headers['OF-Station-Key']))
                done = (outer.on.get(call['what']) or outer.standard[call['what']])(json.loads(text) if text else None, call)
                if done is LOST:
                    self.close_connection = True
                    return
                status, body, *headers = done
                body = (body if isinstance(body, str) else json.dumps(body)).encode()
                try:
                    self.send_response(status)
                    for name, value in (headers[0] if headers else {}).items():
                        self.send_header(name, value)
                    if status != 204:
                        self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    if status != 204:
                        self.wfile.write(body)
                except OSError:
                    pass  # the station was killed or gave up

            do_GET = do_POST = answer

            def log_message(self, *_):
                pass

        self.standard = {
            'POST /enrol': self.enrol, 'GET /me': lambda b, c: self.me(), 'POST /events': lambda b, c: self.take(b),
            'POST /status': lambda b, c: self.ready(),
            'GET /queue': lambda b, c: (200, {'jobs': [{'label': 'Job 14284', 'answer': 'ready', 'words': 'Cut next'}], 'as_of': self.time(),
                                              'valid_until': self.time(20), 'ask_again_seconds': 5}),
            'POST /tags': lambda b, c: self.ready(job={'label': 'Job 14285', 'lines': []}),
            'POST /sign-ins': lambda b, c: (201, {'id': 'in1', 'url': 'http://localhost/sign-in/in1', 'check': '47', 'expires_at': self.time(300), 'ask_again_seconds': 2}),
            'GET /sign-ins/in1': lambda b, c: self.signed_in(),
            'POST /sign-outs': lambda b, c: (204, ''),
        }
        self.web = ThreadingHTTPServer(('localhost', 0), Handler)
        self.web.daemon_threads = True
        self.url = f'http://localhost:{self.web.server_port}'
        threading.Thread(target=self.web.serve_forever, args=(.02,), daemon=True).start()

    def close(self):
        self.web.shutdown()
        self.web.server_close()

    def time(self, seconds=0):
        return client.iso(self.clock.server() + (self.shift + seconds) * 1000)

    def error(self, status, code, headers=None):
        return status, {'error': {'code': code, 'words': 'Words for ' + code, 'server_time': self.time()}}, headers or {}

    def enrol(self, body, call):
        self.state = 'waiting'
        return 202, {'state': 'waiting', 'fingerprint': self.fingerprint, 'station': {'id': 'st1', 'name': 'x'}}

    def me(self):
        return 200, {'state': self.state, 'station': {'id': 'st1', 'name': 'x'}, 'place': {'site': 'Unit 4', 'bench': 'CUT-01'},
                     'heartbeat_seconds': 30, 'offers': ['status', 'queue', 'tags', 'sign_in'], 'send_again_after': self.again, 'server_time': self.time()}

    def ready(self, answer='ready', seconds=20, **more):
        return 200, {'id': f'a{len(self.calls)}', 'answer': answer, 'words': 'Words for ' + answer, 'job': {'label': 'Job 14284', 'lines': ['4 × 650 mm']},
                     'as_of': self.time(), 'valid_until': self.time(seconds), 'ask_again_seconds': 5, **more}

    def signed_in(self):
        return 200, {'state': 'signed_in', 'person': {'name': 'OP-01', 'session': 'ses1', 'ends_at': self.time(3600)}}

    def take(self, body):
        results = []
        for e in body['events']:
            before = self.held.setdefault(e['id'], None)
            if before not in (None, e):
                results.append({'id': e['id'], 'result': 'refused', 'code': 'event_id_reused', 'words': 'Other content'})
                continue
            self.held[e['id']] = e
            results.append({'id': e['id'], 'result': 'already_held' if before else 'accepted', 'code': None, 'words': None})
        return 200, {'server_time': self.time(), 'results': results}

    def events(self):
        return list(self.held.values())

    def sent(self, what):
        return [c for c in self.calls if c['what'] == what]


class Memory:
    """A store in memory, so a test can fill it or make it fail."""

    def __init__(self, records=()):
        self.records, self.dropped, self.fail = list(records), [], False

    def open(self):
        return Ed25519PrivateKey.generate(), None, self.records

    def write(self, drop=(), **_):
        if self.fail:
            raise OSError('The disk is full')
        self.dropped += drop

    def close(self):
        pass


def until(what, words='it never happened'):
    for _ in range(500):
        if what():
            return
        time.sleep(.01)
    raise AssertionError(words)


def settle(seconds=.7):
    time.sleep(seconds)


def later(fn):
    thread = threading.Thread(target=fn, daemon=True)
    thread.start()
    return thread


class Tests(unittest.TestCase):
    def setUp(self):
        self.s = Server()
        self.addCleanup(self.s.close)

    def folder(self):
        made = tempfile.mkdtemp(prefix='of-')
        self.addCleanup(shutil.rmtree, made, True)
        return made

    def open(self, store=None, enrolled=True):
        station = client.open(self.s.url, store or client.folder_store(self.folder()), **ABOUT, clock=self.s.clock)
        self.addCleanup(station.close)
        if enrolled:
            station.enrol('0123-4567-89AB')
            self.s.state = 'active'
            station.me()
        return station

    def enrolled(self):
        where = self.folder()
        self.open(client.folder_store(where)).close()
        return where

    def sign_in(self, station):
        station.sign_in()
        station.check_sign_in()

    def refuses(self, expected, fn, /, *args, **more):
        with self.assertRaises(StationError) as caught:
            fn(*args, **more)
        self.assertEqual(caught.exception.code, expected, str(caught.exception))

    def run_child(self, *args):
        p = subprocess.Popen([sys.executable, __file__, 'child', *args], stdout=subprocess.PIPE)
        self.addCleanup(lambda: (p.kill(), p.wait(), p.stdout.close()))
        return p

    def kill(self, p):
        p.send_signal(signal.SIGKILL)
        p.wait()

    def test_the_signatures_client_cjs_made_are_the_ones_this_client_makes(self):
        checked = 0
        for v in VECTORS['signed']:
            if v['made_by'] == 'client.cjs':
                key = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(VECTORS['test_keys'][v['key']]['seed']))
                asked = {'method': v['method'], 'path': v['path'], 'timestamp': v['timestamp'], 'nonce': v['nonce'], 'body': v['body'].encode()}
                self.assertEqual(client.signed_text(key_id=client.key_id(client.raw_public(key)), **asked), v['text'], v['name'])
                self.assertEqual(client.sign(key, **asked), v['headers'], v['name'])
                checked += 1
        self.assertGreaterEqual(checked, 3)

    def test_every_signed_case_verifies_and_every_refused_case_does_not(self):
        def verifies(v):
            h, key = v['headers'], base64.b64decode(VECTORS['test_keys'][v['key']]['public_key'])
            text = client.signed_text(v['method'], v['path'], h['OF-Station-Key'], h['OF-Station-Timestamp'], h['OF-Station-Nonce'], v['body'].encode())
            try:
                signature = base64.b64decode(h['OF-Station-Signature'], validate=True)
                Ed25519PublicKey.from_public_bytes(key).verify(signature, text.encode())
                return base64.b64encode(signature).decode() == h['OF-Station-Signature']
            except (ValueError, InvalidSignature):
                return False
        for v in VECTORS['signed']:
            self.assertTrue(verifies(v), v['name'])
        for v in VECTORS['refused']:
            self.assertFalse(verifies(v), v['name'])

    def test_addresses(self):
        for given, base in VECTORS['addresses']['accepted']:
            self.assertEqual(client.address(given), base)
        for given in VECTORS['addresses']['refused'] + ['https://factory.example:99999', 'https://fac tory.example', 'http://localhost\\@factory.example']:
            with self.subTest(given):
                self.refuses('address', client.address, given)

    def test_a_server_address_with_a_path_is_called_and_signed_under_that_path(self):
        station = client.open(self.s.url + '/works/', client.folder_store(self.folder()), **ABOUT, clock=self.s.clock)
        self.addCleanup(station.close)
        station.enrol('0123456789AB')
        call = self.s.calls[0]
        self.assertEqual(call['url'], '/works/api/stations/v1/enrol')
        h = call['headers']
        text = client.signed_text('POST', call['url'], h['OF-Station-Key'], h['OF-Station-Timestamp'], h['OF-Station-Nonce'], call['text'].encode())
        key = Ed25519PublicKey.from_public_bytes(base64.b64decode(json.loads(call['text'])['public_key']))
        key.verify(base64.b64decode(h['OF-Station-Signature']), text.encode())

    def test_enrolment_sends_the_code_without_its_dashes_and_offers_the_key(self):
        s, station = self.s, self.open(enrolled=False)
        self.assertEqual(station.state()['state'], 'new')
        self.refuses('invalid', station.enrol, '0123-4567')
        state = station.enrol('o123-4567-89ab')
        body = json.loads(s.calls[0]['text'])
        self.assertEqual(body['code'], '0123456789AB')
        self.assertEqual(set(body), {'protocol', 'code', 'public_key', 'name', 'kind', 'software'})
        self.assertEqual(state['state'], 'waiting')
        self.assertRegex(state['fingerprint'], r'^[0-9a-f]{4}( [0-9a-f]{4}){3}$')
        s.on['POST /enrol'] = lambda b, c: s.error(422, 'code_not_accepted')
        s.on['GET /me'] = lambda b, c: s.error(401, 'unauthenticated')
        self.refuses('code_not_accepted', station.enrol, '0123-4567-89AB')

    def test_an_enrolment_whose_answer_is_lost_is_found_again_though_its_code_is_used(self):
        s, station = self.s, self.open(enrolled=False)

        def take(b, c):
            s.state = 'waiting'
            s.on['POST /enrol'] = lambda b, c: s.error(422, 'code_not_accepted')
            return LOST
        s.on['POST /enrol'] = take
        s.on['GET /me'] = lambda b, c: (s.on.pop('GET /me'), LOST)[1]
        self.refuses('no_answer', station.enrol, '0123-4567-89AB')
        self.assertEqual(station.enrol('0123-4567-89AB')['state'], 'waiting')

    def test_a_call_whose_nonce_the_server_has_seen_is_signed_again_once(self):
        s, station = self.s, self.open(enrolled=False)

        def take(b, c):
            s.state = 'waiting'
            s.on['POST /enrol'] = lambda b, c: s.error(422, 'code_not_accepted')
            return s.error(401, 'nonce_used')
        s.on['POST /enrol'] = take
        self.assertEqual(station.enrol('0123-4567-89AB')['state'], 'waiting')
        first, second = s.sent('POST /enrol')
        self.assertNotEqual(first['headers']['OF-Station-Nonce'], second['headers']['OF-Station-Nonce'])
        s.on['GET /me'] = lambda b, c: s.error(401, 'nonce_used')
        self.refuses('nonce_used', station.me)
        self.assertEqual(len(s.sent('GET /me')), 3)

    @unittest.skipUnless(os.name == 'posix', 'POSIX permissions')
    def test_store_permissions(self):
        where = Path(self.folder())
        where.chmod(0o755)
        self.refuses('unsafe_store', client.folder_store(where).open)
        self.assertFalse((where / 'station.db').exists())
        where.chmod(0o700)
        self.open(client.folder_store(where)).close()
        self.assertEqual((where / 'station.db').stat().st_mode & 0o777, 0o600)
        (where / 'key.pem').chmod(0o644)
        self.refuses('unsafe_store', client.folder_store(where).open)
        (where / 'key.pem').chmod(0o600)
        (where / 'station.db').chmod(0o644)
        self.open(client.folder_store(where), enrolled=False).close()
        self.assertEqual((where / 'station.db').stat().st_mode & 0o777, 0o600)
        link = Path(self.folder()) / 'linked'
        link.symlink_to(where)
        self.refuses('unsafe_store', client.folder_store(link).open)

    def test_the_key_file_is_readable_only_by_its_user_and_the_store_opens_again_as_it_was(self):
        where = self.folder()
        station = self.open(client.folder_store(where))
        self.assertEqual(os.stat(Path(where) / 'key.pem').st_mode & 0o777, 0o600)
        before = station.state()['fingerprint']
        station.close()
        again = self.open(client.folder_store(where), enrolled=False)
        self.assertEqual(again.state()['fingerprint'], before)
        self.assertEqual(again.state()['state'], 'active')
        self.assertEqual(again.state()['place']['bench'], 'CUT-01')
        again.close()
        self.refuses('other_server', client.open, 'https://other.example', client.folder_store(where), **ABOUT)
        (Path(where) / 'key.pem').unlink()
        self.refuses('other_server', client.open, self.s.url, client.folder_store(where), **ABOUT)

    def test_an_event_has_every_field_of_the_format(self):
        station = self.open()
        self.sign_in(station)
        station.ask(TAG, 2)
        started = station.record('work.started', code=TAG, bay=2)
        self.assertEqual(set(started), {'id', 'number', 'at', 'time_known', 'type', 'code', 'bay', 'person', 'work', 'told', 'data'})
        self.assertEqual(started['person'], 'ses1')
        self.assertEqual(started['told'], {'answer': 'ready', 'confirmed': True})
        problem = station.record('work.problem', code=TAG, work=started['work'], data={'words': 'Säge stumpf'})
        self.assertEqual(problem['work'], started['work'])
        weight = station.record('weight.read', data={'net_g': 1120, 'gross_g': 1760, 'tare_g': 640})
        self.assertEqual([started['number'], problem['number'], weight['number']], [1, 2, 3])
        checker = subprocess.run(['node', '-e', 'const {valid}=require(process.argv[1]);console.log(JSON.stringify(valid("events-request",JSON.parse(process.argv[2]))))',
                                  str(HERE / 'valid.cjs'), json.dumps({'events': [started, problem, weight]})], capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(checker.stdout), [])

    def test_an_event_that_the_format_does_not_allow_is_refused_before_it_gets_a_number(self):
        station = self.open()
        self.refuses('invalid', station.record, 'job.removed', code=TAG)
        self.refuses('invalid', station.record, 'job.presented')
        self.refuses('invalid', station.record, 'job.presented', code={'kind': 'tag', 'value': '0102030a'})
        self.refuses('invalid', station.record, 'job.presented', code=TAG, bay=True)
        self.refuses('invalid', station.record, 'weight.read', data={'net_g': 1})
        self.refuses('invalid', station.record, 'station.fault', data={'words': 'x' * 70000})
        self.refuses('invalid', station.record, 'station.fault', data={'words': '\ud800'})
        self.refuses('person_needed', station.record, 'work.finished', work=WORK)
        self.sign_in(station)
        self.refuses('invalid', station.record, 'work.finished')
        self.refuses('invalid', station.record, 'work.problem', work=WORK, data={'words': 'ä' * 201})
        self.assertEqual(station.record('job.presented', code=TAG)['number'], 1)

    def test_work_starts_without_a_confirmed_status_only_by_a_choice_that_says_so(self):
        s, station = self.s, self.open()
        self.sign_in(station)
        s.on['POST /status'] = lambda b, c: LOST
        station.ask(TAG)
        self.refuses('not_confirmed', station.record, 'work.started', code=TAG)
        self.assertIsNone(station.record('work.started', code=TAG, unconfirmed=True)['told'])
        del s.on['POST /status']
        station.ask(TAG)
        self.refuses('not_confirmed', station.record, 'work.started', code=OTHER)
        s.clock.go(21)
        late = station.record('work.started', code=TAG, unconfirmed=True)
        self.assertEqual(late['told'], {'answer': 'ready', 'confirmed': False})

    def test_what_a_station_showed_about_one_code_is_not_told_about_another(self):
        station = self.open()
        station.ask(TAG)
        self.assertIsNone(station.record('job.presented', code=OTHER)['told'])
        self.assertEqual(station.record('job.presented', code=TAG)['told']['answer'], 'ready')

    def test_an_answer_to_events_lost_after_the_server_took_the_batch(self):
        s, station = self.s, self.open()
        for i in range(3):
            station.record('job.presented', code=TAG, bay=i + 1)

        def lose(body, call):
            s.take(body)
            del s.on['POST /events']
            return LOST
        s.on['POST /events'] = lose
        station.start()
        until(lambda: len(s.sent('POST /events')) == 1)
        settle()
        self.assertEqual(station.state()['waiting'], 3)
        s.clock.go(6.1)
        until(lambda: station.state()['waiting'] == 0)
        first, second = s.sent('POST /events')
        self.assertEqual(first['text'], second['text'])
        self.assertNotEqual(first['headers']['OF-Station-Nonce'], second['headers']['OF-Station-Nonce'])
        self.assertEqual([e['number'] for e in s.events()], [1, 2, 3])
        self.assertEqual(station.refused(), [])

    def test_killed_between_recording_and_sending(self):
        s, where = self.s, self.enrolled()
        p = self.run_child(where, s.url, 'record')
        p.stdout.readline()
        self.kill(p)
        station = self.open(client.folder_store(where), enrolled=False)
        self.assertEqual(station.state()['waiting'], 3)
        self.assertEqual(station.record('job.presented', code=TAG)['number'], 4)
        station.start()
        until(lambda: len(s.held) == 4)
        self.assertEqual([e['number'] for e in s.events()], [1, 2, 3, 4])

    def test_killed_between_sending_and_hearing_back(self):
        s, where = self.s, self.folder()
        before = self.open(client.folder_store(where))
        for _ in range(2):
            before.record('job.presented', code=TAG)
        before.close()
        killed = threading.Event()
        s.on['POST /events'] = lambda b, c: (s.take(b), killed.wait(20), LOST)[2]
        p = self.run_child(where, s.url, 'send')
        until(lambda: len(s.held) == 2)
        self.kill(p)
        killed.set()
        del s.on['POST /events']
        station = self.open(client.folder_store(where), enrolled=False)
        station.start()
        until(lambda: station.state()['waiting'] == 0)
        first, second = s.sent('POST /events')
        self.assertEqual(first['text'], second['text'])
        self.assertEqual(station.refused(), [])
        station.close()
        again = self.open(client.folder_store(where), enrolled=False)
        self.assertEqual(again.record('job.presented', code=TAG)['number'], 3)

    def test_events_recorded_at_once_and_one_the_store_could_not_keep(self):
        store = Memory()
        station, numbers = self.open(store), []
        threads = [later(lambda: numbers.append(station.record('job.presented', code=TAG)['number'])) for _ in range(20)]
        for t in threads:
            t.join()
        self.assertEqual(sorted(numbers), list(range(1, 21)))
        store.fail = True
        with self.assertRaisesRegex(OSError, 'disk is full'):
            station.record('job.presented', code=TAG)
        store.fail = False
        self.assertEqual(station.record('job.presented', code=TAG)['number'], 21)
        self.assertEqual(station.state()['waiting'], 21)

    def test_the_time_learned_later_in_the_same_run_corrects_an_event_recorded_before_it(self):
        s, where = self.s, self.enrolled()
        s.clock.jump(-86400)
        s.on['GET /me'] = lambda b, c: LOST
        station = self.open(client.folder_store(where), enrolled=False)
        happened = s.clock.server()
        self.assertIs(station.record('job.presented', code=TAG)['time_known'], False)
        s.clock.go(600)
        s.clock.jump(86400)
        del s.on['GET /me']
        station.me()
        corrected, = station.waiting()
        self.assertIs(corrected['time_known'], True)
        self.assertLess(abs(client.ms(corrected['at']) - happened), 2000)
        station.close()
        self.assertEqual(self.open(client.folder_store(where), enrolled=False).waiting(), [corrected])

    def test_the_time_learned_only_in_a_later_run_leaves_the_event_as_it_was(self):
        s, where = self.s, self.enrolled()
        s.clock.jump(-86400)
        station = self.open(client.folder_store(where), enrolled=False)
        event = station.record('job.presented', code=TAG)
        station.close()
        again = self.open(client.folder_store(where), enrolled=False)
        again.start()
        until(lambda: len(s.held) == 1)
        self.assertEqual(s.events(), [event])
        self.assertIs(event['time_known'], False)

    def test_an_event_keeps_the_content_it_was_first_sent_with(self):
        s, station = self.s, self.open()
        event = station.record('job.presented', code=TAG)
        s.on['POST /events'] = lambda b, c: s.error(503, 'unavailable')
        station.start()
        until(lambda: len(s.sent('POST /events')) == 1)
        s.shift = 200
        station.me()
        del s.on['POST /events']
        s.clock.go(6.1)
        until(lambda: len(s.held) == 1)
        self.assertEqual(s.events(), [event])

    def test_a_clock_more_than_five_minutes_wrong_is_corrected_once_and_only_once(self):
        s, station = self.s, self.open(enrolled=False)
        s.clock.jump(-900)

        def enrol(body, call):
            skewed = abs(int(call['headers']['OF-Station-Timestamp']) * 1000 - s.clock.server()) > 300000
            return s.error(401, 'clock_skew') if skewed else s.enrol(body, call)
        s.on['POST /enrol'] = enrol
        station.enrol('0123456789AB')
        self.assertEqual(len(s.sent('POST /enrol')), 2)
        station.me()
        self.assertLess(abs(int(s.calls[-1]['headers']['OF-Station-Timestamp']) * 1000 - s.clock.server()), 3000)
        s.on['GET /me'] = lambda b, c: s.error(401, 'clock_skew')
        self.refuses('clock_skew', station.me)
        self.assertEqual(len(s.sent('GET /me')), 3)

    def test_now_is_the_servers_time_once_the_station_has_heard_it_whatever_the_computers_clock_does(self):
        s, station = self.s, self.open(enrolled=False)
        s.shift = 420
        self.assertIs(station.state()['time_known'], False)
        self.assertLess(abs(station.now() - s.clock.wall()), 1000, "the computer's own until then")
        station.enrol('0123-4567-89AB')
        station.me()
        self.assertIs(station.state()['time_known'], True)
        for jump in (0, -7200):
            s.clock.jump(jump)
            s.clock.go(5)
            self.assertLess(abs(station.now() - client.ms(s.time())), 1000, jump)

    def test_a_ulid_sorts_by_its_time_and_work_can_be_given_one_before_it_starts(self):
        station = self.open()
        work = client.ulid(station.now())
        self.assertRegex(work, '^[0-7][0-9A-HJKMNP-TV-Z]{25}$')
        self.assertEqual(client.ulid(client.ms('2027-01-12T09:14:05.482Z'))[:10], '01MC4JT49A')
        self.assertLess(client.ulid(1000), client.ulid(2000))
        self.assertNotEqual(client.ulid(1000), client.ulid(1000))
        self.sign_in(station)
        self.assertEqual(station.record('work.started', code=TAG, work=work, unconfirmed=True)['work'], work)

    def test_a_clock_put_back_or_forward_does_not_move_an_event(self):
        s, station = self.s, self.open()
        for jump in (-7200, 14400):
            s.clock.jump(jump)
            event = station.record('job.presented', code=TAG)
            self.assertLess(abs(client.ms(event['at']) - s.clock.server()), 2000)
            self.assertIs(event['time_known'], True)

    def test_confirmed_is_worked_out_when_it_is_read_on_time_that_passes(self):
        s, station = self.s, self.open()
        answer = station.ask(TAG)
        self.assertIs(answer.confirmed, True)
        for jump in (-3600, 7200):
            s.clock.jump(jump)
            self.assertIs(answer.confirmed, True)
        s.clock.go(19)
        self.assertIs(answer.confirmed, True)
        s.clock.go(1.5)
        self.assertIs(answer.confirmed, False)
        self.assertEqual(answer.answer, 'ready')
        self.assertIs(station.answer().confirmed, False)
        self.assertIn("'confirmed': False", repr(answer))

    def test_an_answer_is_never_good_for_longer_than_60_seconds_nor_past_its_own_end(self):
        s, station = self.s, self.open()
        s.on['POST /status'] = lambda b, c: s.ready('ready', 3600)
        long = station.ask(TAG)
        s.clock.go(59)
        self.assertIs(long.confirmed, True)
        s.clock.go(1.5)
        self.assertIs(long.confirmed, False)
        s.on['POST /status'] = lambda b, c: s.ready('ready', 5, as_of=s.time(-50))
        old = station.ask(TAG)
        self.assertIs(old.confirmed, True)
        s.clock.go(6)
        self.assertIs(old.confirmed, False)

    def hold_back(self):
        """Status answers that wait: returns a list of functions, each giving one answer."""
        release = []

        def wait(body, call):
            given, done = [], threading.Event()
            release.append(lambda answer: (given.append(answer), done.set()))
            done.wait(5)
            return given[0]
        self.s.on['POST /status'] = wait
        return release

    def test_a_status_answer_that_arrives_after_a_newer_one_never_replaces_it(self):
        s, station = self.s, self.open()
        release = self.hold_back()
        first = later(lambda: station.ask(TAG))
        until(lambda: len(release) == 1)
        second = later(lambda: station.ask(TAG))
        until(lambda: len(release) == 2)
        release[1](s.ready('held'))
        second.join()
        release[0](s.ready('ready'))
        first.join()
        self.assertEqual(station.answer().answer, 'held')

    def test_a_status_answer_that_arrives_after_another_code_was_presented_is_dropped(self):
        s, station = self.s, self.open()
        release = self.hold_back()
        first = later(lambda: station.ask(TAG))
        until(lambda: len(release) == 1)
        second = later(lambda: station.ask(OTHER))
        until(lambda: len(release) == 2)
        release[0](s.ready('ready'))
        first.join()
        self.assertIsNone(station.answer().answer)
        self.assertIs(station.answer().confirmed, False)
        self.assertEqual(station.answer().code, OTHER)
        release[1](s.ready('held'))
        second.join()
        self.assertEqual(station.answer().answer, 'held')
        station.clear()
        self.assertIsNone(station.answer())

    def test_an_old_answer_is_not_confirmed_once_a_newer_one_replaced_it(self):
        s, station = self.s, self.open()
        old = station.ask(TAG)
        s.on['POST /status'] = lambda b, c: s.ready('held')
        station.ask(TAG)
        self.assertIs(old.confirmed, False)
        self.assertIs(station.answer().confirmed, True)

    def dock(self):
        """One answer for each bay: s.told[value] is what the server says about a code."""
        s, station = self.s, self.open()
        s.told = {TAG['value']: {'answer': 'ready'}, OTHER['value']: {'answer': 'held'}}
        s.on['POST /status'] = lambda b, c: s.ready(**s.told[b['code']['value']])
        s.asked = lambda bay: len([c for c in s.sent('POST /status') if json.loads(c['text'])['bay'] == bay])
        return s, station

    def test_each_bay_has_its_own_answer_and_a_code_presented_at_one_touches_no_other(self):
        s, station = self.dock()
        one, two = station.ask(TAG, 1), station.ask(OTHER, 2)
        self.assertEqual((one.answer, one.confirmed, one.bay), ('ready', True, 1))
        self.assertEqual((two.answer, two.confirmed, two.bay), ('held', True, 2))
        self.assertIs(station.answer(1), one)
        self.assertIs(station.answer(2), two)
        self.assertIsNone(station.answer())
        s.on['POST /status'] = lambda b, c: LOST
        self.assertIsNone(station.ask(OTHER, 1).answer)
        self.assertIs(one.confirmed, False)
        self.assertIs(station.answer(2), two)
        self.assertIs(two.confirmed, True)
        station.clear(1)
        self.assertIsNone(station.answer(1))
        self.assertIs(station.answer(2), two)
        station.clear()
        self.assertIs(station.answer(2), two)

    def test_a_screen_that_clears_a_bay_as_soon_as_it_changes_breaks_nothing(self):
        _, station = self.dock()

        def clear():
            forget()
            station.clear(1)
        forget = station.changed(clear)
        self.assertIsNone(station.ask(TAG, 1))

    def test_an_answer_that_comes_late_goes_to_its_own_bay(self):
        s, station = self.s, self.open()
        release = self.hold_back()
        first = later(lambda: station.ask(TAG, 1))
        until(lambda: len(release) == 1)
        second = later(lambda: station.ask(OTHER, 2))
        until(lambda: len(release) == 2)
        release[1](s.ready('held'))
        second.join()
        self.assertEqual(station.answer(2).answer, 'held')
        release[0](s.ready('ready'))
        first.join()
        self.assertEqual((station.answer(1).answer, station.answer(1).confirmed), ('ready', True))
        self.assertEqual((station.answer(2).answer, station.answer(2).confirmed), ('held', True))

    def test_each_bay_is_asked_about_again_at_its_own_pace(self):
        s, station = self.dock()
        s.told[TAG['value']] = {'answer': 'ready', 'seconds': 60, 'ask_again_seconds': 5}
        s.told[OTHER['value']] = {'answer': 'held', 'seconds': 60, 'ask_again_seconds': 30}
        station.start()
        station.ask(TAG, 1)
        station.ask(OTHER, 2)
        s.told[TAG['value']]['answer'] = 'held'
        s.clock.go(6)
        until(lambda: station.answer(1).answer == 'held')
        self.assertEqual((s.asked(1), s.asked(2)), (2, 1))
        s.told[OTHER['value']]['answer'] = 'ready'
        s.clock.go(25)
        until(lambda: station.answer(2).answer == 'ready')
        until(lambda: s.asked(1) == 3)
        station.clear(1)
        s.clock.go(31)
        until(lambda: s.asked(2) == 3)
        settle()
        self.assertEqual((s.asked(1), s.asked(2)), (3, 3))

    def test_the_screen_hears_when_the_answer_of_any_bay_is_no_longer_confirmed(self):
        s, station = self.dock()
        s.told[OTHER['value']]['seconds'] = 60
        heard = []
        station.changed(lambda: heard.append([a and a.confirmed for a in (station.answer(1), station.answer(2))]))
        station.start()
        station.ask(TAG, 1)
        station.ask(OTHER, 2)
        never = threading.Event()  # no answer yet, so only time has gone by
        self.addCleanup(never.set)
        s.on['POST /status'] = lambda b, c: (never.wait(20), LOST)[1]
        s.clock.go(21)
        until(lambda: heard[-1] == [False, True])

    def test_an_event_is_told_what_its_own_bay_was_showing(self):
        s, station = self.dock()
        self.sign_in(station)
        station.ask(TAG, 1)
        station.ask(OTHER, 2)

        def told(**about):
            return station.record('job.presented', **about)['told']
        self.assertEqual(told(code=TAG, bay=1), {'answer': 'ready', 'confirmed': True})
        self.assertEqual(told(code=OTHER, bay=2), {'answer': 'held', 'confirmed': True})
        self.assertIsNone(told(code=TAG, bay=2))
        self.assertIsNone(told(code=TAG))
        self.refuses('not_confirmed', station.record, 'work.started', code=TAG, bay=2)
        self.assertEqual(station.record('weight.read', bay=2, data={'net_g': 1, 'gross_g': 2, 'tare_g': 1})['told']['answer'], 'held')

    def test_200_with_something_that_is_not_the_format_is_no_answer_never_an_acceptance(self):
        s, station = self.s, self.open()
        page = '<!DOCTYPE html><title>Sign in</title>'
        id = station.record('job.presented', code=TAG)['id']

        def results(*list, **more):
            return 200, {'results': [*list], 'server_time': s.time(), **more}
        wrong = [
            (200, page, {'Content-Type': 'text/html'}), (200, ''), (200, 'null'), (200, []), (200, '[' * 60000), (200, '{"a":NaN}'), (204, ''),
            (302, page, {'Location': '/api/stations/v1/moved'}), results(),
            results({'id': 'other', 'result': 'accepted', 'code': None, 'words': None}),
            results({'id': id, 'result': 'fine', 'code': None, 'words': None}),
            results({'id': id, 'result': 'accepted'}),
            results({'id': id, 'result': 'accepted', 'code': None, 'words': None}, server_time=None),
        ]
        s.on['GET /moved'] = lambda b, c: results({'id': id, 'result': 'accepted', 'code': None, 'words': None})
        station.start()
        for answer in wrong:
            before = len(s.sent('POST /events'))
            s.on['POST /events'] = lambda b, c, answer=answer: answer
            until(lambda: s.clock.go(20) or len(s.sent('POST /events')) > before)
        station.stop()
        settle(.2)
        self.assertEqual(station.state()['waiting'], 1)
        self.assertEqual(station.state()['problem']['code'], 'no_answer')
        for answer in (wrong[0], wrong[3], s.ready('fine'), s.ready(job=5), s.ready(as_of='yesterday'), s.ready(ask_again_seconds=float('inf'))):
            s.on['POST /status'] = lambda b, c, answer=answer: answer
            shown = station.ask(TAG)
            self.assertEqual((shown.answer, shown.confirmed), (None, False))
        for answer in (wrong[0], (403, page)):
            s.on['GET /me'] = lambda b, c, answer=answer: answer
            self.refuses('no_answer', station.me)
        self.assertEqual(station.state()['state'], 'active')

    def test_one_event_refused_among_others_is_kept_where_a_person_can_see_it_and_not_sent_again(self):
        s, station = self.s, self.open()
        events = [station.record('job.presented', code=TAG, bay=i + 1) for i in range(3)]

        def take(body, call):
            answer = s.take(body)
            answer[1]['results'][1] = {'id': events[1]['id'], 'result': 'refused', 'code': 'unknown_bay', 'words': 'There is no bay 2'}
            return answer
        s.on['POST /events'] = take
        station.start()
        until(lambda: station.state()['waiting'] == 0)
        self.assertEqual(station.refused(), [{'event': events[1], 'code': 'unknown_bay', 'words': 'There is no bay 2'}])
        s.clock.go(400)
        settle()
        self.assertEqual(len(s.sent('POST /events')), 1)

    def test_a_refused_event_stays_until_a_person_clears_it_and_nothing_else_goes_with_it(self):
        s, where = self.s, self.folder()
        station = self.open(client.folder_store(where))
        for i in range(3):
            station.record('job.presented', code=TAG, bay=i + 1)

        def take(body, call):
            return 200, {'server_time': s.time(), 'results': [
                {'id': e['id'], 'result': 'refused', 'code': 'unknown_bay', 'words': 'There is no such bay'} if e['bay'] < 3
                else {'id': e['id'], 'result': 'accepted', 'code': None, 'words': None} for e in body['events']]}
        s.on['POST /events'] = take
        station.start()
        until(lambda: station.state()['waiting'] == 0)
        station.stop()
        settle(.4)
        (first, second), late, heard = [r['event']['id'] for r in station.refused()], station.record('job.presented', code=OTHER), []
        station.changed(lambda: heard.append(1))
        station.clear_refused(first)
        self.assertEqual(len(heard), 1)
        station.clear_refused(first)
        station.clear_refused(late['id'])
        self.assertEqual([r['event']['id'] for r in station.refused()], [second])
        self.assertEqual(station.waiting(), [late])
        station.close()
        again = self.open(client.folder_store(where), enrolled=False)
        self.assertEqual([r['event']['id'] for r in again.refused()], [second])
        self.assertEqual((again.state()['waiting'], again.state()['sent']), (1, 1))
        again.clear_refused(second)
        self.assertEqual(again.record('job.presented', code=TAG)['number'], 5)

    def test_a_refused_event_the_store_could_not_drop_is_still_there(self):
        event, refused = {'id': WORK}, {'code': 'unknown_bay', 'words': 'There is no bay 2'}
        store = Memory([{'number': 1, 'text': json.dumps(event), 'refused': refused, 'sent': None}])
        station = self.open(store, enrolled=False)
        store.fail = True
        with self.assertRaises(OSError):
            station.clear_refused(WORK)
        self.assertEqual(station.refused(), [{'event': event, **refused}])

    def test_a_restored_server_asks_again_for_what_it_lost(self):
        s, where = self.s, self.folder()
        station = self.open(client.folder_store(where))
        events = [station.record('job.presented', code=TAG, bay=i + 1) for i in range(4)]

        def take(body, call):
            answer = s.take(body)
            answer[1]['results'][1] = {'id': events[1]['id'], 'result': 'refused', 'code': 'unknown_bay', 'words': 'There is no bay 2'}
            return answer
        s.on['POST /events'] = take
        station.start()
        until(lambda: station.state()['waiting'] == 0)
        self.assertEqual(station.state()['sent'], 3)
        del s.on['POST /events']
        station.close()
        s.held = {id: e for id, e in s.held.items() if e['number'] <= 1}
        s.again = 1
        station = self.open(client.folder_store(where), enrolled=False)
        station.start()
        until(lambda: len(s.sent('POST /events')) == 2)
        self.assertEqual(json.loads(s.sent('POST /events')[1]['text'])['events'], [events[2], events[3]])
        s.clock.go(31)
        settle()
        station.close()
        station = self.open(client.folder_store(where), enrolled=False)
        station.me()
        station.start()
        settle()
        self.assertEqual(len(s.sent('POST /events')), 2)
        s.again = 0
        s.clock.go(31)
        until(lambda: len(s.sent('POST /events')) == 3)
        self.assertEqual(json.loads(s.sent('POST /events')[2]['text'])['events'], [events[0], events[2], events[3]])
        settle(.2)
        self.assertEqual((station.state()['sent'], station.state()['refused']), (3, 1))
        self.assertEqual(station.record('job.presented', code=TAG)['number'], 5)

    def test_sending_again_goes_on_where_it_stopped_before_newer_events(self):
        s, where = self.s, self.folder()
        station = self.open(client.folder_store(where))
        for _ in range(60):
            station.record('job.presented', code=TAG)
        station.start()
        until(lambda: station.state()['waiting'] == 0)
        before = len(s.sent('POST /events'))
        s.held.clear()

        def take(body, call):
            s.on['POST /events'] = lambda b, c: s.error(503, 'unavailable')
            return s.take(body)
        s.on['POST /events'] = take
        s.again = 0
        s.clock.go(31)
        until(lambda: len(s.sent('POST /events')) == before + 2)
        self.assertEqual(station.state()['waiting'], 0)
        station.record('job.presented', code=TAG)
        station.close()
        del s.on['POST /events']
        station = self.open(client.folder_store(where), enrolled=False)
        s.again = 58  # a higher number does not end what a lower one began
        station.me()
        station.start()
        until(lambda: len(s.held) == 61)
        calls = [[e['number'] for e in json.loads(c['text'])['events']] for c in s.sent('POST /events')[before:]]
        self.assertEqual(calls[0], list(range(1, 51)))
        self.assertEqual(calls[-1], list(range(51, 62)))

    def test_a_lower_number_that_comes_while_events_are_being_sent_again_skips_none(self):
        s, station, asked, go = self.s, self.open(), threading.Event(), threading.Event()
        for _ in range(9):
            station.record('job.presented', code=TAG)
        station.start()
        until(lambda: station.state()['waiting'] == 0)
        s.held.clear()

        def slow(body, call):
            del s.on['POST /events']
            asked.set()
            go.wait(5)
            return s.take(body)
        s.on['POST /events'] = slow
        s.again = 6
        station.me()
        self.assertTrue(asked.wait(5))
        s.again = 2
        station.me()
        go.set()
        until(lambda: len(s.held) == 7)
        self.assertEqual(sorted(e['number'] for e in s.events()), [3, 4, 5, 6, 7, 8, 9])

    def test_sent_events_are_kept_for_30_days_at_most_the_newest_10000(self):
        s, event = self.s, self.open(enrolled=False).record('job.presented', code=TAG)
        store = Memory({'number': n, 'text': json.dumps({**event, 'number': n}), 'refused': None, 'sent': s.clock.server()} for n in range(1, 10001))
        station = self.open(store)
        station.record('job.presented', code=TAG)
        station.start()
        until(lambda: station.state()['waiting'] == 0)
        self.assertEqual(station.state()['sent'], 10000)
        self.assertEqual(store.dropped, [1])
        s.clock.go(29 * 86400)
        station.me()
        self.assertEqual(station.state()['sent'], 10000)
        s.clock.go(2 * 86400)
        station.me()
        self.assertEqual((station.state()['sent'], station.state()['waiting']), (0, 0))

    def test_the_numbers_go_on_after_every_event_was_forgotten(self):
        s, where = self.s, self.folder()
        station = self.open(client.folder_store(where))
        station.record('job.presented', code=TAG)
        station.start()
        until(lambda: station.state()['sent'] == 1)
        s.clock.go(31 * 86400)
        station.me()
        self.assertEqual(station.state()['sent'], 0)
        station.close()
        station = self.open(client.folder_store(where), enrolled=False)
        self.assertEqual(station.record('job.presented', code=TAG)['number'], 2)

    def test_no_answer_503_and_429_are_tried_again_and_retry_after_is_obeyed(self):
        s, station = self.s, self.open()
        station.record('job.presented', code=TAG)
        s.on['POST /events'] = lambda b, c: s.error(503, 'unavailable')
        station.start()
        until(lambda: len(s.sent('POST /events')) == 1)
        for seconds, n in ((3, 1), (4, 2), (7, 2), (6, 3), (16, 3), (9, 4)):
            if seconds == 16:
                s.on['POST /events'] = lambda b, c: s.error(429, 'throttled', {'Retry-After': '900'})
            settle(.4)
            s.clock.go(seconds)
            until(lambda: len(s.sent('POST /events')) == n)
            settle(.4)
            self.assertEqual(len(s.sent('POST /events')), n)
        s.clock.go(890)
        settle()
        self.assertEqual(len(s.sent('POST /events')), 4)
        del s.on['POST /events']
        s.clock.go(12)
        until(lambda: len(s.held) == 1)

    def test_when_the_server_answers_again_after_an_outage_the_events_that_wait_go_at_once(self):
        s, station, every = self.s, self.open(), ('POST /events', 'POST /status', 'GET /me')
        station.start()
        station.ask(TAG)
        for what in every:
            s.on[what] = lambda b, c: LOST
        station.record('job.presented', code=TAG)
        for i, seconds in enumerate((7, 13, 25, 0)):  # the next try would be 40 seconds away
            until(lambda: len(s.sent('POST /events')) == i + 1)
            settle(.4)
            s.clock.go(seconds)
        for what in every:
            del s.on[what]
        s.clock.go(6)  # the status is asked again
        until(lambda: len(s.held) == 1)
        self.assertEqual(len(s.sent('POST /events')), 5)

    def test_a_try_that_was_under_way_when_the_server_came_back_is_made_again_at_once(self):
        s, station, came, let_go = self.s, self.open(), threading.Event(), threading.Event()

        def hang(body, call):
            came.set()
            let_go.wait(8)
            return LOST
        s.on['POST /events'] = hang
        s.on['POST /status'] = lambda b, c: LOST
        station.record('job.presented', code=TAG)
        station.start()
        self.assertTrue(came.wait(5))
        with contextlib.suppress(client.StationError):
            station.ask(TAG)
        del s.on['POST /status']
        station.ask(TAG)
        del s.on['POST /events']
        back = time.monotonic()
        let_go.set()
        until(lambda: len(s.held) == 1)
        self.assertLess(time.monotonic() - back, 3, 'it waited as after any other failure')

    def test_a_server_that_gives_no_answer_about_events_alone_or_says_when_to_come_back_is_left_its_time(self):
        s, station = self.s, self.open()
        s.on['POST /events'] = lambda b, c: LOST
        station.record('job.presented', code=TAG)
        station.start()
        until(lambda: len(s.sent('POST /events')) == 1)
        for seconds, n in ((3, 1), (4, 2), (7, 2)):
            settle(.4)
            s.clock.go(seconds)
            station.ask(TAG)  # answered each time
            until(lambda: len(s.sent('POST /events')) == n)
            settle(.4)
            self.assertEqual(len(s.sent('POST /events')), n)
        s.on['POST /events'] = lambda b, c: (502, 'Bad gateway', {'Retry-After': '900'})
        s.clock.go(6)
        until(lambda: len(s.sent('POST /events')) == 3)
        settle(.4)
        s.on['POST /status'] = lambda b, c: LOST
        with contextlib.suppress(client.StationError):
            station.ask(TAG)
        del s.on['POST /status']
        station.ask(TAG)
        settle()
        self.assertEqual(len(s.sent('POST /events')), 3)

    def test_at_most_50_events_and_64_kib_in_one_batch_one_batch_at_a_time_oldest_first(self):
        s, station, now, most = self.s, self.open(), [], []

        def take(body, call):
            now.append(1)
            most.append((len(now), len(body['events']), len(call['text'].encode())))
            time.sleep(.03)
            now.pop()
            return s.take(body)
        s.on['POST /events'] = take
        for _ in range(60):
            station.record('job.presented', code=TAG)
        for _ in range(3):
            station.record('station.fault', data={'words': 'é' * 15000})
        station.start()
        until(lambda: station.state()['waiting'] == 0)
        for batches, events, size in most:
            self.assertEqual(batches, 1)
            self.assertLessEqual(events, 50)
            self.assertLessEqual(size, 65536)
        self.assertEqual([e['number'] for e in s.events()], list(range(1, 64)))

    def test_revoked_while_events_wait(self):
        s, where = self.s, self.folder()
        station = self.open(client.folder_store(where))
        answer = station.ask(TAG)
        station.record('job.presented', code=TAG)
        for what in ('GET /me', 'POST /events', 'POST /status'):
            s.on[what] = lambda b, c: s.error(403, 'station_revoked')
        station.start()
        until(lambda: station.state()['state'] == 'revoked')
        settle(.2)
        self.assertIs(answer.confirmed, False)
        calls = len(s.calls)
        s.clock.go(400)
        settle()
        station.ask(TAG)
        self.refuses('station_revoked', station.me)
        station.close()
        again = self.open(client.folder_store(where), enrolled=False)
        again.start()
        settle()
        self.assertEqual(len(s.calls), calls)
        self.assertEqual(again.state()['state'], 'revoked')
        self.assertEqual(len(again.waiting()), 1)

    def test_a_late_answer_to_me_does_not_bring_a_revoked_station_back(self):
        s, station, asked, go = self.s, self.open(), threading.Event(), threading.Event()
        s.on['GET /me'] = lambda b, c: (asked.set(), go.wait(5), s.me())[2]
        late = later(lambda: station.me())
        asked.wait(5)
        s.on['POST /status'] = lambda b, c: s.error(403, 'station_revoked')
        station.ask(TAG)
        go.set()
        late.join()
        self.assertEqual(station.state()['state'], 'revoked')

    def test_while_waiting_for_approval_only_me_is_called_and_events_are_kept_for_later(self):
        s, station = self.s, self.open(enrolled=False)
        station.enrol('0123456789AB')
        station.record('job.presented', code=TAG)
        station.start()
        station.ask(TAG)
        settle()
        self.assertEqual({c['what'] for c in s.calls}, {'POST /enrol', 'GET /me'})
        s.state = 'active'
        s.clock.go(31)
        until(lambda: len(s.held) == 1)

    def test_two_processes_on_one_store(self):
        s, where = self.s, self.enrolled()
        p = self.run_child(where, s.url, 'hold')
        p.stdout.readline()
        self.refuses('store_held', self.open, client.folder_store(where), enrolled=False)
        self.kill(p)
        station = self.open(client.folder_store(where), enrolled=False)
        self.refuses('store_held', self.open, client.folder_store(where), enrolled=False)
        station.close()
        self.open(client.folder_store(where), enrolled=False).close()

    def test_at_10000_waiting_events_the_station_refuses_to_record_more_and_says_so(self):
        event = self.open(enrolled=False).record('job.presented', code=TAG)
        records = [{'number': n, 'text': json.dumps({**event, 'number': n}), 'refused': None, 'sent': None} for n in range(1, 10000)]
        full = self.open(Memory(records), enrolled=False)
        self.assertEqual(full.record('job.presented', code=TAG)['number'], 10000)
        self.assertIs(full.state()['full'], True)
        self.refuses('full', full.record, 'job.presented', code=TAG)
        self.assertEqual(full.state()['waiting'], 10000)

    def test_sign_in(self):
        s, station = self.s, self.open()
        s.on['GET /sign-ins/in1'] = lambda b, c: (200, {'state': 'waiting', 'person': None})
        offered = station.sign_in()
        self.assertEqual((offered['url'], offered['check']), ('http://localhost/sign-in/in1', '47'))
        self.assertEqual(station.state()['sign_in']['check'], '47')
        station.start()
        until(lambda: s.clock.go(.1) or len(s.sent('GET /sign-ins/in1')) == 1)
        self.assertIsNone(station.state()['person'])
        del s.on['GET /sign-ins/in1']
        s.clock.go(2.1)
        until(lambda: station.state()['person'])
        self.assertEqual(station.state()['person']['name'], 'OP-01')
        self.assertIsNone(station.state()['sign_in'])
        s.clock.go(3601)
        self.assertIsNone(station.state()['person'])
        self.refuses('person_needed', station.record, 'work.started', code=TAG, unconfirmed=True)

    def test_sign_out_counts_at_once_and_the_server_hears_of_it_when_it_can(self):
        s, where = self.s, self.folder()
        station = self.open(client.folder_store(where))
        self.sign_in(station)
        s.on['POST /sign-outs'] = lambda b, c: LOST
        station.start()
        station.sign_out()
        self.assertIsNone(station.state()['person'])
        until(lambda: len(s.sent('POST /sign-outs')) == 1)
        station.close()
        del s.on['POST /sign-outs']
        again = self.open(client.folder_store(where), enrolled=False)
        self.assertIsNone(again.state()['person'])
        again.start()
        until(lambda: len(s.sent('POST /sign-outs')) == 2)
        self.assertEqual(s.sent('POST /sign-outs')[1]['text'], '{"session":"ses1"}')
        s.clock.go(20)
        settle()
        self.assertEqual(len(s.sent('POST /sign-outs')), 2)

    def test_a_person_puts_a_tag_on_a_job_and_the_answer_is_about_the_tag(self):
        s, station = self.s, self.open()
        self.refuses('person_needed', station.tag, TAG['value'], JOB)
        self.assertEqual(len(s.sent('POST /tags')), 0)
        self.sign_in(station)
        self.refuses('invalid', station.tag, '0102030a', JOB)
        self.refuses('invalid', station.tag, TAG['value'], OTHER)
        self.assertEqual(len(s.sent('POST /tags')), 0)
        s.on['POST /status'] = lambda b, c: s.ready('unknown', job=None)
        station.ask(TAG, 2)
        answer = station.tag(TAG['value'], JOB)
        self.assertEqual(json.loads(s.sent('POST /tags')[0]['text']), {'tag': TAG['value'], 'job': JOB, 'session': 'ses1', 'replace': False})
        self.assertEqual((answer.answer, answer.confirmed, answer.job['label'], answer.code, answer.bay), ('ready', True, 'Job 14285', TAG, 2))
        self.assertIs(station.answer(2), answer)
        station.tag(TAG['value'], JOB, True)
        station.tag(TAG['value'], None)
        asked = [json.loads(c['text']) for c in s.sent('POST /tags')[1:]]
        self.assertEqual([(a['job'], a['replace']) for a in asked], [(JOB, True), (None, False)])
        station.tag(OTHER['value'], JOB)
        self.assertEqual(station.answer().code, OTHER)

    def test_a_tag_that_is_refused_or_cannot_be_sent_changes_nothing_and_is_not_kept_for_later(self):
        s, station = self.s, self.open()
        self.sign_in(station)
        shown = station.ask(OTHER)
        station.start()
        for code in ('tag_in_use', 'job_unknown', 'person_needed'):
            s.on['POST /tags'] = lambda b, c, code=code: s.error(422, code)
            self.refuses(code, station.tag, TAG['value'], JOB)
        for answer in (LOST, (200, '<html>')):
            s.on['POST /tags'] = lambda b, c, answer=answer: answer
            self.refuses('no_answer', station.tag, TAG['value'], JOB)
        self.assertIs(station.answer(), shown)
        s.clock.go(100)
        settle()
        self.assertEqual(len(s.sent('POST /tags')), 5)

    def test_a_status_asked_before_a_tag_was_put_on_a_job_does_not_replace_what_is_known_since(self):
        s, station, sent, go = self.s, self.open(), threading.Event(), threading.Event()
        self.sign_in(station)
        station.ask(TAG)
        s.on['POST /tags'] = lambda b, c: (sent.set(), go.wait(5), s.ready('ready'))[2]
        putting = later(lambda: station.tag(TAG['value'], JOB))
        self.assertTrue(sent.wait(5))
        release = self.hold_back()
        asking = later(lambda: station.ask(TAG))
        until(lambda: release)
        go.set()
        putting.join()
        release[0](s.ready('unknown', job=None))
        asking.join()
        self.assertEqual(station.answer().answer, 'ready')

    def test_a_code_presented_while_a_tag_is_put_on_a_job_stays_on_the_screen(self):
        s, station, sent, go = self.s, self.open(), threading.Event(), threading.Event()
        self.sign_in(station)
        s.on['POST /tags'] = lambda b, c: (sent.set(), go.wait(5), s.ready('ready'))[2]
        putting = later(lambda: station.tag(TAG['value'], JOB))
        self.assertTrue(sent.wait(5))
        shown = station.ask(OTHER)
        go.set()
        putting.join()
        self.assertIs(station.answer(), shown)

    def test_the_answer_to_a_tag_put_on_a_job_is_shown_at_the_bay_that_shows_the_tag(self):
        s, station = self.dock()
        self.sign_in(station)
        one = station.ask(OTHER, 1)
        station.ask(TAG, 2)
        s.clock.go(4)
        answer = station.tag(TAG['value'], JOB)
        self.assertEqual((answer.job['label'], answer.bay, answer.confirmed), ('Job 14285', 2, True))
        self.assertIs(station.answer(2), answer)
        self.assertIs(station.answer(1), one)
        self.assertIsNone(station.answer())
        s.clock.go(2)
        station.start()
        until(lambda: s.asked(1) == 2)
        settle()
        self.assertEqual(s.asked(2), 1)  # its 5 seconds began again with the newer answer

    def test_a_tag_that_left_its_bay_while_it_was_put_on_a_job_is_shown_nowhere(self):
        (s, station), sent, go = self.dock(), threading.Event(), threading.Event()
        self.sign_in(station)
        s.on['POST /tags'] = lambda b, c: (sent.set(), go.wait(5), s.ready('ready'))[2]
        station.ask(TAG, 2)
        putting = later(lambda: station.tag(TAG['value'], JOB))
        self.assertTrue(sent.wait(5))
        station.clear(2)
        go.set()
        putting.join()
        self.assertEqual((station.answer(2), station.answer()), (None, None))

    def test_not_confirmed_is_never_confirmed_however_fresh_it_is(self):
        s, station = self.s, self.open()
        self.sign_in(station)
        s.on['POST /status'] = lambda b, c: s.ready('not_confirmed')
        answer = station.ask(TAG)
        self.assertEqual((answer.answer, answer.confirmed), ('not_confirmed', False))
        self.refuses('not_confirmed', station.record, 'work.started', code=TAG)
        event = station.record('work.started', code=TAG, unconfirmed=True)
        self.assertEqual(event['told'], {'answer': 'not_confirmed', 'confirmed': False})

    def test_the_queue_says_whether_it_is_confirmed(self):
        s, station = self.s, self.open()
        self.assertIsNone(station.jobs())
        queue = station.queue()
        self.assertEqual(queue.jobs[0]['label'], 'Job 14284')
        self.assertIs(queue.confirmed, True)
        s.on['GET /queue'] = lambda b, c: (200, '<html>')
        s.clock.go(21)
        station.queue()
        self.assertEqual(len(station.jobs().jobs), 1)
        self.assertIs(station.jobs().confirmed, False)

    def test_the_background_work(self):
        s, station, heard = self.s, self.open(), []
        forget = station.changed(lambda: heard.append((station.answer().answer, station.answer().confirmed) if station.answer() else None))
        station.start()
        station.ask(TAG)
        beats = len(s.sent('GET /me'))
        s.on['POST /status'] = lambda b, c: s.ready('held')
        s.clock.go(5.1)
        until(lambda: heard[-1] == ('held', True))
        s.on['POST /status'] = lambda b, c: LOST
        s.clock.go(21)
        until(lambda: heard[-1] == ('held', False))
        s.clock.go(10)
        until(lambda: len(s.sent('GET /me')) > beats)
        station.clear()
        settle(.2)
        asked = len(s.sent('POST /status'))
        s.clock.go(31)
        settle()
        self.assertEqual(len(s.sent('POST /status')), asked)
        station.stop()
        settle(.3)
        forget()
        before, calls = len(heard), len(s.calls)
        s.clock.go(100)
        settle()
        self.assertEqual(len(s.calls), calls)
        station.ask(OTHER)
        self.assertEqual(len(heard), before)

    def test_a_fault_on_the_screen_stops_no_event(self):
        s, station = self.s, self.open()
        station.changed(lambda: 1 / 0)
        stderr, sys.stderr = sys.stderr, open(os.devnull, 'w')
        try:
            station.start()
            station.record('job.presented', code=TAG)
            until(lambda: len(s.held) == 1 and station.state()['waiting'] == 0)
            settle(.3)
        finally:
            station.close()
            sys.stderr.close()
            sys.stderr = stderr

    def test_a_write_that_fails_half_way_changes_nothing(self):
        store = client.folder_store(self.folder())
        store.open()
        r = {'number': 1, 'text': '{}', 'refused': None, 'sent': None}
        with self.assertRaises(sqlite3.Error):
            store.write(state={'number': 1}, put=[r, {**r, 'number': 2, 'text': None}])
        store.close()
        _, state, records = store.open()
        self.assertEqual((state, records), (None, []))
        store.close()


if __name__ == '__main__':
    if sys.argv[1:2] == ['child']:
        child(*sys.argv[2:])
    else:
        unittest.main()

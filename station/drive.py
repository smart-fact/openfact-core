"""The test driver for client.py: it does what check.cjs asks, in the place of a person.

check.cjs starts it with a server and a folder, writes one JSON instruction a line and reads one JSON
answer a line. README.md lists the instructions, so that a station in another language can have one.
"""
import json
import sys
import threading

sys.dont_write_bytecode = True
from client import StationError, folder_store, open

station = open(sys.argv[1], folder_store(sys.argv[2]), name='Test bench', kind='clipboard-dock', software='client.py')
work = None


def present(code, bay):
    station.record('job.presented', code=code, bay=bay)
    threading.Thread(target=station.ask, args=(code, bay), daemon=True).start()


def do_work(type, code, words=None):
    global work
    work = station.record(type, code=code, work=None if type == 'work.started' else work, data={'words': words} if words else {})['work']


def tag(tag, job, replace):
    station.tag(tag, job, replace)


def look(bay):
    state, shown = station.state(), station.answer(bay)
    return {**{k: state[k] for k in ('state', 'fingerprint', 'waiting', 'refused')}, 'person': state['person'] and state['person']['name'],
            'answer': shown and shown.answer, 'job': shown and shown.job and shown.job['label'], 'confirmed': bool(shown and shown.confirmed)}


instructions = {'enrol': station.enrol, 'present': present, 'work': do_work, 'tag': tag,
                'sign_in': station.sign_in, 'sign_out': station.sign_out, 'look': look}
station.start()
for line in sys.stdin:
    asked = json.loads(line)
    try:
        answer = instructions[asked.pop('do')](**asked) or {}
    except StationError as e:
        answer = {'error': e.code}
    print(json.dumps(answer), flush=True)
station.close()

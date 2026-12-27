# Five columns, low bit at the top.
ABC='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ- '
GLYPHS=[bytes.fromhex(s) for s in '''
3e5149453e 00427f4000 4261514946 2141454b31 1814127f10 2745454539 3c4a494930 0171090503 3649494936 064949291e
7e1111117e 7f49494936 3e41414122 7f4141221c 7f49494941 7f09090901 3e41415172 7f0808087f 00417f4100 2040413f01
7f08142241 7f40404040 7f020c027f 7f0408107f 3e4141413e 7f09090906 3e4151215e 7f09192946 4649494931 01017f0101
3f4040403f 1f2040201f 7f2018207f 6314081463 0304780403 6151494543 0808080808 0000000000
'''.split()]

def render(lines):
    buf=bytearray(b'\xff'*4736)
    def rect(x,y,w,h):
        for col in range(x,x+w):
            p=(295-col)*16
            for bit in range(y,y+h):
                buf[p+bit//8]&=~(128>>(bit%8))
    def text(x,y,s,size):
        for letter in s:
            for i,b in enumerate(GLYPHS[ABC.index(letter)]):
                for j in range(7):
                    if b&(1<<j):
                        rect(x+i*size,y+j*size,size,size)
            x+=6*size
    for line,y,size in zip(lines,(5,35,78,108),(2,4,2,2)):
        if len(line)*6*size > 288:
            raise ValueError('Line too long')
        text(5,y,line,size)
    rect(0,25,296,2)
    rect(0,98,296,1)
    return buf

ICONS = {
    'CHECKING': (0x04ff, (195,129,0,126,0,0,129,195)),
    'READY': (0x07e0, (0,1,3,134,204,120,48,0)),
    'HOLD': (0xfca0, (0,102,102,102,102,102,102,0)),
    'CANCELLED': (0xf800, (129,195,102,60,60,102,195,129)),
    'CHECK': (0xfca0, (24,24,24,24,24,0,24,0)),
    'OFFLINE': (0xf800, (0,0,0,126,126,0,0,0)),
    'CORE': (0x04ff, (60,66,153,165,165,153,66,60)),
}

def pixels(icon):
    colour, rows = ICONS[icon]
    return [colour if row & (128 >> x) else 0 for row in rows for x in range(8)]

def view(status, job='', qty='', rev='', at=''):
    if status == 'WAIT':
        return ('ORDER CHECK','SCAN JOB','USB BRIDGE CONNECTED','READ ONLY'), 'CHECKING'
    if status == 'OFFLINE':
        return ('ORDER CHECK','OFFLINE','NO CURRENT RESULT','CONNECT USB BRIDGE'), 'OFFLINE'
    if status in ('UNKNOWN','EXPIRED','ERROR'):
        return ('ORDER CHECK',status,'NO CURRENT RESULT','SCAN AGAIN'), 'CHECK'
    details = {'READY':'CHECK DRAWING REVISION', 'HOLD':'AWAIT INSPECTION',
               'CHECK':'USE LATEST DRAWING', 'CANCELLED':'DO NOT CUT'}
    return ('JOB '+job+'  '+qty+' KITS  REV '+rev, status, details[status],
            'CHECKED '+at+'  CUTTING'), status

class Orders:
    """Bounded newline parser. One response per scan, from a trusted local host."""
    def __init__(self):
        self.buf = b''
        self.overflow = False
        self.until = 0
        self.current = view('OFFLINE')

    def feed(self, data, now):
        for b in data:
            if b == 10:
                self.current = view('ERROR')
                self.until = 0
                try:
                    if not self.overflow:
                        self.parse(self.buf.decode('ascii').strip(),now)
                except (UnicodeError, ValueError):
                    pass
                self.buf = b''
                self.overflow = False
            elif len(self.buf) < 64:
                if not self.buf:
                    self.current = view('ERROR')
                    self.until = 0
                self.buf += bytes([b])
            else:
                self.overflow = True

    def parse(self, line, now):
        if line in ('WAIT','UNKNOWN','ERROR'):
            self.current = view(line)
            return
        prefix, job, status, qty, rev, at = line.split()
        if (prefix == 'OC1' and len(job) == 5 and job.isdigit()
                and status in ('READY','HOLD','CHECK','CANCELLED')
                and 1 <= len(qty) <= 3 and qty.isdigit() and int(qty) > 0
                and len(rev) == 1 and 'A' <= rev <= 'Z'
                and len(at) == 4 and at.isdigit() and int(at[:2]) < 24 and int(at[2:]) < 60):
            self.current = view(status, job, qty, rev, at)
            self.until = now + 30

    def poll(self, connected, now):
        if not connected:
            if self.buf or self.current[1] != 'OFFLINE':
                self.__init__()
        elif self.until and now >= self.until:
            self.current = view('EXPIRED')
            self.until = 0
        return self.current

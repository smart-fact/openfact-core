"""Run under CircuitPython Unix from the unzipped Core bundle."""
import sys,os
sys.path.insert(0,'sim')
sys.path.insert(0,'lib')
import terminal, busio
from terminal import Orders, view, render, pixels
o=Orders()
packet=b'OC1 14284 READY 8 B 1327\n'
o.feed(packet[:8],1)
assert o.current==view('ERROR')
o.feed(packet[8:],2)
assert o.poll(True,31)[1]=='READY'
assert o.poll(True,32)==view('EXPIRED')
for b in (b'bad\n',b'\xff\n',b' '*80+packet,packet.replace(b'1327',b'2462'),packet.replace(b'READY',b'OK')):
    o.feed(packet+b,0)
    assert o.current==view('ERROR'),o.current
for b in ('READY','CANCELLED','HOLD','CHECK'):
    o.feed(packet.replace(b'READY',b.encode()),0)
    assert o.current[1]==b
    assert len(render(o.current[0]))==4736 and len(pixels(b))==64
assert o.poll(False,1)==view('OFFLINE')
print('PASS status, fragmentation, bounds, expiry and disconnect')
class Stop(Exception):pass
class Clock:
    now=0
    def monotonic(self):return self.now
    def sleep(self,dt):
        self.now+=dt
        if self.now>40:raise Stop()
clock=Clock()
sys.modules['time']=clock
profile=os.getenv('OPENFACT_PROFILE')
carrier=os.getenv('OPENFACT_CARRIER')
class Radio:
    connected=True
    radio=None
Radio.radio=Radio()
sys.modules['wifi']=Radio
class Port:
    connected=True
    data=None
    buf=b'WAIT\n'
    sent=False
    @property
    def in_waiting(self):
        if clock.now>3 and not self.sent:
            self.buf=packet
            self.sent=True
        return len(self.buf)
    def read(self,n):
        chunk=self.buf[:n]
        self.buf=self.buf[n:]
        return chunk
Port.data=Port()
Port.enable=lambda console,data:None
sys.modules['usb_cdc']=Port
class UART(busio.UART):
    def __init__(self,tx,rx,**opts):
        assert (tx,rx)==((0,1) if carrier=='wukong' else (8,9))
        super().__init__(tx,rx,**opts)
busio.UART=UART
exec(open('boot.py').read(),{})
try:
    exec(open('code.py').read(),{})
except Stop:
    frames=[p[1] for p in busio.packets if p[0]==36]
    assert frames
    if profile=='order-check':
        assert render(view('READY','14284','8','B','1327')[0]) in frames
        assert render(view('EXPIRED')[0])==frames[-1]
    elif profile=='diagnostics':
        assert render(('OPENFACT CORE','DIAGNOSTICS',carrier.upper()+'  WIFI ONLINE','CHAIN OK')) in frames
    else:
        import screens
        assert frames[-1]==screens.render([('-----','EMPTY')]*3,-1)
    print('PASS actual entry point',profile,carrier)

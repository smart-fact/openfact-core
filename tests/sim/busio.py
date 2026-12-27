from digitalio import pins
packets=[]
respond=True
class SPI:
    def __init__(self,clock,MOSI):
        assert (clock,MOSI)==(2,3)
    def try_lock(self):return True
    def configure(self,**kwargs):pass
    def write(self,b):
        assert not pins[5].value
        if not pins[4].value:
            packets.append([b[0],b''])
            if b[0]==32 and respond:pins[7].pulse=True
        else:
            packets[-1][1]+=bytes(b)
    def unlock(self):pass
    def deinit(self):pass
class I2C:
    def __init__(self,scl,sda,frequency):
        assert (scl,sda,frequency)==(17,16,100000)
        self.log=[]
        self.lock=False
        self.port=None
        self.reg=[{55:21,20:128} for _ in range(3)]
        self.tags=[[],[],[]]
        self.first=True
        self.missing=-1
        self.stuck=False
    def try_lock(self):
        assert not self.lock
        self.lock=True
        return True
    def unlock(self):
        assert self.lock and self.port is None
        self.lock=False
    def writeto(self,a,b):
        assert self.lock
        if a==112:
            self.log.append(b[0])
            self.port={0:None,1:0,2:1,4:2}[b[0]]
            return
        assert a==40 and self.port is not None
        r,v=b
        regs=self.reg[self.port]
        regs[r]=v
        if r==20: assert sum(bool(d[20]&3) for d in self.reg)<=1
        if r==10:self.fifo=[]
        if r==9:self.fifo.append(v)
        if r==13 and v&128:
            assert regs[1]==12 and regs[20]&3==3
            queue=self.tags[self.port]
            if queue:
                cmd,reply=queue.pop(0)
                assert self.fifo[:len(cmd)]==cmd, (self.fifo,cmd)
                self.fifo=reply
                regs[4]=32
            else:
                regs[4]=0 if self.stuck else 1
            regs[10]=len(self.fifo)
    def writeto_then_readfrom(self,a,b,d):
        assert self.lock and a==40 and self.port is not None
        if self.first or self.port==self.missing:
            self.first=False
            raise OSError('NACK')
        d[0]=self.fifo.pop(0) if b[0]==9 else self.reg[self.port].get(b[0],0)

class UART:
    def __init__(self,tx,rx,baudrate,**opts):
        assert (tx,rx,baudrate) in ((8,9,115200),(0,1,115200))
        self.bad=False
        self.frames=[]
    def reset_input_buffer(self):
        self.q=b''
    def write(self,p):
        a,c=p[4:6]
        assert p[:2]==b'\xaaU' and p[-2:]==b'U\xaa'
        assert p[2]+256*p[3]==len(p)-6 and sum(p[4:-3])%256==p[-3]
        if c==254:
            assert p==bytes([170,85,4,0,255,254,0,253,85,170])
        if c==49:
            assert len(p)==137
            self.frames.append(p[6:-3])
        data=b'\1'
        if c==251:data=b'\x0e\0'
        if c==51:data=self.frames[-1]
        if c==253:data=b''
        self.q=b'\x99\xaa\x55\x03\0\xff\xfc\xfb\x55\xaa'+bytes([170,85,len(data)+3,0,a,c])+data+bytes([(a+c+sum(data)+self.bad)%256,85,170])
        return len(p)
    def read(self,n):
        part=self.q[:7]
        self.q=self.q[7:]
        return part or None

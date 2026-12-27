"""One U218 on a configurable UART. Wire format from M5Stack M5Chain (MIT)."""
import board, busio, time
clock = time.monotonic if hasattr(time,'monotonic') else time.time

def packet(addr, cmd, payload=b''):
    body = bytes([addr,cmd]) + payload
    return b'\xaa\x55' + bytes([len(body)+1,0]) + body + bytes([sum(body)&255,85,170])

class Chain:
    def __init__(self, carrier="breadboard"):
        if carrier == "breadboard":
            tx, rx = board.GP8, board.GP9
        elif carrier == "wukong":
            tx, rx = board.GP0, board.GP1
        else:
            raise ValueError("Unknown OPENFACT_CARRIER")
        self.port = busio.UART(tx,rx,baudrate=115200,
                               timeout=0.003,receiver_buffer_size=512)
        self.last = None

    def ask(self, cmd, data=b'', addr=1):
        uart = self.port
        uart.reset_input_buffer()
        frame = packet(addr,cmd,data)
        if uart.write(frame) != len(frame):
            raise OSError('Short UART write')
        end = clock()+0.18
        buf = bytearray()
        while clock()<end:
            chunk = uart.read(160)
            if not chunk:
                continue
            buf.extend(chunk)
            while len(buf)>=4:
                length = buf[2] + buf[3]*256
                if buf[:2]!=b'\xaa\x55' or not 3<=length<=140:
                    buf=buf[1:]
                    continue
                if len(buf)<length+6:
                    break
                msg = bytes(buf[:length+6])
                buf=buf[length+6:]
                if msg == packet(addr,cmd,msg[6:-3]):
                    return msg[6:-3]
        raise OSError('No valid Chain reply to %02X'%cmd)

    def set(self,cmd,data):
        if self.ask(cmd,data)!=b'\x01':
            raise OSError('Chain rejected %02X'%cmd)

    def start(self):
        if self.ask(0xfe,b'\0',255)!=b'\1' or self.ask(0xfb)!=b'\x0e\0':
            raise OSError('Expected a single Chain RGB')
        self.set(0x10,b'\0')
        self.set(0xe2,bytes([15,0]))
        self.set(0xe0,b'\0\0')
        self.last=None
        self.draw([0x07e0]+[0]*63)
        if self.ask(0x33)!=self.last:
            raise OSError('Chain frame readback failed')
        print('Chain RGB acknowledged and frame verified')

    def draw(self,pixels):
        data = bytearray(128)
        for i,c in enumerate(pixels):
            data[2*i]=c&255
            data[2*i+1]=c>>8
        if data!=self.last:
            self.set(0x31,bytes(data))
            self.last=bytes(data)

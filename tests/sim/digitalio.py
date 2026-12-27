pins={}
class Direction:
    OUTPUT=1
class DigitalInOut:
    def __init__(self,p):
        self.p=p
        pins[p]=self
        self.last=False
        self.pulse=False
    def switch_to_output(self,value):
        self.last=value
    def switch_to_input(self):
        pass
    @property
    def value(self):
        if self.pulse:
            self.pulse=False
            return True
        return self.last
    @value.setter
    def value(self,v):
        self.last=v
    def deinit(self):
        del pins[self.p]

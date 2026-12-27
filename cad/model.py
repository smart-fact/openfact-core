"""Core fit trials in mm. Run in this folder with CadQuery 2.6.1."""
import cadquery as cq
from itertools import product

pin = 4.9
gap = 0.45
board_x = 12.5
matrix_x = -46
window_shift = (0, 0)  # replace with measured offset relative to the PCB
bolts = list(product((-60,60),(-20,20)))
mounts = list(product((-56,56),(-8,8)))

def block(w,h,d,x=0,y=0,z=0,r=0):
    item = cq.Workplane('XY').box(w,h,d,centered=(True,True,False))
    if r:
        item = item.edges('|Z').fillet(r)
    return item.translate((x,y,z))

def holes(part, points, diameter):
    return part.cut(cq.Workplane('XY').workplane(offset=-1).pushPoints(points).circle(diameter/2).extrude(20))

def export(name,part):
    assert part.val().isValid() and part.solids().size()==1
    cq.exporters.export(part,name+'.stl',tolerance=.025,angularTolerance=.12)
    print(name, 'volume in cm3', round(part.val().Volume()/1000,2))
    return part

# Flat front against the bed. Retain the parts from behind during fit trials.
face=block(128,50,5,r=5)
for x,w,h,aw,ah,offset in [(matrix_x,24,24,22,22,(0,0)),
                          (board_x,89.5,38,68,30,window_shift)]:
    face=face.cut(block(w+2*gap,h+2*gap,5,x,0,2,r=.6))
    face=face.cut(block(aw,ah,7,x+offset[0],offset[1],-1,r=1))
face=export('face',holes(face,bolts,3.4))

def back(height):
    return holes(holes(block(128,height,4,r=5),bolts,3.4),mounts,pin)

# Standoffs are separate so a header, breadboard or different PCB can be tried.
pico=back(50)
for x in [-39,39]:
    pico=pico.cut(block(19,28,6,x,0,-1,r=3))
for x,y in product((-23.5,23.5),(-5.7,5.7)):
    pico=pico.cut(block(3.5,2.8,6,x,y,-1,r=1.3))
# Leave the antenna end (+X) open between the fixing slots.
pico=export('pico-back',pico.cut(block(17,7,6,24,0,-1,r=1)))

tray=back(70)
for x in [-50,50]:
    tray=tray.cut(block(7,27,6,x,0,-1,r=2))
for x,y in product((-30,30),(-31,31)):
    tray=tray.cut(block(5,3,6,x,y,-1,r=1))
for x,y in product((-40,40),(-1,1)):
    tray=tray.union(block(11,2,5,x,29.5*y,4))
    tray=tray.union(block(2,10,5,45.5*(x/40),24.5*y,4))
tray=export('wukong-back',tray)
coupon=block(48,14,4,r=2)
for i,dia in enumerate([4.7,4.8,4.9,5.0,5.1]):
    coupon=holes(coupon,[(i*8-16,0)],dia)
export('pin-gauge',coupon.cut(block(3,4,6,-24,0,-1)))
for name,plate in [('pico',pico),('wukong',tray)]:
    assy=cq.Assembly(name='Core')
    assy.add(face,name='face',color=cq.Color(.2,.25,.26))
    assy.add(plate.translate((0,0,29)),name='rear',color=cq.Color(.3,.35,.36))
    for i,(x,y) in enumerate(bolts):
        spacer=cq.Workplane('XY').circle(3.1).circle(1.7).extrude(24).translate((x,y,5))
        assy.add(spacer,name='spacer'+str(i),color=cq.Color(.85,.43,.19))
    assy.export('core-'+name+'.step')

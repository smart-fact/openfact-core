# Core mounting trials

[Rotate the parts and separate the layers](https://openfact.co.uk/assets/lab/core.html). Measurements are in millimetres. The CAD assemblies show printed parts and spacers only. The viewer adds approximate electronics to illustrate orientation. Verify dimensions with your particular modules and leads.

1. Print **pin-gauge.stl** first. With the notch on the left the bores are 4.7, 4.8, 4.9, 5.0 and 5.1 on 8 mm centres. Try a spare Technic pin gently. Adjust pin in model.py for your printer. These are straight holes without retaining lips.
2. Print **face.stl** flat front down. The 128 × 50 × 5 plate has rear seats for the 24 mm Chain and the 89.5 × 38 module, with 0.45 clearance per side. It assumes centred active areas. Measure the offset, cable exits, flex and glass before inserting the screen. Adjust window_shift or the pocket if needed. Keep pressure off the glass and flex. Test with paper templates first.
3. Choose **pico-back.stl** (128 × 50) for the direct Pico, or **wukong-back.stl** (128 × 70) for the optional carrier. The breadboard stays on the bench. The direct plate has trial slots on a 47 × 11.4 pattern for M2 nylon fixings with insulating standoffs. Orient USB towards the left from the front, antenna towards the open slot. Check for header clearance and leave room for signal wires. The carrier version has guides and tie slots. Confirm cables and controls remain accessible.
4. The shared pattern is four 3.4 through holes at (±60, ±20) from centre. Try four M3 fixings and 24 mm spacers, increasing length to clear cables. Rear mounting holes are at (±56, ±8). These patterns let a rack or fixed scale base accept either back. Leave the weighing deck mechanically independent.

These are open bench samples. The seats locate components for fit tests. There are no permanent display retainers, strain relief or protective covers. Support the electronics during tests. Do not hang a loaded station from untested pins.

## Rebuild

From this directory, install cadquery 2.6.1 and trimesh 5.2.6 in a Python 3.11 environment. Run the following commands.

```sh
python model.py
python check.py
npm install --no-save three@0.180.0 esbuild@0.25.10
node viewer.cjs core.html
```

The generator checks for one valid solid per part. The mesh test checks closed volume, winding and positive volume. The STEP pairs import into a CAD editor. Update the diagram parameters in view.js if board placement changes. The viewer bundles Three.js with its licence.

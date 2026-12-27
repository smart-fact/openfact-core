# Shared station display

[Try the two layouts](https://openfact.co.uk/displays/) or open [preview.html](preview.html) locally in a browser. Append `?station=box` to start with the scale. All examples use fictional jobs. The preview is an interaction study. Fonts, timings, extra job fields and optional layouts can differ from the firmware.

The proposed 128 × 50 mm front panel holds a single M5Stack Chain RGB U218 beside a landscape Waveshare WAV-12956. The Chain case is 24 × 24 × 16 mm and the visible e-paper area is 66.89 × 29.05 mm. Check PCB, fastener and cable clearances before printing. Keep the scale display on the fixed base so its wires cannot load the weighing deck. No production drawing or verified enclosure is included.

## CircuitPython interface

The [clipboard dock](https://github.com/smart-fact/openfact-clipboard-dock/tree/main/Pico) includes a pinned copy, wiring table, job renderer, bench tests and optional UDP companion. Its standalone build needs no second checkout. The [box station](https://github.com/smart-fact/openfact-box-station) currently demonstrates the interaction in a browser using simulated net mass. A physical scale adapter remains to be built.

Copy the two files in circuitpython/ into lib/ when starting a new Pico 2 W project. Use the dock wiring. Neither driver implements work order rules.

* `chainrgb.Chain().start()` enumerates a single U218 on GP8/GP9 by default (GP0/GP1 with the optional wukong setting) and checks the returned buffer. Keep that instance and call `draw(pixels)` with 64 RGB565 integers in row order. The U193 Puzzle uses a different interface.
* `panel.Panel().show(data, service)` takes a 4,736-byte monochrome framebuffer and a short callback that services other devices during BUSY. Retain the instance between updates. For landscape pixel (x, y) the byte is `(295 - x) * 16 + y // 8`. Clear bit `7 - y % 8` for black. Use only the V2-compatible monochrome controller. Call `sleep()` when idle.

Change the drivers here first, then refresh and test the dock snapshot. The preview is published from this directory as /assets/lab/display.html. Keep the M5Stack and Waveshare notices with copies. Neither physical configuration has been validated.

Run `node test-preview.cjs` here to exercise both browser modes. After copying updated drivers, run `python3 check-copy.py ../../openfact-clipboard-dock` to verify the snapshot, update the Core commit in the dock README and rerun the Pico checks.
See the [Core build](../) for a complete terminal with the Pico, carrier choices and interchangeable profiles.

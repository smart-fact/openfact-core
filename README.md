# OpenFACT Core

Build a USB-powered terminal for a workbench. A Raspberry Pi Pico 2 W runs CircuitPython, a 2.9 inch Waveshare holds job details and one M5Stack Chain RGB shows immediate feedback. The breadboard is a passive wiring aid. The WuKong 2040 is an alternative carrier.

[Guide and downloads](https://openfact.co.uk/core/) · [Parts and pin map](hardware/) · [3D fit samples](cad/) · [Order Check simulator](simulator/order-check.html)

## First boot

1. Review the [wiring and power checks](hardware/). Start with a headered Pico 2 W on a breadboard. Back up CIRCUITPY and use the [matching CircuitPython UF2](https://circuitpython.org/board/raspberry_pi_pico2_w/). Verify the panel is a monochrome V2-compatible module before connecting it.
2. Download the [combined CIRCUITPY ZIP](https://openfact.co.uk/assets/downloads/openfact-core-pico.zip) or run the builder below. Extract on your computer. Copy the contents to CIRCUITPY, with code.py last. The firmware directory alone omits shared drivers. No extra library bundle is needed.
3. Keep OPENFACT_CARRIER set to breadboard for direct GP8/GP9 wiring. Only select wukong after moving the Chain to GP0/GP1 and verifying the carrier supply. Edit settings.toml only on the device. The package generator always writes offline defaults and never imports your local settings. Unplug and reconnect after configuration changes so boot.py sets the correct USB interfaces.
4. Start in diagnostics. Check the e-paper and matrix against the console. Optional CircuitPython Wi-Fi settings enable automatic connection and a link indicator. No account or network is required. Keep real credentials off Git.

| OPENFACT_PROFILE | Setup | Expected behaviour |
| --- | --- | --- |
| diagnostics | Core alone | Carrier, Wi-Fi link and Chain readback. A cyan pattern confirms the matrix can draw |
| order-check | [PC bridge](https://github.com/smart-fact/openfact-integrations#order-check) and keyboard or scanner | Re-read a local CSV on every scan. The result expires after 30 seconds |
| clipboard-dock | Combined ZIP, PaHub and three RFID2 readers | [Dock workflow](https://github.com/smart-fact/openfact-clipboard-dock/tree/main/Pico), including local sample tags and optional isolated Wi-Fi tests |

The order bridge uses the second USB serial interface. The computer hosts the scanner. A direct USB-A scanner port, physical scale reader and SmartFACT Floor connection are outside this build. The [box layout](https://openfact.co.uk/assets/lab/display.html?station=box) uses simulated readings. Do not use these tests to authorise production. E-paper retains stale information without power.

## Assemble and test

Use Python 3.9+ in a clean checkout. The builder copies a fixed list of source and licence files. The small package includes diagnostics and Order Check. Use the second command for all three profiles with a matching dock checkout.

```sh
python3 build.py core.zip
python3 build.py core-with-dock.zip --dock ../openfact-clipboard-dock
CP=/path/to/circuitpython-unix sh tests/run.sh ../openfact-clipboard-dock
node display/test-preview.cjs
node test-line.cjs
node test-workstation.cjs
```

Run the shell test without a dock path to check just the two standalone profiles. Tests exercise the unpacked entry point, framing, ageing, disconnects and screen data on both simulated pin maps with CircuitPython Unix 11.0.1. USB, Wi-Fi, pins, SPI, I²C, UART and timing are simulated. Verify the actual board, current, refresh, cable clearance and RF behaviour before mounting.

## Other Core resources

The following section records the D1 bench protocol used by the [clipboard dock](https://github.com/smart-fact/openfact-clipboard-dock). The C++ implementation remains in the dock repository in `dock.h`. There is no shared runtime dependency.

## D1 reader observation

One ASCII datagram per observation on UDP port 47832. Use exactly one space between fields and no terminator. The reader broadcasts approximately twice per second.

```text
D1 2 01020305
```

The fields are the literal version D1, a one-digit bay number from 1 to the configured rack size (3 or 5), then a value.

| Value | Meaning |
| --- | --- |
| 8, 14 or 20 upper-case hexadecimal characters | Tag identifier, preserving leading zeroes |
| `NONE` | No recent tag detection. Occupancy unknown |
| `CHECK` | Unstable or ambiguous reading |
| `FAULT` | Reader fault |

The receiver uses arrival time. Five seconds of silence makes the bay OFFLINE. A tag observed in two live bays produces CHECK BOTH in both rows. The host supplies job numbers and holds locally. An unknown tag yields UNPAIRED.

[Example sequence](observations.json) uses milliseconds relative to the start of a three-bay test. A null packet advances time without sending anything. The expected rows use the default dock job table.

Use a single dock on an isolated test network. D1 has no authentication, encryption, sequence number or device identity. Packets can be lost, duplicated or reordered. Never use raw tag data as an access credential or infer machine commands from observations.

## Station protocol

[station](station/README.md) describes how a station talks to a server: signed calls, status with its confirmation, and events that survive an outage. It has a client in JavaScript and one in Python, a schema with examples, and connection tests for a station of your own. A station still works without a server.

## Licence

Software is under the Apache License 2.0 and hardware designs under CERN-OHL-P-2.0. [LICENSING.md](LICENSING.md) says which covers what, and whose the other parts are. This is experimental work and comes without a warranty. [OpenFACT project guide](https://openfact.co.uk/)

## Workstation events

Run node test-workstation.cjs. The workstation.cjs module mirrors Workstation/app/terminal.cjs in openfact-tabletop-factory. Use create(true) for the connected simulation. Each event carries seq, UTC timestamp, source, operator, job, station, phase and status. Stage counts confirmed operations for this job. Timing fields work_ms, pause_ms and problem_ms accumulate separately per operation. The started event includes wait_ms from the latest accepted identification. Count only completed events. Scale events carry their own box_job, net_g, gross_g and estimated parts.

## Archived connected factory trial

`line.cjs` contains the browser trial's in-memory state machine. Run `node test-line.cjs` with Node.js 20 or newer. The trial uses one selected job, an independent route position for each job and a separate count for each tote. The three-bay example starts on job 14284 with 14 parts in tote 014 and 10 parts in tote 015. Trial assignments are separate from the box-only example.

The local JSON Lines export records one object per action. Each includes a one-based `seq`, UTC ISO timestamp `utc`, selected `job`, `type`, accepted arrival count `stage`, dashboard `status` and human-readable `summary`. Use structured fields for processing.

| Type | Additional fields |
| --- | --- |
| `dock.selected` | Synthetic `packet` in D1 format and local `hold` flag |
| `station.arrival` | Accepted `station` |
| `station.rejected` | Attempted `station` and `reason` |
| `scale.reading` | `box`, assigned `box_job`, `gross_g`, `tare_g`, `net_g` and `parts`, or null for an uncertain count |

The packet illustrates a clipboard selection. The simulator does not open a socket or emulate periodic radio reports. A material change updates the observed tote even if the selected job differs. A new selection preserves the latest scale reading. The state prioritises holds, wrong totes and weight discrepancies over route progress. REVIEW requires three accepted stations in order, a matching tote and the expected count. There is no automatic release.

The [main project](https://github.com/smart-fact/openfact) embeds a copy of this module for offline use. Keep the copies identical when rebuilding. The [integration example](https://github.com/smart-fact/openfact-integrations) independently checks a captured session.

## Station display

[Shared display](display/) contains the U218 and WAV-12956 CircuitPython drivers, the offline dock and box simulator, and a check for the standalone dock copy. [Try the display online](https://openfact.co.uk/displays/).

# OpenFACT Core

This repository records the D1 bench protocol used by the [clipboard dock](https://github.com/smart-fact/openfact-clipboard-dock). The C++ implementation remains in the dock repository in `dock.h`. There is no shared runtime dependency.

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

## Release status

Local development material. No open licence has been assigned yet. [OpenFACT project guide](https://openfact.co.uk/)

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

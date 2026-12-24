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

## Release status

Local development material. No open licence has been assigned yet. [OpenFACT project guide](https://openfact.co.uk/)

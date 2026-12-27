# Core bench wiring

Start unplugged. Use **one** USB data and power path to a headered Raspberry Pi Pico 2 W. The initial circuit uses a passive breadboard for distribution. No battery, motor driver or extra breadboard supply is required. Check for gaps along split rails and confirm ground continuity before powering anything. Keep the 5 V and 3.3 V rails separate. Never feed 5 V to a GPIO or connect an external supply to VBUS alongside USB.

## Parts for one bench

| Qty | Part | Purpose |
| --- | --- | --- |
| 1 | Raspberry Pi Pico 2 W with headers | CircuitPython controller with Wi-Fi |
| 1 | USB data cable and adequately rated USB port | Programming, power and optional order bridge |
| 1 | Solderless breadboard with jumper wires | Passive fan-out. Allow space both sides of the Pico |
| 1 | Waveshare WAV-12956, 2.9 inch monochrome 296 × 128 V2-compatible module | Landscape e-paper, SPI. Check the controller version before using the waveforms |
| 1 | Matching eight-wire display lead and jumpers | Eight connections to the breadboard |
| 1 | M5Stack Chain RGB U218 | UART, one matrix. Puzzle uses a different protocol |
| 1 | Grove to four male jumper lead, e.g. M5Stack A096 | J1 input of the Chain. Follow labels, not cable colours |
| Optional | ELECFREAKS WuKong 2040 | Alternate carrier requiring separate checks below |

## Connections

Use Pico GPIO names, with physical header numbers in brackets. Check the plug orientation on the actual module. The Chain and the RFID hub use different buses despite similar plugs.

| Connection | Direct Pico / breadboard | WuKong trial |
| --- | --- | --- |
| Waveshare VCC, GND | 3V3 OUT (36), GND | Same rails, verify access |
| CLK, DIN | GP2 (4), GP3 (5) | Same |
| DC, CS | GP4 (6), GP5 (7) | Same |
| RST, BUSY | GP6 (9), GP7 (10) | Same |
| Chain J1 RX, TX | GP8 TX (11), GP9 RX (12) | GP0 TX (1), GP1 RX (2) |
| Chain VCC, GND | USB 5 V VBUS (40), GND | Verify a regulated 5 V path and common GND first |
| Optional PaHub SDA, SCL | GP16 (21), GP17 (22) | Check the carrier I²C socket pinout and voltage first |

Leave the Chain output empty. Use 3.3 V logic. For the three-bay profile, follow the [dock instructions](https://github.com/smart-fact/openfact-clipboard-dock/tree/main/Pico) and verify the hub pull-ups before connecting the Pico. Leave it disconnected for the other profiles.

## Power and checks

1. Verify the board marking and controller revision. Check the USB cable with just the Pico. Identify the serial console and confirm CIRCUITPY mounts.
2. With power off, wire the panel. Launch diagnostics. With no matrix, expect CHECK CHAIN. Confirm the panel actually refreshes and the screen is legible.
3. Unplug, wire the Chain, then reconnect. Expect CHAIN OK and a cyan symbol. Check both results, including the screen orientation. Matrix brightness starts at 15%. That setting is not a power limit.
4. Measure peak current and rail voltage under simultaneous Wi-Fi, display refresh and matrix operation. Compare with the ratings of the port, cable, rails and any carrier. Check against the Pico data sheet recommendation of under 300 mA external draw from 3V3 OUT. The Chain draws from 5 V. Stop on heating, resets or voltage sag. Add readers only after this check and repeat under full load.
5. A WuKong is optional. Its buzzer shares GP9. Move both UART wires and select the wukong profile before applying power. Confirm the particular board revision, rail selection, USB access and Pico 2 W clearance. Do not assume a servo header supplies regulated USB 5 V. Do not fit a cell for this trial. Until these checks pass, use the direct wiring.

An unplugged e-paper module can still show a job. Check the live matrix, connection and original order system before relying on any result. The sample builds cannot authorise work.

## Reference drawings

* [Pico 2 W data sheet](https://pip-assets.raspberrypi.com/categories/1088-raspberry-pi-pico-2-w/documents/RP-008304-DS-4-pico-2-w-datasheet.pdf)
* [Waveshare 2.9 inch module](https://www.waveshare.com/wiki/2.9inch_e-Paper_Module_Manual)
* [M5Stack Chain RGB](https://docs.m5stack.com/en/chain/Chain_RGB)
* [WuKong 2040](https://wiki.elecfreaks.com/en/pico/extension-module/wukong2040-pico/)

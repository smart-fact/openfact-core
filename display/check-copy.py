"""Check the standalone Pico snapshot against this checkout of OpenFACT Core."""
from pathlib import Path
import sys
here = Path(__file__).resolve().parent
target = Path(sys.argv[1]) / 'Pico'
for file in ['circuitpython/panel.py', 'circuitpython/chainrgb.py', 'M5Chain-LICENSE.txt']:
    src = here / file
    dest = target / ('pico/lib' if file.endswith('.py') else '') / src.name
    if src.read_bytes() != dest.read_bytes():
        raise SystemExit('Different driver or licence in ' + str(dest))
print('Dock display drivers and licence match Core')

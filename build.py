"""Assemble a clean CIRCUITPY source tree without reading device secrets."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
import argparse

base = Path(__file__).resolve().parent
parser = argparse.ArgumentParser()
parser.add_argument('output', type=Path)
parser.add_argument('--dock', type=Path, help='Optional openfact-clipboard-dock checkout')
args = parser.parse_args()
files = {'lib/'+name:base/'display/circuitpython'/name for name in ('chainrgb.py','panel.py')}
files['LICENSE'] = base/'LICENSE'
files['M5Chain-LICENSE.txt'] = base/'display/M5Chain-LICENSE.txt'
for name in ('code.py','boot.py','lib/terminal.py'):
    files[name] = base/'firmware'/name
if args.dock:
    lib = args.dock/'Pico/pico/lib'
    for name in ('clipboard','reader','jobs','station','screens','link'):
        files['lib/'+name+'.py'] = lib/(name+'.py')
    for name in ('chainrgb.py','panel.py'):
        if (lib/name).read_bytes() != files['lib/'+name].read_bytes():
            raise SystemExit('Incompatible driver snapshot: '+name)
# The installed copy may contain real Wi-Fi credentials, including in comments.
# Never read settings from the working tree when making a distributable ZIP.
defaults = ('# Edit on the device only. Unplug and reconnect after changing profiles.\n'
            'OPENFACT_PROFILE = "diagnostics"\n'
            'OPENFACT_CARRIER = "breadboard"\n')
with ZipFile(args.output,'w',ZIP_DEFLATED) as archive:
    archive.writestr('settings.toml', defaults)
    for name,src in files.items():
        archive.write(src,name)
print('Built',args.output,sorted([*files,'settings.toml']))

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
files['M5Chain-LICENSE.txt'] = base/'display/M5Chain-LICENSE.txt'
for name in ('code.py','boot.py','settings.toml','lib/terminal.py'):
    files[name] = base/'firmware'/name
if args.dock:
    lib = args.dock/'Pico/pico/lib'
    for name in ('clipboard','reader','jobs','station','screens','link'):
        files['lib/'+name+'.py'] = lib/(name+'.py')
    for name in ('chainrgb.py','panel.py'):
        if (lib/name).read_bytes() != files['lib/'+name].read_bytes():
            raise SystemExit('Incompatible driver snapshot: '+name)
if any(s.strip() and not s.strip().startswith(('#','OPENFACT_PROFILE =','OPENFACT_CARRIER ='))
       for s in files['settings.toml'].read_text().splitlines()):
    raise SystemExit('Package only a clean settings template')
with ZipFile(args.output,'w',ZIP_DEFLATED) as archive:
    for name,src in files.items():
        archive.write(src,name)
print('Built',args.output,sorted(files))

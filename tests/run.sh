#!/bin/sh
# From openfact-core, CP=/path/to/circuitpython-unix sh tests/run.sh [dock checkout]
set -eu
python3 tests/test_package.py
dir=$(mktemp -d)
if [ "$#" -eq 1 ]; then
    python3 build.py "$dir/core.zip" --dock "$1"
    profiles='diagnostics order-check clipboard-dock'
else
    python3 build.py "$dir/core.zip"
    profiles='diagnostics order-check'
fi
unzip -q "$dir/core.zip" -d "$dir"
cp -R tests/sim tests/profiles.py "$dir/"
cd "$dir"
for carrier in breadboard wukong; do
    for profile in $profiles; do
        OPENFACT_CARRIER=$carrier OPENFACT_PROFILE=$profile "${CP:-circuitpython-unix}" profiles.py
    done
done

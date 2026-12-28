"""A distribution must be independent of the builder's device settings."""
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from zipfile import ZipFile
from unittest import TestCase, main


class Package(TestCase):
    def test_build_uses_only_public_defaults(self):
        root = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as d:
            build = Path(d)
            for name in ('build.py', 'LICENSE'):
                shutil.copyfile(root / name, build / name)
            for folder in ('firmware', 'display'):
                shutil.copytree(root / folder, build / folder)
            local = build / 'firmware/settings.toml'
            local.write_text('# test-marker\nCIRCUITPY_WIFI_PASSWORD = "test-marker"\n')
            dest = build / 'core.zip'
            subprocess.run([sys.executable, build / 'build.py', dest], check=True)
            with ZipFile(dest) as archive:
                self.assertEqual(archive.namelist().count('settings.toml'), 1)
                self.assertEqual(archive.read('LICENSE'), (root / 'LICENSE').read_bytes())
                contents = archive.read('settings.toml')
                self.assertIn(b'OPENFACT_PROFILE = "diagnostics"', contents)
                self.assertIn(b'OPENFACT_CARRIER = "breadboard"', contents)
                self.assertNotIn(b'test-marker', contents)
                self.assertNotIn(b'WIFI', contents)


if __name__ == '__main__':
    main()

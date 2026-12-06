"""scripts/build-point-kit.py: the same commit gives the same bytes, the register accepts the manifest,
and the scripts archive holds what the bootstrap and both installer phases run."""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SPEC = importlib.util.spec_from_file_location('build_point_kit', os.path.join(ROOT, 'scripts', 'build-point-kit.py'))
kit = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(kit)
COMMIT = 'abcdef0' + '1' * 33


class PointKit(unittest.TestCase):
    def build(self, directory, out):
        runtime = os.path.join(directory, 'edge-runtime.zip')
        with open(runtime, 'wb') as handle:
            handle.write(b'runtime' * 400)
        return kit.build(runtime, COMMIT, os.path.join(directory, out))

    def test_deterministic_and_accepted_by_the_register(self):
        with tempfile.TemporaryDirectory() as directory:
            first = self.build(directory, 'a')
            second = self.build(directory, 'b')
            self.assertEqual(first, second)
            self.assertEqual(first['scripts']['file'], 'point-scripts-abcdef0.zip')
            check = (
                "import('./apps/pos-desktop/point-kit.mjs').then(async (m) => {"
                " const fs = await import('node:fs');"
                " const kit = m.parseKitManifest(JSON.parse(fs.readFileSync(process.argv[1], 'utf8')));"
                " process.stdout.write(kit.sourceCommit); })"
            )
            result = subprocess.run(
                ['node', '-e', check, os.path.join(directory, 'a', 'point-kit.json')],
                cwd=ROOT, capture_output=True, text=True, check=True,
            )
            self.assertEqual(result.stdout, COMMIT)

    def test_scripts_archive_holds_both_phases_and_the_gateway(self):
        with tempfile.TemporaryDirectory() as directory:
            manifest = self.build(directory, 'a')
            with zipfile.ZipFile(os.path.join(directory, 'a', manifest['scripts']['file'])) as archive:
                names = set(archive.namelist())
            for name in (
                'install-point-server.ps1',
                'install-native-foundation.ps1',
                'install-point-services.ps1',
                'install-identity-rotation.ps1',
                'kitchen-lan-gateway.mjs',
                'kitchen-lan-check.mjs',
                'lan-route-profiles.mjs',
                'install-edge-backup.ps1',
                'install-point-backup.ps1',
                'update-runtime-head-031.ps1',
                'native-edge-backup-ledger.json',
            ):
                self.assertIn(name, names)
            self.assertFalse([n for n in names if '/' in n or not (n.endswith(('.ps1', '.mjs')) or n in kit.DATA_FILES)])

    def test_refuses_a_short_commit(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime = os.path.join(directory, 'r.zip')
            open(runtime, 'wb').close()
            with self.assertRaises(SystemExit):
                kit.build(runtime, 'abc', directory)


if __name__ == '__main__':
    sys.exit(0 if unittest.main(exit=False).result.wasSuccessful() else 1)

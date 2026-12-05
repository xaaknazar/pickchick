import importlib.util
import json
import pathlib
import posixpath
import re
import shutil
import subprocess
import tempfile
import unittest
import zipfile


SCRIPT = pathlib.Path(__file__).resolve().parents[2] / 'scripts/build-windows-edge-runtime.py'
spec = importlib.util.spec_from_file_location('windows_edge_package', SCRIPT)
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


class WindowsEdgePackageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = pathlib.Path(self.temp.name)
        self.source = self.base / 'source'
        self.root = self.source / 'services/edge'
        self.package(self.root, '@pickchick/edge', '0.1.0', {'foo': '1', 'bar': '1'})
        (self.root / 'dist').mkdir()
        (self.root / 'dist/index.js').write_text(
            "import foo from 'foo'; import bar from 'bar'; console.log(foo + ':' + bar);\n"
        )
        sync = self.source / 'packages/pos-order-sync'
        self.package(sync, '@pickchick/pos-order-sync', '0.1.0', {'bar': '1', 'sync-only': '1'})
        (sync / 'dist').mkdir()
        (sync / 'dist/index.js').write_text(
            "import only from 'sync-only'; import bar from 'bar'; console.log(only + ':' + bar);\n"
        )
        transport = self.source / 'packages/fulfillment-transport'
        self.package(transport, '@pickchick/fulfillment-transport', '0.1.0', {'sync-only': '1'})
        (transport / 'dist').mkdir()
        (transport / 'dist/index.js').write_text(
            "import only from 'sync-only'; console.log(only);\n"
        )
        self.package(self.source / 'node_modules/sync-only', 'sync-only', '1', value='sync-only')
        self.package(self.source / 'node_modules/bar', 'bar', '1', value='root-v1')
        foo = self.source / 'node_modules/foo'
        self.package(foo, 'foo', '1', {'bar': '2'})
        (foo / 'index.js').write_text("import bar from 'bar'; export default bar;\n")
        self.package(foo / 'node_modules/bar', 'bar', '2', value='nested-v2')
        for relative in builder.ADMIN_FILES:
            file = self.source / relative
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text('// packaged admin fixture\n')
        migration = self.source / 'db/edge/migrations/001_edge.sql'
        migration.parent.mkdir(parents=True)
        migration.write_text('SELECT 1;\n')

    def tearDown(self):
        self.temp.cleanup()

    def package(self, path, name, version, dependencies=None, value=None):
        path.mkdir(parents=True)
        (path / 'package.json').write_text(json.dumps({
            'name': name, 'version': version, 'type': 'module', 'main': 'index.js',
            'dependencies': dependencies or {},
        }))
        if value:
            (path / 'index.js').write_text('export default ' + json.dumps(value) + ';\n')

    def build(self, name='output'):
        return builder.build_package(self.source, self.base / name, 'a' * 40)

    def test_version_resolution_reproducibility_and_private_file_exclusion(self):
        (self.root / '.local').mkdir()
        (self.root / '.local/private.json').write_text('DO_NOT_PACKAGE')
        first = self.build()
        second = self.build('second')
        self.assertEqual(first['sha256'], second['sha256'])
        result = subprocess.run(['node', 'dist/index.js'], cwd=self.base / 'output',
                                capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout.strip(), 'nested-v2:root-v1')
        worker = subprocess.run(['node', 'node_modules/@pickchick/pos-order-sync/dist/index.js'],
                                cwd=self.base / 'output', capture_output=True, text=True, check=True)
        self.assertEqual(worker.stdout.strip(), 'sync-only:root-v1')
        transport = subprocess.run(['node', 'node_modules/@pickchick/fulfillment-transport/dist/index.js'],
                                   cwd=self.base / 'output', capture_output=True, text=True, check=True)
        self.assertEqual(transport.stdout.strip(), 'sync-only')
        with zipfile.ZipFile(first['archive']) as archive:
            self.assertIsNone(archive.testzip())
            self.assertFalse(any('.local' in name for name in archive.namelist()))
            self.assertTrue(all((entry.external_attr >> 16) & 0o170000 != 0o120000
                                for entry in archive.infolist()))

    def test_manifest_pins_every_file_the_pos_sync_installer_requires(self):
        # install-native-pos-sync.ps1 refuses a runtime whose manifest misses one of these files
        # ('Required sync administration file is not pinned in the manifest').
        installer = (SCRIPT.parents[1] / 'infra/windows/install-native-pos-sync.ps1').read_text()
        listed = re.search(r"foreach \(\$relative in @\(([^)]*)\)\) \{\s*\n\s*if \(@\(\$manifest\.files", installer)
        self.assertIsNotNone(listed)
        required = re.findall(r"'([^']+)'", listed.group(1))
        self.assertEqual(len(required), 6)
        # Files the installer itself runs before the manifest check, and the operator guide.
        shipped = required + ['infra/windows/install-native-pos-sync.ps1',
                              'infra/windows/inspect-native-ssh.ps1',
                              'infra/windows/native-pos-sync.md',
                              'infra/windows/pos-sync-backlog.mjs', 'scripts/edge-migrate.mjs']
        for relative in shipped:
            self.assertIn(relative, builder.ADMIN_FILES)
            self.assertTrue((SCRIPT.parents[1] / relative).is_file(), relative)
        self.build()
        manifest = json.loads((self.base / 'output/runtime-manifest.json').read_text())
        pinned = {entry['path'] for entry in manifest['files']}
        for relative in shipped:
            self.assertIn(relative, pinned)
            entry = next(entry for entry in manifest['files'] if entry['path'] == relative)
            self.assertRegex(entry['sha256'], '^[a-f0-9]{64}$')
        # Every relative import of the shipped POS sync modules is shipped too.
        for relative in required:
            if not relative.endswith('.mjs'):
                continue
            text = (SCRIPT.parents[1] / relative).read_text()
            for imported in re.findall(r"from '(\./[^']+)'", text):
                target = str(pathlib.PurePosixPath(relative).parent / imported[2:])
                self.assertIn(target, builder.ADMIN_FILES, relative + ' imports ' + imported)

    def test_ships_the_cutover_owner_tools_with_everything_they_import(self):
        # Master runbook steps 3, 6, 7, 10 and section 9 run these from the RC-edge package
        # (lead decision 07.11 item 2 adds pos-sales-sync-release.mjs).
        repo = SCRIPT.parents[1]
        tools = ['scripts/pos-sales-setup.mjs', 'infra/windows/pos-sales-upgrade-db.mjs',
                 'infra/windows/kds-upgrade-db.mjs', 'infra/windows/kds-switch.mjs',
                 'infra/windows/pos-sales-sync-release.mjs',
                 # Issue #312 step 4: backlog report before the first POS sync Install.
                 'infra/windows/pos-sync-backlog.mjs',
                 # Lane bo-ui: the roster scripts of backoffice-p1-cutover.md run on the server.
                 'scripts/staff-roster-apply.mjs', 'scripts/staff-pin-batch.mjs',
                 'scripts/edge-staff-id.mjs',
                 # ADR-0017: edge 029 upgrade, its grants and the terminal link owner tool;
                 # edge-runtime-grants.mjs imports kaspi-pos-grants.mjs.
                 'infra/windows/kaspi-pos-upgrade-db.mjs', 'infra/windows/kaspi-pos-grants.mjs',
                 'infra/windows/edge-runtime-grants.mjs', 'scripts/kaspi-terminal-setup.mjs',
                 # ADR-0020: edge 030 upgrade (cash desk pairing by code).
                 'infra/windows/pos-pairing-upgrade-db.mjs',
                 # Register settings: edge 031 upgrade of a running point and its grant modules.
                 'infra/windows/register-settings-upgrade-db.mjs',
                 'infra/windows/register-settings-grants.mjs',
                 'infra/windows/menu-sync-worker-grants.mjs',
                 # POS discounts: edge 032 upgrade of a running point.
                 'infra/windows/pos-discounts-upgrade-db.mjs',
                 # Final withdrawal at cash shift close: edge 033 upgrade and its one grant.
                 'infra/windows/cash-shift-withdrawal-upgrade-db.mjs',
                 'infra/windows/cash-shift-withdrawal-grants.mjs',
                 # Wolt, the third aggregator: edge 034 upgrade (no grant).
                 'infra/windows/wolt-upgrade-db.mjs',
                 # Staff roster from the back office: edge 035 upgrade and its grants.
                 'infra/windows/staff-roster-upgrade-db.mjs',
                 'infra/windows/staff-roster-grants.mjs',
                 # Attendance from the cash desk: edge 036 upgrade and its grants.
                 'infra/windows/personal-shifts-upgrade-db.mjs',
                 'infra/windows/personal-shifts-grants.mjs',
                 # Event journal: edge 037 upgrade and the module of the runtime rights it uses.
                 'infra/windows/event-journal-upgrade-db.mjs',
                 'infra/windows/event-journal-grants.mjs',
                 # Receipt texts of the point settings: edge 038 upgrade (no grant).
                 'infra/windows/receipt-texts-upgrade-db.mjs']
        # Workspace packages of the runtime closure: the build roots and their dependencies.
        workspace = {}
        for manifest in [*repo.glob('packages/*/package.json'), *repo.glob('services/*/package.json')]:
            data = json.loads(manifest.read_text())
            workspace[data['name']] = sorted(name for name in data.get('dependencies', {})
                                             if name.startswith('@pickchick/'))
        closure, queue = set(), list(builder.BUILD_ROOTS)
        while queue:
            name = queue.pop()
            if name not in closure:
                closure.add(name)
                queue.extend(workspace[name])
        for relative in tools:
            self.assertIn(relative, builder.ADMIN_FILES)
            text = (repo / relative).read_text()
            # Static imports and the dynamic import('...') the operator scripts load at run time.
            for imported in re.findall(r"from '([^']+)'|import\('([^']+)'\)", text):
                imported = imported[0] or imported[1]
                if imported.startswith('.'):
                    target = posixpath.normpath(posixpath.join(posixpath.dirname(relative), imported))
                    self.assertIn(target, builder.ADMIN_FILES, relative + ' imports ' + imported)
                elif imported.startswith('@pickchick/'):
                    self.assertIn(imported, closure, relative + ' imports ' + imported)
                else:
                    self.assertTrue(imported.startswith('node:'), relative + ' imports ' + imported)
        self.build()
        manifest = json.loads((self.base / 'output/runtime-manifest.json').read_text())
        pinned = {entry['path'] for entry in manifest['files']}
        for relative in tools:
            self.assertIn(relative, pinned)

    def test_ships_every_edge_migration_with_the_bytes_the_cutover_tools_pin(self):
        # The builder copies db/edge/migrations whole, so edge 028 (the desk number, CR pos-7
        # section 2 p.5) needs no list change. The manifest pins every migration of the repository
        # with the bytes that the backup ledger and the guarded C4 tools (026, 027, 028) accept.
        repo = SCRIPT.parents[1]
        shutil.rmtree(self.source / 'db/edge/migrations')
        shutil.copytree(repo / 'db/edge/migrations', self.source / 'db/edge/migrations')
        self.build()
        manifest = json.loads((self.base / 'output/runtime-manifest.json').read_text())
        prefix = 'db/edge/migrations/'
        pinned = {entry['path'][len(prefix):]: entry['sha256'] for entry in manifest['files']
                  if entry['path'].startswith(prefix)}
        names = sorted(path.name for path in (repo / prefix).glob('*.sql'))
        self.assertEqual(sorted(pinned), names)
        ledger = json.loads((repo / 'infra/windows/native-edge-backup-ledger.json').read_text())
        self.assertEqual([row['version'] for row in ledger], names[:len(ledger)])
        for row in ledger:
            self.assertEqual(pinned[row['version']], row['checksum'], row['version'])
        tools = {name: (repo / 'infra/windows' / name).read_text()
                 for name in ('pos-sales-upgrade-db.mjs', 'kds-upgrade-db.mjs', 'kaspi-pos-upgrade-db.mjs',
                              'pos-pairing-upgrade-db.mjs', 'register-settings-upgrade-db.mjs',
                              'pos-discounts-upgrade-db.mjs', 'cash-shift-withdrawal-upgrade-db.mjs',
                              'wolt-upgrade-db.mjs', 'staff-roster-upgrade-db.mjs',
                              'personal-shifts-upgrade-db.mjs', 'event-journal-upgrade-db.mjs',
                              'receipt-texts-upgrade-db.mjs')}
        for tool, constant, migration in (
                ('pos-sales-upgrade-db.mjs', 'POS_SALES_SHA256', '026_edge_pos_sales.sql'),
                ('kds-upgrade-db.mjs', 'KDS_SHA256', '027_edge_kds_foundation.sql'),
                ('pos-sales-upgrade-db.mjs', 'DESK_NUMBER_SHA256', '028_edge_pos_desk_number.sql'),
                ('kaspi-pos-upgrade-db.mjs', 'KASPI_POS_SHA256', '029_edge_kaspi_pos.sql'),
                ('pos-pairing-upgrade-db.mjs', 'KASPI_POS_SHA256', '029_edge_kaspi_pos.sql'),
                ('pos-pairing-upgrade-db.mjs', 'POS_PAIRING_SHA256', '030_edge_pos_pairing.sql'),
                ('register-settings-upgrade-db.mjs', 'POS_PAIRING_SHA256', '030_edge_pos_pairing.sql'),
                ('register-settings-upgrade-db.mjs', 'REGISTER_SETTINGS_SHA256',
                 '031_edge_register_settings.sql'),
                ('pos-discounts-upgrade-db.mjs', 'REGISTER_SETTINGS_SHA256',
                 '031_edge_register_settings.sql'),
                ('pos-discounts-upgrade-db.mjs', 'POS_DISCOUNTS_SHA256', '032_edge_pos_discounts.sql'),
                ('cash-shift-withdrawal-upgrade-db.mjs', 'POS_DISCOUNTS_SHA256',
                 '032_edge_pos_discounts.sql'),
                ('cash-shift-withdrawal-upgrade-db.mjs', 'CASH_SHIFT_WITHDRAWAL_SHA256',
                 '033_edge_cash_shift_final_withdrawal.sql'),
                ('wolt-upgrade-db.mjs', 'CASH_SHIFT_WITHDRAWAL_SHA256',
                 '033_edge_cash_shift_final_withdrawal.sql'),
                ('wolt-upgrade-db.mjs', 'WOLT_SHA256', '034_edge_wolt_channel.sql'),
                ('staff-roster-upgrade-db.mjs', 'WOLT_SHA256', '034_edge_wolt_channel.sql'),
                ('staff-roster-upgrade-db.mjs', 'STAFF_ROSTER_SHA256', '035_edge_staff_roster.sql'),
                ('personal-shifts-upgrade-db.mjs', 'STAFF_ROSTER_SHA256', '035_edge_staff_roster.sql'),
                ('personal-shifts-upgrade-db.mjs', 'PERSONAL_SHIFTS_SHA256', '036_edge_personal_shifts.sql'),
                ('event-journal-upgrade-db.mjs', 'PERSONAL_SHIFTS_SHA256', '036_edge_personal_shifts.sql'),
                ('event-journal-upgrade-db.mjs', 'EVENT_JOURNAL_SHA256', '037_edge_event_journal.sql'),
                ('receipt-texts-upgrade-db.mjs', 'EVENT_JOURNAL_SHA256', '037_edge_event_journal.sql'),
                ('receipt-texts-upgrade-db.mjs', 'RECEIPT_TEXTS_SHA256', '038_edge_receipt_texts.sql')):
            found = re.search(r'export const ' + constant + r" =\s*'([a-f0-9]{64})'", tools[tool])
            self.assertIsNotNone(found, constant)
            self.assertEqual(pinned[migration], found.group(1), migration)
            self.assertIn(migration, [row['version'] for row in ledger])

    def test_rejects_external_dependency_and_missing_dependency(self):
        external = self.base / 'outside'
        self.package(external, 'evil', '1', value='bad')
        (self.source / 'node_modules/evil').symlink_to(external, target_is_directory=True)
        package_file = self.root / 'package.json'
        data = json.loads(package_file.read_text())
        data['dependencies']['evil'] = '1'
        package_file.write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, 'escapes source'):
            self.build()
        del data['dependencies']['evil']
        data['dependencies']['missing'] = '1'
        package_file.write_text(json.dumps(data))
        with self.assertRaisesRegex(SystemExit, 'Missing required'):
            self.build()

    def test_rejects_windows_reserved_names_and_native_modules(self):
        reserved = self.source / 'node_modules/bar/NUL.txt'
        reserved.write_text('bad')
        with self.assertRaisesRegex(SystemExit, 'reserved path'):
            self.build()
        reserved.unlink()
        (self.source / 'node_modules/bar/native.node').write_bytes(b'not portable')
        with self.assertRaisesRegex(SystemExit, 'Native executable'):
            self.build('other')

    def test_rejects_output_symlinks(self):
        dist = self.root / 'dist'
        (dist / 'secret.js').symlink_to(self.base / 'outside-secret')
        with self.assertRaisesRegex(SystemExit, 'output symlink'):
            self.build()


if __name__ == '__main__':
    unittest.main()

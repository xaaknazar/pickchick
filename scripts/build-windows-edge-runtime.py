#!/usr/bin/env python3
"""Build an isolated Windows edge application ZIP from a clean, built source tree.

Node/PostgreSQL/WinSW and secrets are installed separately. This command builds
workspace packages, closes their production dependency graph without symlinks,
and preserves version conflicts in nested directories. No pnpm store is shipped.
"""
import argparse
import collections
import hashlib
import json
import pathlib
import re
import shutil
import subprocess
import zipfile

ADMIN_FILES = (
    'infra/windows/native-fulfillment-worker.mjs',
    'infra/windows/native-device-access-worker.mjs',
    'infra/windows/terminal-access-grants.mjs',
    'infra/windows/terminal-access-upgrade-db.mjs',
    'infra/windows/install-native-device-access.ps1',
    'infra/windows/enable-native-remote-stops.ps1',
    'infra/windows/remote-stops-readiness.mjs',
    'infra/windows/native-identity-rotation.mjs',
    'infra/windows/native-identity-acl.ps1',
    'infra/windows/native-pos-sync-worker.mjs',
    'infra/windows/native-pos-sync-permissions.ps1',
    'infra/windows/fulfillment-worker-grants.mjs',
    'infra/windows/native-menu-sync-worker.mjs',
    'infra/windows/menu-sync-worker-grants.mjs',
    'infra/windows/menu-sync-upgrade-db.mjs',
    'infra/windows/remote-stops-upgrade-db.mjs',
    'infra/windows/remote-stops-upgrade.md',
    'infra/windows/native-menu-sync.md',
    'scripts/edge-migrate.mjs',
    'scripts/edge-runtime-grants.mjs',
    'scripts/staff-setup.mjs',
    'scripts/staff-password-setup.mjs',
    'scripts/staff-pin-setup.mjs',
    'scripts/hidden-password.mjs',
    'scripts/local-pos-service.mjs',
    'scripts/local-pos-operator-plan.mjs',
    'scripts/local-pos-catalog-upgrade.mjs',
    'scripts/local-pos-draft.mjs',
    'infra/windows/local-pos-draft-catalog.json',
    'infra/windows/local-pos-draft-catalog-v2.json',
    'infra/windows/local-pos-operator-plan.md',
    'scripts/staff-revoke.mjs',
    'scripts/staff-credential.mjs',
    'scripts/staff-file-permissions.mjs',
    'infra/windows/edge-runtime-grants.mjs',
    # Cutover 19.11 (CR pos-1 section 1, CR pos-4 section 4): edge 026 grants, its guarded
    # upgrade and the POS sales operator tool. edge-runtime-grants.mjs imports pos-sales-grants.mjs.
    'infra/windows/pos-sales-grants.mjs',
    'infra/windows/pos-sales-upgrade-db.mjs',
    'scripts/pos-sales-setup.mjs',
    # Cutover 19.11 (lead decision 07.11 item 2, review R6): the owner command that lists and
    # releases a parked posSales event; imports ../../scripts/edge-migrate.mjs (shipped) and
    # workspace packages of the runtime closure (@pickchick/pos-order-sync is a build root).
    'infra/windows/pos-sales-sync-release.mjs',
    # Issue #312 step 4: read-only backlog report before the first PickChickPosSync Install;
    # imports ../../scripts/edge-migrate.mjs (shipped) and @pickchick/database.
    'infra/windows/pos-sync-backlog.mjs',
    # Cutover 19.11 (CR kds-1 section 4, CR kds-3): edge 027 grants, the guarded upgrade and the
    # operator switch. kds-switch.mjs imports kds-grants.mjs and ../../scripts/edge-migrate.mjs.
    'infra/windows/kds-grants.mjs',
    'infra/windows/kds-upgrade-db.mjs',
    'infra/windows/kds-switch.mjs',
    # Lane bo-ui (CR bo-ui-6, backoffice-p1-cutover.md «Состав на кассе»): the point operator runs
    # the roster scripts on the point server. staff-roster-apply.mjs imports edge-staff-id.mjs,
    # staff-pin-batch.mjs imports staff-roster-apply.mjs; both load staff-credential.mjs and
    # hidden-password.mjs (shipped above) and packages of the runtime closure.
    'scripts/edge-staff-id.mjs',
    'scripts/staff-roster-apply.mjs',
    'scripts/staff-pin-batch.mjs',
    # Cutover 19.11 (integration review R8): the POS sync installer refuses a runtime whose
    # manifest does not pin every file it runs (install-native-pos-sync.ps1, Verify in window
    # C4 step 3.8); native-pos-sync-db.mjs imports native-foundation-db.mjs and
    # pos-sync-worker-grants.mjs, which imports pos-sales-grants.mjs.
    'infra/windows/native-pos-sync-db.mjs',
    'infra/windows/native-foundation-db.mjs',
    'infra/windows/pos-sync-worker-grants.mjs',
    'infra/windows/install-native-pos-sync.ps1',
    'infra/windows/inspect-native-ssh.ps1',
    'infra/windows/native-pos-sync.md',
    'infra/windows/README.md',
    'infra/windows/native-staff-login.md',
    'infra/windows/local-pos-service.md',
    'infra/windows/runtime-package.md',
    'infra/windows/PickChickEdge.xml.example',
    # ADR-0017 (Kaspi Smart POS): edge 029 grants (imported by edge-runtime-grants.mjs), its
    # guarded upgrade, which reads the reviewed ledger next to it, and the owner tool that links a
    # terminal to a cash desk (imports ./edge-migrate.mjs and packages of the runtime closure).
    'infra/windows/kaspi-pos-grants.mjs',
    'infra/windows/kaspi-pos-upgrade-db.mjs',
    'infra/windows/native-edge-backup-ledger.json',
    'scripts/kaspi-terminal-setup.mjs',
    # ADR-0020 (cash desk pairing by a back-office code): the guarded edge 029 -> 030 step; it reads
    # the reviewed ledger next to it and imports nothing but Node built-ins and pg.
    'infra/windows/pos-pairing-upgrade-db.mjs',
    # Register settings (edge 031, owner 04.12.2026): the worker and runtime grant sets, imported by
    # menu-sync-worker-grants.mjs and edge-runtime-grants.mjs; Node built-ins only.
    'infra/windows/register-settings-grants.mjs',
    # Its guarded edge 030 -> 031 step for a running point (update-runtime-head-031.ps1 follows);
    # it reads the reviewed ledger next to it and imports the two grant modules above.
    'infra/windows/register-settings-upgrade-db.mjs',
    # POS discounts (edge 032, owner 04.12.2026): the guarded edge 031 -> 032 step for a running point
    # (update-runtime-head-032.ps1 follows); it reads the reviewed ledger next to it and imports
    # menu-sync-worker-grants.mjs only.
    'infra/windows/pos-discounts-upgrade-db.mjs',
    # «Итоговое изъятие» (edge 033, owner 04.12.2026): the runtime grant of the new column
    # (imported by edge-runtime-grants.mjs and the upgrade step; no imports) and the guarded edge
    # 032 -> 033 step for a running point (update-runtime-head-033.ps1 follows); the step reads the
    # reviewed ledger next to it and imports menu-sync-worker-grants.mjs and the grant module.
    'infra/windows/cash-shift-withdrawal-grants.mjs',
    'infra/windows/cash-shift-withdrawal-upgrade-db.mjs',
    # Wolt (edge 034, owner 05.12.2026): the guarded edge 033 -> 034 step for a running point
    # (update-runtime-head-034.ps1 follows); it reads the reviewed ledger next to it and imports
    # menu-sync-worker-grants.mjs only. 034 needs no new grant.
    'infra/windows/wolt-upgrade-db.mjs',
    # Staff roster from the back office (edge 035, owner 05.12.2026): the guarded edge 034 -> 035
    # step for a running point (update-runtime-head-035.ps1 follows); it reads the reviewed ledger
    # next to it and imports menu-sync-worker-grants.mjs and the grant module.
    'infra/windows/staff-roster-grants.mjs',
    'infra/windows/staff-roster-upgrade-db.mjs',
    # Attendance from the cash desk (edge 036, owner 05.12.2026): the guarded edge 035 -> 036 step
    # for a running point (update-runtime-head-036.ps1 follows); it reads the reviewed ledger next
    # to it and imports the grant module (edge-runtime-grants.mjs composes it after 036).
    'infra/windows/personal-shifts-grants.mjs',
    'infra/windows/personal-shifts-upgrade-db.mjs',
    # Event journal (edge 037, owner 05.12.2026): the guarded edge 036 -> 037 step for a running
    # point (update-runtime-head-037.ps1 follows); it reads the reviewed ledger next to it and
    # imports the module that lists the runtime rights the 037 trigger uses (037 grants nothing).
    'infra/windows/event-journal-grants.mjs',
    'infra/windows/event-journal-upgrade-db.mjs',
    # «Настройки точки» (edge 038, owner 05.12.2026): the guarded edge 037 -> 038 step for a running
    # point (update-runtime-head-038.ps1 follows); it reads the reviewed ledger next to it (038
    # grants nothing and creates nothing).
    'infra/windows/receipt-texts-upgrade-db.mjs',
    # Point core on a clean computer (owner 02.12.2026): install-point-server.ps1 builds the edge
    # database at head with this helper; it composes the grant modules above and the additive
    # grant tools, and creates the backup login through the backup setup module.
    'infra/windows/point-server-install-db.mjs',
    'infra/windows/cashier-report-function-grants.mjs',
    'infra/windows/station-plan-read-grant.mjs',
    'infra/windows/edge-backup-setup.mjs',
    'infra/windows/edge-backup-lib.mjs',
    # The claim and services phases of the same installer: point-install-claim.mjs imports Node
    # built-ins only; point-services.mjs imports menu-sync-upgrade-db.mjs and
    # terminal-access-upgrade-db.mjs (shipped above) for the worker environments.
    'infra/windows/point-install-claim.mjs',
    'infra/windows/point-services.mjs',
    # Its database step: Node built-ins and packages of the runtime closure (platform, database,
    # pos-order-sync, edge-fulfillment) resolved from the installed app.
    'infra/windows/point-streams-db.mjs',
)


# Build every root shipped by build_package, including packages not reachable from edge.
BUILD_ROOTS = ('@pickchick/edge', '@pickchick/pos-order-sync', '@pickchick/fulfillment-transport')


def build_workspace_roots(source):
    command = ['pnpm']
    for name in BUILD_ROOTS:
        command.extend(['--filter', name + '...'])
    subprocess.run([*command, 'build'], cwd=source, check=True)


def build_package(source, output, commit):
    source = source.resolve()
    output = output.resolve()
    if output.exists() or output.with_suffix('.zip').exists():
        raise ValueError('Output directory and ZIP must not exist')
    root = (source / 'services/edge').resolve()
    graph = {}
    # Operator sync services run separately but share the isolated package tree.
    queue = collections.deque([root, (source / 'packages/pos-order-sync').resolve(),
                               (source / 'packages/fulfillment-transport').resolve()])

    def resolve_package(start, name):
        for parent in [start, *start.parents]:
            candidate = parent / 'node_modules' / name
            if (candidate / 'package.json').is_file():
                resolved = candidate.resolve()
                if not resolved.is_relative_to(source):
                    raise ValueError(f'Dependency escapes source checkout: {name}')
                return resolved
        return None

    while queue:
        path = queue.popleft()
        if path in graph:
            continue
        package = json.loads((path / 'package.json').read_text())
        node = graph[path] = {'name': package['name'], 'version': package['version'], 'edges': {}}
        optional_peers = {name for name, meta in package.get('peerDependenciesMeta', {}).items()
                          if meta.get('optional')}
        names = set(package.get('dependencies', {})) | set(package.get('peerDependencies', {}))
        names |= set(package.get('optionalDependencies', {}))
        for name in sorted(names):
            dependency = resolve_package(path, name)
            if dependency is None:
                if name in optional_peers or name in package.get('optionalDependencies', {}):
                    continue
                raise SystemExit(f'Missing required dependency: {package["name"]} -> {name}')
            if name in optional_peers:
                continue
            node['edges'][name] = dependency
            queue.append(dependency)

    placements = {}
    pending = collections.deque()

    def copy_package(path, destination):
        destination.mkdir(parents=True)
        package = graph[path]
        if package['name'].startswith('@pickchick/'):
            if not (path / 'dist').is_dir():
                raise SystemExit(f'Build required for {package["name"]}')
            shutil.copy2(path / 'package.json', destination / 'package.json')
            shutil.copytree(path / 'dist', destination / 'dist', symlinks=True)
            for name in ('LICENSE', 'LICENSE.md', 'LICENSE.txt'):
                if (path / name).is_file():
                    shutil.copy2(path / name, destination / name)
        else:
            for child in path.iterdir():
                if child.name == 'node_modules':
                    continue
                if child.is_symlink():
                    raise SystemExit(f'Unexpected package symlink: {child}')
                target = destination / child.name
                if child.is_dir():
                    shutil.copytree(child, target, symlinks=True)
                elif child.is_file():
                    shutil.copy2(child, target)
        placements[destination] = path
        pending.append(destination)

    copy_package(root, output)
    selected = {}
    for path, package in graph.items():
        if path != root and package['name'] not in selected:
            selected[package['name']] = path
            copy_package(path, output / 'node_modules' / package['name'])

    def installed_at(start, name):
        for parent in [start, *start.parents]:
            if not parent.is_relative_to(output):
                break
            candidate = parent / 'node_modules' / name
            if candidate in placements:
                return candidate
        return None

    while pending:
        destination = pending.popleft()
        package = graph[placements[destination]]
        for name, dependency in package['edges'].items():
            installed = installed_at(destination, name)
            if installed is None or placements[installed] != dependency:
                target = destination / 'node_modules' / name
                if target in placements:
                    raise SystemExit(f'Conflicting dependency placement: {target}')
                copy_package(dependency, target)

    for destination, path in placements.items():
        for name, dependency in graph[path]['edges'].items():
            installed = installed_at(destination, name)
            if installed is None or placements[installed] != dependency:
                raise SystemExit('Dependency closure validation failed')

    for relative in ADMIN_FILES:
        original = source / relative
        if not original.is_file() or original.is_symlink():
            raise ValueError(f'Missing or unsafe administration file: {relative}')
        target = output / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(original, target)
    migrations = source / 'db/edge/migrations'
    if not migrations.is_dir() or not list(migrations.glob('*.sql')):
        raise ValueError('Edge migrations are required')
    shutil.copytree(migrations, output / 'db/edge/migrations', symlinks=True)
    files = []
    casefold_names = set()
    for file in sorted(output.rglob('*')):
        relative = file.relative_to(output).as_posix()
        if file.is_symlink():
            raise SystemExit(f'Unexpected output symlink: {relative}')
        for part in pathlib.PurePosixPath(relative).parts:
            if re.search(r'[<>:"\\|?*]', part) or part.endswith((' ', '.')):
                raise SystemExit(f'Windows-unsafe path: {relative}')
            if re.fullmatch(r'(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?', part):
                raise SystemExit(f'Windows reserved path: {relative}')
        if relative.casefold() in casefold_names:
            raise SystemExit(f'Case-insensitive path collision: {relative}')
        casefold_names.add(relative.casefold())
        if file.suffix.lower() in ('.node', '.dll', '.so', '.dylib', '.exe'):
            raise SystemExit(f'Native executable requires separate target build: {relative}')
        if file.is_file():
            if file.suffix == '.map':
                try:
                    mapping = json.loads(file.read_text())
                except (ValueError, UnicodeError):
                    mapping = {}
                paths = [mapping.get('sourceRoot', ''), *mapping.get('sources', [])]
                if any(isinstance(path, str) and (path.startswith(('/', 'file:')) or
                       re.match(r'^[A-Za-z]:', path)) for path in paths):
                    raise SystemExit(f'Absolute build path in source map: {relative}')
            data = file.read_bytes()
            files.append({'path': relative, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()})

    manifest = {
        'format': 'pickchick-edge-runtime-v1', 'sourceCommit': commit,
        'target': 'windows-x64', 'node': '>=24.16.0 <25',
        'runtimeAcceptance': 'not_tested_on_windows_by_packager',
        'dependencies': [{**{key: graph[path][key] for key in ('name', 'version')},
                          'path': destination.relative_to(output).as_posix()}
                         for destination, path in placements.items()],
        'dependencyEdgesValidated': sum(len(graph[path]['edges']) for path in placements.values()),
        'symlinks': 0, 'nativeAddons': 0,
        'longestRelativePath': max(len(file['path'].encode('utf-16-le')) // 2 for file in files),
        'maximumExtractionPrefixLength': 258 - max(len(file['path'].encode('utf-16-le')) // 2 for file in files),
        'files': files,
    }
    (output / 'runtime-manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    archive = output.with_suffix('.zip')
    with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for file in sorted(output.rglob('*')):
            if file.is_file():
                info = zipfile.ZipInfo(file.relative_to(output).as_posix(), (1980, 1, 1, 0, 0, 0))
                info.create_system = 0
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o100644 << 16
                z.writestr(info, file.read_bytes(), compresslevel=6)
    return {'archive': str(archive), 'bytes': archive.stat().st_size,
                      'sha256': hashlib.sha256(archive.read_bytes()).hexdigest(),
                      'packagePlacements': len(placements), 'files': len(files),
                      'edges': manifest['dependencyEdgesValidated'],
                      'longestRelativePath': manifest['longestRelativePath']}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=pathlib.Path, default=pathlib.Path(__file__).resolve().parents[1])
    parser.add_argument('--output', type=pathlib.Path, required=True)
    args = parser.parse_args()
    source = args.source.resolve()
    status = subprocess.check_output(['git', '-C', str(source), 'status', '--porcelain'], text=True)
    if status.strip():
        raise SystemExit('Commit source changes before creating a pinned package')
    commit = subprocess.check_output(['git', '-C', str(source), 'rev-parse', 'HEAD'], text=True).strip()
    build_workspace_roots(source)
    print(json.dumps(build_package(source, args.output, commit), indent=2))

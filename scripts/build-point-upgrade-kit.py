#!/usr/bin/env python3
"""Assemble the owner's «Обновить сервер точки» kit (docs/operations/point-server-upgrade-038.md).

The kit is a folder for a USB drive: PickChick-Obnovlenie.cmd, upgrade-wizard.ps1, ПРОЧТИ.txt,
windows/ (the orchestrator, the per-step heads and the backup tool of this commit) and steps/0NN/
(one runtime archive and its CI proof per schema step), all pinned in upgrade-kit.json.

Every head-0NN accepts only an archive with exactly NN migrations and the completed record of schema
NN-1, so each step brings the archive of its own release commit (built by
scripts/build-windows-edge-runtime.py from a clean checkout of that commit) and the run/jobs proof of
its complete CI. This script checks them the way the heads will, before anything reaches a point:
exact commit, exactly NN migrations equal to the reviewed ledger, the step's database tool inside,
CI of that commit complete and green. It never contacts a server or a device.

    python3 scripts/build-point-upgrade-kit.py --output .local/PickChick-Obnovlenie \\
      --step 036 <sha> <runtime.zip> <ci-proof.json> --step 037 ... --step 038 ...
"""
import argparse
import hashlib
import json
import pathlib
import re
import shutil
import subprocess
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
FORMAT = 'pickchick-point-upgrade-kit-v1'
TARGET = 38
# Schema NN -> the guarded database tool of step NN-1 -> NN (the same table as Get-UpgradeSteps in
# infra/windows/upgrade-point-server.ps1; tests/operations/test_windows_point_upgrade_038.py).
STEP_TOOLS = {
    32: 'pos-discounts-upgrade-db.mjs',
    33: 'cash-shift-withdrawal-upgrade-db.mjs',
    34: 'wolt-upgrade-db.mjs',
    35: 'staff-roster-upgrade-db.mjs',
    36: 'personal-shifts-upgrade-db.mjs',
    37: 'event-journal-upgrade-db.mjs',
    38: 'receipt-texts-upgrade-db.mjs',
}
# What the orchestrator, the heads and the backup tool read next to themselves.
WINDOWS_FILES = (
    'upgrade-point-server.ps1',
    'install-native-foundation.ps1',
    'update-native-service.ps1',
    'update-native-unified-menu.ps1',
    'install-edge-backup.ps1',
    'edge-backup-lib.mjs',
    'edge-backup-restore.mjs',
    'edge-backup-setup.mjs',
    'edge-backup-task.mjs',
    'native-edge-backup-ledger.json',
)
ROOT_FILES = (('PickChick-Obnovlenie.cmd', 'PickChick-Obnovlenie.cmd'), ('upgrade-wizard.ps1', 'upgrade-wizard.ps1'))
README = ('upgrade-kit-readme.txt', 'ПРОЧТИ.txt')
# Assert-UnifiedCi in infra/windows/update-native-unified-menu.ps1 (the heads demand exactly these).
CI_JOBS = (
    'Local kitchen UI and recovery',
    'iPad kiosk state, bundles and browser recovery',
    'Design screens and interaction smoke',
    'Private staging image and restricted database role',
    'Cloud-edge fulfillment transport and recovery',
    'Build, contracts and PostgreSQL integration',
    'Foundation static checks and transaction invariants',
    'Foundation POS and backoffice integration',
    'Foundation server account and Kaspi fixtures',
    'Foundation simulator browser regressions',
    'Foundation mobile bundles and checkout recovery',
)
COMMIT = re.compile(r'^[a-f0-9]{40}$')


class KitError(Exception):
    pass


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def check_archive(schema: int, commit: str, data: bytes, ledger: list) -> None:
    """The runtime manifest of the archive: exact commit, exactly `schema` reviewed migrations."""
    import io

    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            manifest = json.loads(archive.read('runtime-manifest.json'))
    except (zipfile.BadZipFile, KeyError, ValueError) as error:
        raise KitError(f'step {schema:03d}: archive has no readable runtime manifest ({error})')
    if (manifest.get('sourceCommit') != commit or manifest.get('format') != 'pickchick-edge-runtime-v1'
            or manifest.get('target') != 'windows-x64'):
        raise KitError(f'step {schema:03d}: archive is not the runtime of {commit}')
    files = manifest.get('files') or []
    paths = {entry.get('path') for entry in files}
    migrations = sorted((entry for entry in files if re.fullmatch(r'db/edge/migrations/[^/]+\.sql', entry.get('path', ''))),
                        key=lambda entry: entry['path'])
    if len(migrations) != schema or len(ledger) < schema:
        raise KitError(f'step {schema:03d}: archive holds {len(migrations)} migrations, not {schema}')
    for entry, row in zip(migrations, ledger):
        name = entry['path'][len('db/edge/migrations/'):]
        if name != row['version'] or entry.get('sha256') != row['checksum']:
            raise KitError(f'step {schema:03d}: migration {name} differs from the reviewed ledger')
    for needed in ('infra/windows/' + STEP_TOOLS[schema], 'infra/windows/native-edge-backup-ledger.json'):
        if needed not in paths:
            raise KitError(f'step {schema:03d}: archive lacks {needed}')


def check_ci(schema: int, commit: str, proof: dict) -> None:
    """The run/jobs proof as Assert-UnifiedCi reads it."""
    run = proof.get('run') or {}
    jobs = proof.get('jobs') or {}
    listed = jobs.get('jobs') or []
    if (run.get('head_sha') != commit or run.get('status') != 'completed' or run.get('conclusion') != 'success'
            or (run.get('head_repository') or {}).get('full_name') != 'xaaknazar/pickchick'
            or run.get('path') != '.github/workflows/ci.yml' or jobs.get('total_count') != len(CI_JOBS)
            or len(listed) != len(CI_JOBS)):
        raise KitError(f'step {schema:03d}: complete canonical CI of {commit} required')
    for name in CI_JOBS:
        found = [job for job in listed if job.get('name') == name]
        if (len(found) != 1 or found[0].get('status') != 'completed' or found[0].get('conclusion') != 'success'
                or found[0].get('head_sha') != commit):
            raise KitError(f'step {schema:03d}: CI job "{name}" missing or not successful')


def build(output: pathlib.Path, steps: list, source: pathlib.Path, kit_commit: str) -> str:
    windows = source / 'infra/windows'
    ledger = json.loads((windows / 'native-edge-backup-ledger.json').read_text(encoding='utf-8'))
    if len(ledger) < TARGET:
        raise KitError('the reviewed ledger of this commit does not reach schema038')
    if not COMMIT.fullmatch(kit_commit):
        raise KitError('kit commit must be a full SHA-1')
    schemas = sorted(schema for schema, *_ in steps)
    if not schemas or schemas[-1] != TARGET or schemas != list(range(schemas[0], TARGET + 1)):
        raise KitError('steps must be contiguous and end with 038')
    if any(schema not in STEP_TOOLS for schema in schemas) or len(set(schemas)) != len(schemas):
        raise KitError('each step 032..038 at most once')
    commits = [commit for _, commit, *_ in steps]
    if any(not COMMIT.fullmatch(commit) for commit in commits) or len(set(commits)) != len(commits):
        raise KitError('each step needs its own full commit SHA-1')
    if output.exists() and any(output.iterdir()):
        raise KitError(f'{output} exists and is not empty')

    planned = {}
    for schema, commit, archive, proof in sorted(steps):
        data = pathlib.Path(archive).read_bytes()
        check_archive(schema, commit, data, ledger)
        proof_bytes = pathlib.Path(proof).read_bytes()
        check_ci(schema, commit, json.loads(proof_bytes))
        planned[schema] = (commit, data, proof_bytes)

    files = {}

    def put(relative: str, data: bytes, pinned: bool = True) -> None:
        target = output / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        if pinned:
            files[relative] = {'path': relative, 'sha256': sha256(data), 'bytes': len(data)}

    output.mkdir(parents=True, exist_ok=True)
    for name, published in ROOT_FILES:
        put(published, (windows / name).read_bytes())
    put(README[1], (windows / README[0]).read_bytes(), pinned=False)
    for name in WINDOWS_FILES + tuple(f'update-runtime-head-{schema:03d}.ps1' for schema in schemas):
        put('windows/' + name, (windows / name).read_bytes())
    manifest_steps = []
    for schema in schemas:
        commit, data, proof_bytes = planned[schema]
        archive = f'steps/{schema:03d}/runtime-{commit[:7]}.zip'
        proof = f'steps/{schema:03d}/ci-proof.json'
        put(archive, data)
        put(proof, proof_bytes)
        manifest_steps.append({'schema': schema, 'sourceCommit': commit, 'archive': archive,
                               'archiveSha256': files[archive]['sha256'], 'ciProof': proof})
    manifest = {'format': FORMAT, 'target': TARGET, 'kitCommit': kit_commit,
                'files': [files[key] for key in sorted(files)], 'steps': manifest_steps}
    data = (json.dumps(manifest, indent=1, ensure_ascii=True) + '\n').encode('ascii')
    (output / 'upgrade-kit.json').write_bytes(data)
    return sha256(data)[:12]


def git(source: pathlib.Path, *args: str) -> str:
    return subprocess.run(['git', '-C', str(source), *args], check=True, capture_output=True, text=True).stdout.strip()


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output', type=pathlib.Path, required=True)
    parser.add_argument('--step', nargs=4, action='append', required=True,
                        metavar=('SCHEMA', 'COMMIT', 'ARCHIVE', 'CI_PROOF'))
    parser.add_argument('--source', type=pathlib.Path, default=ROOT)
    parser.add_argument('--kit-commit', help='default: HEAD of --source')
    parser.add_argument('--allow-dirty', action='store_true', help='tests only: infra/windows may differ from HEAD')
    args = parser.parse_args(argv)
    try:
        steps = [(int(schema, 10), commit, archive, proof) for schema, commit, archive, proof in args.step]
        kit_commit = args.kit_commit or git(args.source, 'rev-parse', 'HEAD')
        if not args.allow_dirty and git(args.source, 'status', '--porcelain', '--', 'infra/windows'):
            raise KitError('infra/windows differs from the kit commit; commit it first')
        kit_id = build(args.output, steps, args.source, kit_commit)
    except (KitError, ValueError, OSError, subprocess.CalledProcessError) as error:
        print(f'KIT_INVALID: {error}', file=sys.stderr)
        return 1
    print(f'KIT {kit_id} {args.output} steps={",".join(f"{schema:03d}" for schema, *_ in sorted(steps))}')
    return 0


if __name__ == '__main__':
    sys.exit(main())

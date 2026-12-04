#!/usr/bin/env python3
"""The point kit of one release («Установить основную кассу», apps/pos-desktop/point-kit.mjs).

    python3 scripts/build-point-kit.py --runtime <point runtime zip> --source-commit <40 hex> --out <dir>

Writes into <dir>, next to the desktop updates on the update server:
  point-runtime-<sha7>.zip   the runtime package of this commit (build-windows-edge-runtime.py), copied;
  point-scripts-<sha7>.zip   every top-level *.ps1 and *.mjs of infra/windows plus the pinned backup
                             ledger native-edge-backup-ledger.json (install-edge-backup.ps1 and the
                             runtime operators read it next to themselves), deterministic (sorted
                             names, fixed time and mode), so the same commit gives the same bytes;
  point-kit.json             format pickchick-point-kit-v1: both files by name, SHA-256 and size.
Node, PostgreSQL and WinSW are not in the kit: the register downloads them from their publishers
and checks the SHA-256 pinned in install-point-server.ps1.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WINDOWS = os.path.join(ROOT, 'infra', 'windows')
FIXED_TIME = (2026, 1, 1, 0, 0, 0)
# Data files the operators load from their own folder (pinned by SHA-256 inside them).
DATA_FILES = ('native-edge-backup-ledger.json',)


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def script_names(directory=WINDOWS):
    return sorted(
        name
        for name in os.listdir(directory)
        if (name.endswith(('.ps1', '.mjs')) or name in DATA_FILES)
        and os.path.isfile(os.path.join(directory, name))
    )


def build_scripts(target, directory=WINDOWS):
    with zipfile.ZipFile(target, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for name in script_names(directory):
            with open(os.path.join(directory, name), 'rb') as handle:
                data = handle.read()
            info = zipfile.ZipInfo(name, date_time=FIXED_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            info.create_system = 3
            archive.writestr(info, data)


def build(runtime, commit, out, directory=WINDOWS):
    if not re.fullmatch(r'[0-9a-f]{40}', commit):
        raise SystemExit('source commit must be 40 lowercase hex characters')
    if not os.path.isfile(runtime):
        raise SystemExit('runtime archive not found')
    os.makedirs(out, exist_ok=True)
    short = commit[:7]
    names = {'runtime': f'point-runtime-{short}.zip', 'scripts': f'point-scripts-{short}.zip'}
    runtime_target = os.path.join(out, names['runtime'])
    shutil.copyfile(runtime, runtime_target)
    build_scripts(os.path.join(out, names['scripts']), directory)
    manifest = {'format': 'pickchick-point-kit-v1', 'source_commit': commit}
    for kind, name in names.items():
        path = os.path.join(out, name)
        manifest[kind] = {'file': name, 'sha256': sha256(path), 'bytes': os.path.getsize(path)}
    with open(os.path.join(out, 'point-kit.json'), 'w', encoding='utf-8', newline='\n') as handle:
        json.dump(manifest, handle, indent=2, sort_keys=True)
        handle.write('\n')
    return manifest


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument('--runtime', required=True)
    parser.add_argument('--source-commit', required=True)
    parser.add_argument('--out', required=True)
    args = parser.parse_args(argv)
    manifest = build(args.runtime, args.source_commit, args.out)
    print(json.dumps({'point_kit': manifest['source_commit'], 'files': [manifest['runtime']['file'], manifest['scripts']['file']]}))


if __name__ == '__main__':
    main(sys.argv[1:])

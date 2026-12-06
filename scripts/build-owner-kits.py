#!/usr/bin/env python3
"""Assemble the owner's «Kaspi и Webkassa» kit (docs/operations/owner-kit-kaspi-webkassa.md).

The kit is one folder for a USB drive, run on the point server by the owner himself:

    PickChick-Kaspi.cmd, kaspi-wizard.ps1          terminal Kaspi Smart POS <-> cash desk
    PickChick-Webkassa.cmd, webkassa-wizard.ps1    automatic Webkassa receipts on / off
    windows/enable-webkassa-edge.ps1               the reviewed operator the Webkassa wizard runs
    windows/install-native-menu-sync.ps1           helpers the operator (and the wizard) pin
    windows/reviewed-env-bytes.ps1
    ПРОЧТИ.txt                                     short owner instructions
    owner-kit.json                                 kit commit, SHA-256 and size of every file

The Kaspi wizard needs no kit file: it runs the owner tools of the runtime installed on the point
server (scripts/kaspi-terminal-setup.mjs, scripts/pos-sales-setup.mjs). The builder refuses a
Webkassa wizard whose pins differ from the files it ships. It never contacts a server or a device
and the kit holds no secret: credentials are typed by the owner into the wizard on the point server.

    python3 scripts/build-owner-kits.py --output .local/PickChick-Kaspi-Webkassa
"""
import argparse
import hashlib
import json
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
FORMAT = 'pickchick-owner-kit-v1'
ROOT_FILES = ('PickChick-Kaspi.cmd', 'kaspi-wizard.ps1', 'PickChick-Webkassa.cmd', 'webkassa-wizard.ps1')
WINDOWS_FILES = ('enable-webkassa-edge.ps1', 'install-native-menu-sync.ps1', 'reviewed-env-bytes.ps1')
README = ('owner-kit-readme.txt', 'ПРОЧТИ.txt')
COMMIT = re.compile(r'^[a-f0-9]{40}$')


class KitError(Exception):
    pass


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def wizard_pins(wizard: str) -> dict:
    block = re.search(r'\$script:Pins = \[ordered\]@\{(.*?)\n\}', wizard, re.S)
    if not block:
        raise KitError('webkassa-wizard.ps1 has no $script:Pins')
    return dict(re.findall(r"'([^']+)'\s*=\s*'([a-f0-9]{64})'", block.group(1)))


def build(output: pathlib.Path, source: pathlib.Path, kit_commit: str) -> str:
    windows = source / 'infra/windows'
    if not COMMIT.fullmatch(kit_commit):
        raise KitError('kit commit must be a full SHA-1')
    if output.exists() and any(output.iterdir()):
        raise KitError(f'{output} exists and is not empty')
    pins = wizard_pins((windows / 'webkassa-wizard.ps1').read_text(encoding='utf-8-sig'))
    if sorted(pins) != sorted(WINDOWS_FILES):
        raise KitError('webkassa-wizard.ps1 must pin exactly ' + ', '.join(WINDOWS_FILES))
    for name in WINDOWS_FILES:
        if sha256((windows / name).read_bytes()) != pins[name]:
            raise KitError(f'webkassa-wizard.ps1 pins another {name}')

    files = {}

    def put(relative: str, data: bytes, pinned: bool = True) -> None:
        target = output / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        if pinned:
            files[relative] = {'path': relative, 'sha256': sha256(data), 'bytes': len(data)}

    output.mkdir(parents=True, exist_ok=True)
    for name in ROOT_FILES:
        put(name, (windows / name).read_bytes())
    for name in WINDOWS_FILES:
        put('windows/' + name, (windows / name).read_bytes())
    put(README[1], (windows / README[0]).read_bytes(), pinned=False)
    manifest = {'format': FORMAT, 'kitCommit': kit_commit, 'files': [files[key] for key in sorted(files)]}
    data = (json.dumps(manifest, indent=1, ensure_ascii=True) + '\n').encode('ascii')
    (output / 'owner-kit.json').write_bytes(data)
    return sha256(data)[:12]


def git(source: pathlib.Path, *args: str) -> str:
    return subprocess.run(['git', '-C', str(source), *args], check=True, capture_output=True, text=True).stdout.strip()


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--output', type=pathlib.Path, required=True)
    parser.add_argument('--source', type=pathlib.Path, default=ROOT)
    parser.add_argument('--kit-commit', help='default: HEAD of --source')
    parser.add_argument('--allow-dirty', action='store_true', help='tests only: infra/windows may differ from HEAD')
    args = parser.parse_args(argv)
    try:
        kit_commit = args.kit_commit or git(args.source, 'rev-parse', 'HEAD')
        if not args.allow_dirty and git(args.source, 'status', '--porcelain', '--', 'infra/windows'):
            raise KitError('infra/windows differs from the kit commit; commit it first')
        kit_id = build(args.output, args.source, kit_commit)
    except (KitError, ValueError, OSError, subprocess.CalledProcessError) as error:
        print(f'KIT_INVALID: {error}', file=sys.stderr)
        return 1
    print(f'KIT {kit_id} {args.output}')
    return 0


if __name__ == '__main__':
    sys.exit(main())

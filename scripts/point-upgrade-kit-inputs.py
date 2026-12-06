#!/usr/bin/env python3
"""Choose and prove the per-step inputs of the «Обновить сервер точки» kit
(docs/operations/point-server-upgrade-038.md, «Где взять набор»).

This is the part the owner's Mac used to do by hand before scripts/build-point-upgrade-kit.py: for
every schema NN from --from to 038 pick the release commit of the step and save the run/jobs proof
of its complete CI. .github/workflows/point-upgrade-kit.yml runs it, builds one runtime archive per
chosen commit (scripts/build-windows-edge-runtime.py of that commit) and then the kit itself.

A commit qualifies for step NN when it is the kit commit or one of its ancestors, its
db/edge/migrations holds exactly the first NN rows of the reviewed ledger of the kit commit (names
and SHA-256 of the bytes, as check_archive of the builder demands), its runtime builder ships the
step's database tool and the ledger, and one of its successful Foundation CI runs passes check_ci of
the builder (the same 11 jobs as Assert-UnifiedCi of the heads). The newest qualifying commit wins
unless --pins names one; a pinned commit must qualify the same way. Read-only: git and GET requests
to the GitHub REST API through `gh api` (in the workflow: the run's read-only token). It never
contacts a server or a device.

    python3 scripts/point-upgrade-kit-inputs.py --rev <kit sha> --out .local/kit-inputs \\
      [--from 32] [--pins '036=<sha> 037=<sha>'] [--repo xaaknazar/pickchick]

Writes <out>/steps.json ([{step, schema, commit, ciRun, ciRunUrl}]), <out>/ci-proof-0NN.json per
step and <out>/matrix.json (the runtime matrix of the workflow).
"""
import argparse
import hashlib
import importlib.util
import json
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location('build_point_upgrade_kit', ROOT / 'scripts/build-point-upgrade-kit.py')
builder = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(builder)

MIGRATIONS = 'db/edge/migrations'
LEDGER = 'infra/windows/native-edge-backup-ledger.json'
RUNTIME_BUILDER = 'scripts/build-windows-edge-runtime.py'
PIN = re.compile(r'^0?(3[2-8])=([a-f0-9]{40})$')


class InputsError(Exception):
    pass


def git(source: pathlib.Path, *args: str, data: bytes = None) -> bytes:
    return subprocess.run(['git', '-C', str(source), *args], input=data, check=True, capture_output=True).stdout


def gh_api(path: str):
    """One GET of the GitHub REST API; `gh` takes the token from GH_TOKEN and never prints it."""
    out = subprocess.run(['gh', 'api', '-H', 'Accept: application/vnd.github+json', path],
                         check=True, capture_output=True).stdout
    return json.loads(out)


class History:
    """Ancestors of the kit commit and the edge migrations each of them holds."""

    def __init__(self, source: pathlib.Path, rev: str, ledger: list):
        self.source = source
        self.ledger = ledger
        self.commits = git(source, 'rev-list', '--topo-order', rev).decode().split()
        specs = ''.join(f'{commit}:{MIGRATIONS}\n' for commit in self.commits).encode()
        lines = git(source, 'cat-file', '--batch-check', data=specs).decode().splitlines()
        self.tree = {}
        for commit, line in zip(self.commits, lines):
            parts = line.split()
            if len(parts) == 3 and parts[1] == 'tree':
                self.tree[commit] = parts[0]
        self._schema = {}

    def schema(self, commit: str):
        """NN when the migrations of the commit are exactly the first NN reviewed rows, else None."""
        tree = self.tree.get(commit)
        if tree is None:
            return None
        if tree not in self._schema:
            rows = []
            for line in git(self.source, 'ls-tree', tree).decode().splitlines():
                meta, name = line.split('\t', 1)
                mode, kind, oid = meta.split()
                if not name.endswith('.sql'):
                    continue
                if kind != 'blob' or mode not in ('100644', '100755'):
                    rows = None
                    break
                rows.append((name, hashlib.sha256(git(self.source, 'cat-file', 'blob', oid)).hexdigest()))
            reviewed = [(row['version'], row['checksum']) for row in self.ledger]
            ok = rows is not None and 0 < len(rows) <= len(reviewed) and sorted(rows) == reviewed[:len(rows)]
            self._schema[tree] = len(rows) if ok else None
        return self._schema[tree]

    def ships(self, commit: str, schema: int) -> bool:
        """The runtime builder of the commit puts the step's database tool and the ledger in the archive."""
        try:
            text = git(self.source, 'show', f'{commit}:{RUNTIME_BUILDER}').decode()
        except subprocess.CalledProcessError:
            return False
        return all(f"'infra/windows/{name}'" in text for name in (builder.STEP_TOOLS[schema], 'native-edge-backup-ledger.json'))


def ci_proof(api, repo: str, schema: int, commit: str):
    """The newest successful Foundation CI run of exactly this commit that check_ci accepts."""
    listed = api(f'repos/{repo}/actions/workflows/ci.yml/runs?head_sha={commit}&status=success&per_page=100')
    for summary in sorted(listed.get('workflow_runs') or [], key=lambda run: run.get('id', 0), reverse=True):
        run = api(f'repos/{repo}/actions/runs/{summary["id"]}')
        jobs = api(f'repos/{repo}/actions/runs/{summary["id"]}/jobs?per_page=100')
        proof = {'run': run, 'jobs': jobs}
        try:
            builder.check_ci(schema, commit, proof)
        except builder.KitError:
            continue
        return proof
    return None


def parse_pins(text: str) -> dict:
    pins = {}
    for item in (text or '').replace(',', ' ').split():
        match = PIN.fullmatch(item.strip())
        if not match:
            raise InputsError(f'pin "{item}" is not NNN=<full sha>')
        schema = int(match.group(1))
        if schema in pins:
            raise InputsError(f'step {schema:03d} pinned twice')
        pins[schema] = match.group(2)
    return pins


def select(source: pathlib.Path, rev: str, first: int, pins: dict, repo: str, api=gh_api, max_candidates: int = 60) -> list:
    if not builder.COMMIT.fullmatch(rev):
        raise InputsError('the kit commit must be a full SHA-1')
    if first not in builder.STEP_TOOLS:
        raise InputsError('the first step must be 032..038')
    if any(schema < first for schema in pins):
        raise InputsError('a pinned step lies before the first step')
    ledger = json.loads(git(source, 'show', f'{rev}:{LEDGER}'))
    if len(ledger) < builder.TARGET:
        raise InputsError('the reviewed ledger of the kit commit does not reach schema038')
    history = History(source, rev, ledger)
    chosen = []
    for schema in range(first, builder.TARGET + 1):
        if schema in pins:
            candidates = [pins[schema]]
            if pins[schema] not in history.tree:
                raise InputsError(f'step {schema:03d}: pinned {pins[schema]} is not the kit commit or its ancestor')
        else:
            candidates = [commit for commit in history.commits if history.schema(commit) == schema]
        tried = 0
        found = None
        for commit in candidates:
            if history.schema(commit) != schema:
                raise InputsError(f'step {schema:03d}: {commit} does not hold exactly the reviewed migrations 001..{schema:03d}')
            if not history.ships(commit, schema):
                continue
            if tried >= max_candidates:
                break
            tried += 1
            proof = ci_proof(api, repo, schema, commit)
            if proof is not None:
                found = (commit, proof)
                break
        if found is None:
            raise InputsError(f'step {schema:03d}: no commit with exactly {schema} reviewed migrations and complete green '
                              f'Foundation CI among {len(candidates)} candidate(s); push one to codex/** or pin it')
        commit, proof = found
        chosen.append({'step': f'{schema:03d}', 'schema': schema, 'commit': commit,
                       'ciRun': proof['run'].get('id'), 'ciRunUrl': proof['run'].get('html_url'), 'proof': proof})
    return chosen


def write(out: pathlib.Path, chosen: list) -> None:
    if out.exists() and any(out.iterdir()):
        raise InputsError(f'{out} exists and is not empty')
    out.mkdir(parents=True, exist_ok=True)
    steps = []
    for item in chosen:
        # ASCII only: the heads read the proof with Get-Content of Windows PowerShell 5.1 (ANSI).
        data = (json.dumps(item['proof'], indent=1, ensure_ascii=True) + '\n').encode('ascii')
        (out / f'ci-proof-{item["step"]}.json').write_bytes(data)
        steps.append({key: item[key] for key in ('step', 'schema', 'commit', 'ciRun', 'ciRunUrl')})
    (out / 'steps.json').write_text(json.dumps(steps, indent=1) + '\n', encoding='ascii')
    matrix = {'include': [{'step': item['step'], 'commit': item['commit']} for item in steps]}
    (out / 'matrix.json').write_text(json.dumps(matrix, separators=(',', ':')) + '\n', encoding='ascii')


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--rev', required=True, help='the kit commit (full SHA-1)')
    parser.add_argument('--out', type=pathlib.Path, required=True)
    parser.add_argument('--from', dest='first', type=int, default=32, help='first step (32 serves any point at 031..037)')
    parser.add_argument('--pins', default='', help="optional '036=<sha> 037=<sha>'")
    parser.add_argument('--repo', default='xaaknazar/pickchick')
    parser.add_argument('--source', type=pathlib.Path, default=ROOT)
    args = parser.parse_args(argv)
    try:
        chosen = select(args.source, args.rev, args.first, parse_pins(args.pins), args.repo)
        write(args.out, chosen)
    except (InputsError, ValueError, OSError, subprocess.CalledProcessError) as error:
        detail = error.stderr.decode(errors='replace').strip() if isinstance(error, subprocess.CalledProcessError) and error.stderr else error
        print(f'INPUTS_INVALID: {detail}', file=sys.stderr)
        return 1
    for item in chosen:
        print(f'STEP {item["step"]} commit={item["commit"]} ci={item["ciRunUrl"]}')
    return 0


if __name__ == '__main__':
    sys.exit(main())

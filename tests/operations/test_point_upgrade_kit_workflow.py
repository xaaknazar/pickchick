"""The point upgrade kit is built by GitHub Actions (.github/workflows/point-upgrade-kit.yml), not by
hand on a Mac (docs/operations/point-server-upgrade-038.md, «Где взять набор»).

Static checks keep the workflow on the existing builder (scripts/build-point-upgrade-kit.py), with a
read-only token, no secrets, pinned actions and the kit uploaded with SHA256SUMS.txt. The step
selection (scripts/point-upgrade-kit-inputs.py) runs on a throwaway git history with a fake GitHub
API and feeds the real builder, exactly as the workflow chains them. No network, no device.
"""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / '.github/workflows/point-upgrade-kit.yml'
INPUTS = ROOT / 'scripts/point-upgrade-kit-inputs.py'
DOC = ROOT / 'docs/operations/point-server-upgrade-038.md'
REPO = 'xaaknazar/pickchick'


def load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


inputs = load('point_upgrade_kit_inputs', INPUTS)
builder = inputs.builder


def job(text: str, name: str) -> str:
    match = re.search(r'^  ' + name + r':\n(.*?)(?=^  [a-z_]+:\n|\Z)', text, re.S | re.M)
    assert match, name
    return match.group(1)


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        self.text = WORKFLOW.read_text(encoding='utf-8')

    def test_triggers_dispatch_with_source_sha_and_push_to_codex(self):
        on = self.text[self.text.index('\non:'):self.text.index('\npermissions:')]
        self.assertIn("branches: ['codex/**']", on)
        for path in ('scripts/build-point-upgrade-kit.py', 'scripts/point-upgrade-kit-inputs.py',
                     'scripts/build-windows-edge-runtime.py', 'infra/windows/upgrade-point-server.ps1',
                     'infra/windows/upgrade-wizard.ps1', 'infra/windows/PickChick-Obnovlenie.cmd',
                     'infra/windows/upgrade-kit-readme.txt', 'infra/windows/update-runtime-head-03[2-8].ps1',
                     'infra/windows/native-edge-backup-ledger.json', '.github/workflows/point-upgrade-kit.yml',
                     'tests/operations/test_point_upgrade_kit_workflow.py'):
            self.assertIn(f"      - '{path}'\n", on, path)
        self.assertIn('  workflow_dispatch:\n    inputs:\n      source_sha:', on)
        self.assertIn("KIT_SHA: ${{ inputs.source_sha || github.sha }}", self.text)

    def test_read_only_token_no_secrets_pinned_actions(self):
        self.assertIn('permissions:\n  contents: read\n  actions: read\n\n', self.text)
        self.assertNotIn('write', self.text[self.text.index('permissions:'):self.text.index('concurrency:')])
        self.assertNotIn('secrets.', self.text)
        self.assertNotIn('pull_request', self.text)
        uses = re.findall(r'uses: (\S+)', self.text)
        self.assertTrue(uses)
        for action in uses:
            self.assertRegex(action, r'^actions/[a-z-]+@[a-f0-9]{40}$')
        checkouts = self.text.count('uses: actions/checkout@')
        self.assertEqual(checkouts, 3)
        self.assertEqual(self.text.count('persist-credentials: false'), checkouts)
        # Dispatch inputs reach shell code only through env, never interpolated into a script.
        for line in self.text.splitlines():
            if '${{ inputs.' in line:
                self.assertRegex(line.strip(), r'^(KIT_SHA|FROM_SCHEMA|PINS|group): ', line)

    def test_jobs_reuse_the_existing_scripts(self):
        plan, runtime, kit, windows = (job(self.text, name) for name in ('plan', 'runtime', 'kit', 'windows'))
        self.assertIn('python3 scripts/point-upgrade-kit-inputs.py --rev "$KIT_SHA"', plan)
        self.assertIn('fetch-depth: 0', plan)
        self.assertIn('ref: ${{ matrix.commit }}', runtime)
        self.assertIn('pnpm install --frozen-lockfile', runtime)
        self.assertIn('python3 scripts/build-windows-edge-runtime.py --output "$RUNNER_TEMP/runtime/runtime-$STEP"', runtime)
        self.assertIn('python3 scripts/build-point-upgrade-kit.py --output "$RUNNER_TEMP/kit/PickChick-Obnovlenie" --kit-commit "$KIT_SHA"', kit)
        self.assertIn('"$in/point-upgrade-runtime-$step/runtime-$step.zip" "$in/point-upgrade-inputs/ci-proof-$step.json"', kit)
        # The kit logic lives in the builder only; the workflow never re-implements its checks.
        for name in builder.CI_JOBS:
            self.assertNotIn(name, self.text)
            self.assertNotIn(name, INPUTS.read_text(encoding='utf-8'))
        self.assertIn('builder.check_ci(schema, commit, proof)', INPUTS.read_text(encoding='utf-8'))
        self.assertIn('runs-on: windows-2022', windows)
        self.assertIn('shell: powershell', windows)
        self.assertIn(r'PickChick-Obnovlenie\windows\upgrade-point-server.ps1', windows)
        self.assertIn("$result.code -ne 'INSPECT_FAILED'", windows)
        code = [line for line in windows.splitlines() if not line.strip().startswith('#')]
        self.assertFalse([line for line in code if '-Apply' in line])

    def test_uploads_the_kit_with_checksums(self):
        kit = job(self.text, 'kit')
        self.assertIn('xargs -0 sha256sum > SHA256SUMS.txt', kit)
        self.assertIn('sha256sum --check --strict --quiet SHA256SUMS.txt', kit)
        upload = kit[kit.index('uses: actions/upload-artifact@'):]
        self.assertIn('name: pickchick-point-upgrade-kit-${{ env.KIT_SHA }}', upload)
        self.assertIn('${{ runner.temp }}/kit/PickChick-Obnovlenie/', upload)
        self.assertIn('${{ runner.temp }}/kit/SHA256SUMS.txt', upload)
        self.assertIn('if-no-files-found: error', upload)
        self.assertIn('No credentials in the kit', kit)
        windows = job(self.text, 'windows')
        self.assertIn('-n "pickchick-point-upgrade-kit-$env:KIT_SHA"', windows)
        self.assertIn('.\\SHA256SUMS.txt', windows)

    def test_the_owner_command_in_the_runbook_is_the_one_ci_runs(self):
        doc = DOC.read_text(encoding='utf-8')
        section = doc[doc.index('## Где взять набор'):]
        section = section[:section.index('\n## ', 3)]
        self.assertIn('pickchick-point-upgrade-kit-', section)
        self.assertIn('SHA256SUMS.txt', section)
        self.assertIn('.github/workflows/point-upgrade-kit.yml', section)
        command = re.search(r"^ *(\$bad=0;.*)$", section, re.M).group(1)
        self.assertIn(command, job(self.text, 'windows'))
        self.assertIn('shasum -a 256 -c SHA256SUMS.txt', section)


def runtime_zip(schema: int, commit: str, ledger: list) -> bytes:
    """Manifest-only runtime archive, as scripts/build-windows-edge-runtime.py lays out its manifest."""
    files = [{'path': 'db/edge/migrations/' + row['version'], 'sha256': row['checksum'], 'bytes': 10} for row in ledger[:schema]]
    files += [{'path': 'infra/windows/' + builder.STEP_TOOLS[schema], 'sha256': '1' * 64, 'bytes': 10},
              {'path': 'infra/windows/native-edge-backup-ledger.json', 'sha256': '2' * 64, 'bytes': 10}]
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w') as archive:
        archive.writestr('runtime-manifest.json', json.dumps(
            {'format': 'pickchick-edge-runtime-v1', 'target': 'windows-x64', 'sourceCommit': commit, 'files': files}))
    return buffer.getvalue()


class FakeGitHub:
    """GET answers of the REST API for the paths the selection asks."""

    def __init__(self):
        self.runs = {}
        self.calls = []

    def add(self, commit: str, fail=None, run_id=None) -> int:
        run_id = run_id or 1000 + len(self.runs)
        jobs = [{'name': name, 'status': 'completed', 'conclusion': 'failure' if name == fail else 'success', 'head_sha': commit}
                for name in builder.CI_JOBS]
        run = {'id': run_id, 'head_sha': commit, 'status': 'completed', 'conclusion': 'success',
               'head_repository': {'full_name': REPO}, 'path': '.github/workflows/ci.yml',
               'html_url': f'https://github.com/{REPO}/actions/runs/{run_id}', 'display_title': 'Точка'}
        self.runs[run_id] = (run, {'total_count': len(jobs), 'jobs': jobs})
        return run_id

    def __call__(self, path: str):
        self.calls.append(path)
        match = re.fullmatch(rf'repos/{REPO}/actions/workflows/ci\.yml/runs\?head_sha=([a-f0-9]{{40}})&status=success&per_page=100', path)
        if match:
            return {'workflow_runs': [{'id': run_id} for run_id, (run, _) in self.runs.items() if run['head_sha'] == match.group(1)]}
        match = re.fullmatch(rf'repos/{REPO}/actions/runs/(\d+)(/jobs\?per_page=100)?', path)
        run, jobs = self.runs[int(match.group(1))]
        return jobs if match.group(2) else run


class SelectionTests(unittest.TestCase):
    """History, oldest first: A0 036 ships its tool (green); A 036 whose runtime builder lacks the tool
    (green); B 037 (green); C 037 (its CI has a failed job); D 038 with changed 038 bytes (green); E 038
    (green); F, the kit commit, 038 without CI."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        repo = cls.repo = Path(cls.tmp.name) / 'repo'
        repo.mkdir()
        run = lambda *args: subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True, text=True).stdout.strip()
        run('init', '-q')
        contents = {n: f'-- edge migration {n:03d}\n'.encode() for n in range(1, 39)}
        cls.ledger = [{'scope': 'edge', 'version': f'{n:03d}_m.sql', 'checksum': hashlib.sha256(contents[n]).hexdigest()} for n in range(1, 39)]
        windows = repo / 'infra/windows'
        windows.mkdir(parents=True)
        # The kit commit carries the real kit files of this checkout and the fixture ledger.
        names = [name for name, _ in builder.ROOT_FILES] + [builder.README[0]] + list(builder.WINDOWS_FILES)
        names += [f'update-runtime-head-{n:03d}.ps1' for n in range(32, 39)]
        for name in names:
            if name != 'native-edge-backup-ledger.json':
                shutil.copy2(ROOT / 'infra/windows' / name, windows / name)
        (windows / 'native-edge-backup-ledger.json').write_text(json.dumps(cls.ledger, indent=1) + '\n')
        all_tools = ''.join(f"    'infra/windows/{tool}',\n" for tool in builder.STEP_TOOLS.values())
        ledger_line = "    'infra/windows/native-edge-backup-ledger.json',\n"
        (repo / 'scripts').mkdir()
        migrations = repo / 'db/edge/migrations'
        migrations.mkdir(parents=True)
        cls.commits = {}

        def commit(label, count, shipped=all_tools, changed=None):
            for path in migrations.iterdir():
                path.unlink()
            for n in range(1, count + 1):
                (migrations / f'{n:03d}_m.sql').write_bytes(contents[n] + (b'-- changed\n' if n == changed else b''))
            (repo / 'scripts/build-windows-edge-runtime.py').write_text(f'ADMIN_FILES = (\n{shipped}{ledger_line})\n# {label}\n')
            run('add', '-A')
            run('-c', 'user.name=t', '-c', 'user.email=t@invalid', 'commit', '-qm', label)
            cls.commits[label] = run('rev-parse', 'HEAD')

        commit('A0', 36)
        commit('A', 36, shipped=all_tools.replace('personal-shifts-upgrade-db.mjs', 'other.mjs'))
        commit('B', 37)
        commit('C', 37)
        commit('D', 38, changed=38)
        commit('E', 38)
        commit('F', 38)
        cls.api = FakeGitHub()
        for label in ('A0', 'A', 'B', 'D', 'E'):
            cls.api.add(cls.commits[label])
        cls.api.add(cls.commits['C'], fail='Design screens and interaction smoke')

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def select(self, first=36, pins=None):
        return inputs.select(self.repo, self.commits['F'], first, pins or {}, REPO, api=self.api)

    def test_newest_qualifying_commit_of_every_step(self):
        chosen = self.select()
        self.assertEqual([(item['step'], item['commit']) for item in chosen],
                         [('036', self.commits['A0']), ('037', self.commits['B']), ('038', self.commits['E'])])
        for item in chosen:
            builder.check_ci(item['schema'], item['commit'], item['proof'])

    def test_pins(self):
        chosen = self.select(pins=inputs.parse_pins(f"037={self.commits['B']}"))
        self.assertEqual(chosen[1]['commit'], self.commits['B'])
        with self.assertRaisesRegex(inputs.InputsError, 'exactly the reviewed migrations'):
            self.select(pins={37: self.commits['E']})
        with self.assertRaisesRegex(inputs.InputsError, 'no commit .* complete green'):
            self.select(pins={37: self.commits['C']})
        with self.assertRaisesRegex(inputs.InputsError, 'not the kit commit or its ancestor'):
            self.select(pins={37: 'f' * 40})
        for bad in ('37=abc', f"039={'a' * 40}", f"037={'a' * 40} 037={'b' * 40}"):
            with self.assertRaises(inputs.InputsError):
                inputs.parse_pins(bad)
        self.assertEqual(inputs.parse_pins(f"036={'a' * 40}, 37={'b' * 40}"), {36: 'a' * 40, 37: 'b' * 40})

    def test_refusals(self):
        with self.assertRaisesRegex(inputs.InputsError, 'step 035: no commit'):
            self.select(first=35)
        with self.assertRaises(inputs.InputsError):
            inputs.select(self.repo, 'HEAD', 36, {}, REPO, api=self.api)

    def test_inputs_feed_the_builder_like_the_workflow(self):
        chosen = self.select()
        work = Path(self.tmp.name) / 'work'
        inputs.write(work / 'inputs', chosen)
        with self.assertRaisesRegex(inputs.InputsError, 'not empty'):
            inputs.write(work / 'inputs', chosen)
        steps = json.loads((work / 'inputs/steps.json').read_text())
        self.assertEqual(json.loads((work / 'inputs/matrix.json').read_text()),
                         {'include': [{'step': s['step'], 'commit': s['commit']} for s in steps]})
        args = []
        for step in steps:
            runtime = work / f'point-upgrade-runtime-{step["step"]}/runtime-{step["step"]}.zip'
            runtime.parent.mkdir(parents=True)
            runtime.write_bytes(runtime_zip(step['schema'], step['commit'], self.ledger))
            proof = work / f'inputs/ci-proof-{step["step"]}.json'
            proof.read_bytes().decode('ascii')
            args += ['--step', step['step'], step['commit'], str(runtime), str(proof)]
        kit = work / 'kit/PickChick-Obnovlenie'
        self.assertEqual(builder.main(['--output', str(kit), '--source', str(self.repo), '--kit-commit', self.commits['F'], *args]), 0)
        manifest = json.loads((kit / 'upgrade-kit.json').read_text())
        self.assertEqual(manifest['kitCommit'], self.commits['F'])
        self.assertEqual([(s['schema'], s['sourceCommit']) for s in manifest['steps']],
                         [(s['schema'], s['commit']) for s in steps])
        # SHA256SUMS.txt as the workflow writes it: one line per kit file, checked by sha256sum -c.
        files = sorted(p for p in kit.rglob('*') if p.is_file())
        sums = ''.join(f'{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.relative_to(kit.parent).as_posix()}\n' for p in files)
        (kit.parent / 'SHA256SUMS.txt').write_text(sums, encoding='utf-8')
        if shutil.which('sha256sum'):
            subprocess.run(['sha256sum', '--check', '--strict', '--quiet', 'SHA256SUMS.txt'], cwd=kit.parent, check=True)
        self.assertIn('PickChick-Obnovlenie/ПРОЧТИ.txt', sums)
        self.assertIn('PickChick-Obnovlenie/upgrade-kit.json', sums)


if __name__ == '__main__':
    unittest.main()

#!/usr/bin/env python3
"""Add only the public route of «Код из 4 цифр»; keep all installed files/routes.

POST /v1/pairing/claim (no account: the 4 digits from the back office are the credential) goes to
the API with cookies, Authorization and X-Device-Id removed, the resolved client address forwarded
(the API limits wrong codes per address and in total) and 1 KB bodies. Run after the API of this
release answers (an empty claim gets 400). Same procedure as point-install-gateway.py.

Run on VPS from verified source, with exact successful CI, CAS pins and shared lock.
Only PickChick gateway may be recreated. No DB, identity, payment or roadmap change.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil

ROOT = Path(__file__).resolve().parents[2]


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


r = load('pairing_claim_gateway_parent', ROOT/'infra/roadmap/remote-deploy.py')
p = load('pairing_claim_gateway_ci', ROOT/'infra/backoffice-login/release.py')
START = '\t# BEGIN PAIRING CLAIM\n'
END = '\t# END PAIRING CLAIM\n'


def candidate(original, source):
    r.require(original.count('\n\t@backoffice_get {') == 1, 'Exact route boundary required')
    r.require('/v1/pairing/' not in original and START not in original,
              'Pairing claim route already exists; inspect original outcome')
    r.require(source.count(START) == source.count(END) == 1, 'Source route block missing')
    block = START + source.split(START)[1].split(END)[0] + END
    r.require('method POST' in block and 'max_size 1KB' in block and
              'header_up -Cookie' in block and 'header_up -Authorization' in block and
              'header_up X-Forwarded-For {client_ip}' in block and 'Cache-Control no-store' in block,
              'Expected bounded credential-isolated route required')
    anchor = '\t@backoffice_get {'
    result = original.replace(anchor, block + '\n' + anchor, 1)
    r.require(result.replace(block+'\n', '', 1) == original, 'Unrelated route changed')
    return result


def compose_candidate(old, config, web):
    result = json.loads(json.dumps(old))
    r.require(set(result['services']) == {'gateway'}, 'Only gateway service is allowed')
    volumes = result['services']['gateway']['volumes']
    r.require(len(volumes) == 2 and {v['target'] for v in volumes} ==
              {'/etc/caddy/Caddyfile', '/srv/public'} and all(v['read_only'] for v in volumes),
              'Gateway mount profile changed')
    for v in volumes:
        v['source'] = str(config if v['target'] == '/etc/caddy/Caddyfile' else web)
    return result


def neighbors(before):
    now = r.containers()
    r.require({k: v for k, v in now.items() if k != r.GATEWAY} ==
              {k: v for k, v in before.items() if k != r.GATEWAY}, 'Neighbor changed')


LEGAL_PAGES = ('legal/terms.html', 'legal/privacy.html', 'legal/offer.html')


def verify_public_asset(item):
    """r.verify_public_asset (pinned elsewhere, kept as is) knows only terms/privacy without
    .html; the gateway serves the offer page (since 22.11) only as /legal/offer too. Same hash check."""
    name, expected = item
    if name not in LEGAL_PAGES:
        return r.verify_public_asset(item)
    path = '/' + name.removesuffix('.html')
    request = r.urllib.request.Request(r.ORIGIN + path)
    try:
        with r.urllib.request.urlopen(request, timeout=15) as response:
            status = response.status
            actual = r.hashlib.sha256()
            while chunk := response.read(1024 * 1024):
                actual.update(chunk)
    except r.urllib.error.HTTPError as error:
        raise RuntimeError('Existing public HTTP asset unavailable: ' + path +
                           ' (status ' + str(error.code) + ')') from None
    r.require(status == 200 and actual.hexdigest() == expected,
              'Existing public HTTP asset changed: ' + path + ' (status ' + str(status) + ')')


def verify(manifest, baseline):
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(verify_public_asset, manifest['files'].items()))
    for path, expected in baseline.items():
        response = r.http(path)
        r.require((response[0], response[1]) == expected, 'Existing endpoint changed: '+path)
    r.require(r.http('/health/live')[0] == 200 and r.http('/kitchen-live/health')[0] == 200,
              'Application health changed')
    status, _, headers = r.http('/v1/pairing/claim', method='POST', body={})
    r.require(status == 400 and headers.get('X-PickChick-Data') == 'pairing-claim',
              'Pairing claim route or its body check failed')
    # The route added before this one stays as it was.
    status, _, headers = r.http('/v1/point-install/inspect', method='POST', body={})
    r.require(status == 400 and headers.get('X-PickChick-Data') == 'point-install',
              'Point install route changed')


def main(a):
    os.umask(0o077)
    for value in (a.source_sha, a.expected_api_sha, a.expected_public_sha):
        r.require(re.fullmatch('[a-f0-9]{40}', value), 'Exact commit required')
    p.verify_ci(json.loads(a.ci_proof.read_text()), a.source_sha)
    # Source artifact is checked against the caller-provided, locally verified digest.
    r.require(p.digest((ROOT/'infra/domains/pairing-claim.Caddyfile').read_bytes()) ==
              a.source_config_sha256, 'Source configuration differs')
    a.expected_api_release = str(r.ROOT/'releases'/a.expected_api_sha)
    a.expected_public_release = str(r.ROOT/'public-https/releases'/a.expected_public_sha)
    old, api, before = r.baseline(a)
    original = old/'infra/public-staging/gateway.Caddyfile'
    new_text = candidate(original.read_text(), (ROOT/'infra/domains/pairing-claim.Caddyfile').read_text())
    manifest = r.public_files(old)
    baseline = {path: r.http(path)[:2] for path in ['/v1/capabilities', '/roadmap/health']}
    r.require(all(status == 200 for status, _ in baseline.values()), 'Baseline health failed')
    r.require(r.http('/v1/pairing/claim', method='POST', body={})[0] == 404,
              'Unexpected original route')
    if not a.apply:
        print(json.dumps({'validated': True, 'source_sha': a.source_sha, 'applied': False}))
        return
    outcome = {'source_sha': a.source_sha, 'status': 'preparing'}
    with r.lock(a.source_sha):
        r.require(r.baseline(a) == (old, api, before), 'Baseline drift after lock')
        release = r.ROOT/'public-https/releases'/a.source_sha
        r.require(not release.exists(), 'Immutable candidate already exists')
        target = release/'infra/public-staging'
        target.mkdir(parents=True)
        journal = release/'pairing-claim-release.json'
        switched = False
        try:
            shutil.copytree(old/'infra/public-staging/public-web', target/'public-web')
            r.require(r.public_files(release) == manifest, 'Public backup/copy differs')
            config = target/'gateway.Caddyfile'
            config.write_text(new_text)
            config.chmod(0o644)
            shutil.copyfile(original, release/'gateway.before')
            r.require((release/'gateway.before').read_bytes() == original.read_bytes(), 'Backup differs')
            old_compose = json.loads(r.run(r.compose(old/'infra/public-staging/compose.yaml')+
                                          ['config', '--format', 'json']))
            new_compose = compose_candidate(old_compose, config, target/'public-web')
            r.save(target/'compose.yaml', new_compose)
            r.save(release/'ci-proof.json', json.loads(a.ci_proof.read_text()))
            r.run(['docker', 'run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
                   '--cap-add', 'NET_BIND_SERVICE', '--security-opt', 'no-new-privileges:true',
                   '--tmpfs', '/tmp', '--tmpfs', '/config', '--tmpfs', '/data',
                   '-v', str(config)+':/etc/caddy/Caddyfile:ro', new_compose['services']['gateway']['image'],
                   'caddy', 'validate', '--config', '/etc/caddy/Caddyfile', '--adapter', 'caddyfile'])
            r.require(r.baseline(a) == (old, api, before), 'Baseline changed during prepare')
            switched = True
            r.run(r.compose(target/'compose.yaml') +
                  ['up', '-d', '--no-deps', '--wait', '--wait-timeout', '60', 'gateway'], timeout=120)
            r.require(r.gateway_mounts() == {'/etc/caddy/Caddyfile': str(config),
                      '/srv/public': str(target/'public-web')}, 'Candidate mounts differ')
            verify(manifest, baseline)
            neighbors(before)
            r.require(r.pointer(r.ROOT/'current') == api and
                      r.pointer(r.ROOT/'public-https/current') == old, 'Pointer drift')
            r.switch(r.ROOT/'public-https/current', release)
            outcome.update(status='deployed', gateway_sha256=r.digest(config),
                           previous_public_release=str(old), neighbors_preserved=True)
            r.save(journal, outcome)
        except r.Uncertain:
            outcome.update(status='uncertain', lock_retained=True)
            r.save(journal, outcome)
            raise
        except BaseException:
            try:
                if switched:
                    r.run(r.compose(old/'infra/public-staging/compose.yaml')+
                          ['up', '-d', '--no-deps', '--wait', '--wait-timeout', '60', 'gateway'], timeout=120)
                pointer = r.pointer(r.ROOT/'public-https/current')
                r.require(pointer in (old, release), 'Foreign public pointer')
                if pointer == release:
                    r.switch(r.ROOT/'public-https/current', old)
                r.baseline(a)
                neighbors(before)
                r.require(r.http('/v1/pairing/claim', method='POST', body={})[0] == 404,
                          'Rollback route failed')
                outcome.update(status='rolled_back')
                r.save(journal, outcome)
            except BaseException:
                r.save(journal, {**outcome, 'status': 'rollback_unverified', 'lock_retained': True})
                raise
            # Preserve evidence and release only our verified rolled-back lease.
    print(json.dumps(outcome))
    r.require(outcome['status'] == 'deployed', 'Gateway release rolled back')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('source-sha', 'source-config-sha256', 'expected-api-sha',
                 'expected-public-sha', 'expected-gateway-sha256'):
        parser.add_argument('--'+name, required=True)
    parser.add_argument('--ci-proof', type=Path, required=True)
    parser.add_argument('--apply', action='store_true')
    main(parser.parse_args())

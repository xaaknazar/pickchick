#!/usr/bin/env python3
"""The API compose of the «Установить основную кассу» release (owner 03.12.2026).

    python3 infra/staging/point-install-compose.py --base <live compose.calculator.json>
        --base-sha256 <hex> --sha <40 hex> --host-key-file /etc/ssh/ssh_host_ed25519_key.pub
        --token-file <secrets>/point-tunnel-keys.token --out <release>/infra/staging/compose.point-install.json

Copies the compose file the live API was started from and changes only:
  * the `image` of every service on pickchick-api:<old> to pickchick-api:<sha>;
  * the API environment gains BACKOFFICE_POINT_INSTALL_ENABLED=true, the tunnel point servers
    get (POINT_INSTALL_TUNNEL_HOST 185.129.51.103, _PORT 22, _USER pickchick-edge-link, _HOST_KEY
    from the host's own ed25519 key) and POINT_INSTALL_TUNNEL_KEYS_TOKEN (64 hex, from a file
    only the operator reads; install-point-tunnel-keys.sh gets the same file).
Everything else must stay byte-for-byte the same as JSON; the output is written 0600 and never
printed. Prints the new file's SHA-256 and the changed keys (names only).
"""
import argparse
import hashlib
import json
import os
import re
import sys

TUNNEL = {'POINT_INSTALL_TUNNEL_HOST': '185.129.51.103', 'POINT_INSTALL_TUNNEL_PORT': '22',
          'POINT_INSTALL_TUNNEL_USER': 'pickchick-edge-link'}
API_IMAGE = re.compile(r'^pickchick-api:([0-9a-f]{40})$')


def fail(message):
    raise SystemExit('point-install-compose: ' + message)


def host_key(text):
    parts = text.split()
    if len(parts) < 2 or parts[0] != 'ssh-ed25519' or not re.fullmatch(r'[A-Za-z0-9+/]{68}', parts[1]):
        fail('the host key file is not one ed25519 public key')
    return parts[0] + ' ' + parts[1]


def token(text):
    value = text.strip()
    if not re.fullmatch(r'[a-f0-9]{64}', value):
        fail('the token file must hold 64 hex characters')
    return value


def candidate(base, sha, key, secret):
    if not re.fullmatch(r'[0-9a-f]{40}', sha):
        fail('release sha must be 40 hex characters')
    result = json.loads(json.dumps(base))
    services = result.get('services')
    if not isinstance(services, dict) or 'api' not in services:
        fail('no api service in the base compose')
    changed = []
    for name, service in sorted(services.items()):
        m = API_IMAGE.match(str(service.get('image', '')))
        if m:
            if m.group(1) == sha:
                fail('the base already runs this release')
            service['image'] = 'pickchick-api:' + sha
            changed.append(name + '.image')
    if 'api.image' not in changed:
        fail('the api service does not run a pickchick-api image')
    env = services['api'].get('environment')
    if not isinstance(env, dict):
        fail('the api environment must be a mapping')
    if any(k.startswith(('BACKOFFICE_POINT_INSTALL', 'POINT_INSTALL')) for k in env):
        fail('the base already has point install settings')
    if env.get('BACKOFFICE_ENABLED') != 'true':
        fail('the back office is off in the base; point install needs it')
    add = {'BACKOFFICE_POINT_INSTALL_ENABLED': 'true', **TUNNEL,
           'POINT_INSTALL_TUNNEL_HOST_KEY': key, 'POINT_INSTALL_TUNNEL_KEYS_TOKEN': secret}
    env.update(add)
    changed += ['api.environment.' + k for k in sorted(add)]
    # Nothing else: removing what was added gives the base back.
    check = json.loads(json.dumps(result))
    for name, service in check['services'].items():
        if name + '.image' in changed:
            service['image'] = base['services'][name]['image']
    for k in add:
        del check['services']['api']['environment'][k]
    if check != base:
        fail('unexpected difference from the base')
    return result, changed


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('base', 'base-sha256', 'sha', 'host-key-file', 'token-file', 'out'):
        parser.add_argument('--' + name, required=True)
    a = parser.parse_args(argv)
    with open(a.base, 'rb') as handle:
        raw = handle.read()
    if hashlib.sha256(raw).hexdigest() != a.base_sha256:
        fail('the base compose differs from the expected SHA-256')
    with open(a.host_key_file, encoding='ascii') as handle:
        key = host_key(handle.read())
    with open(a.token_file, encoding='ascii') as handle:
        secret = token(handle.read())
    result, changed = candidate(json.loads(raw), a.sha, key, secret)
    if os.path.exists(a.out):
        fail('the output exists already')
    data = (json.dumps(result, indent=2, sort_keys=True) + '\n').encode()
    fd = os.open(a.out, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'wb') as handle:
        handle.write(data)
    print(json.dumps({'out': a.out, 'sha256': hashlib.sha256(data).hexdigest(), 'changed': changed}))


if __name__ == '__main__':
    main(sys.argv[1:])

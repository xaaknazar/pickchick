#!/bin/sh
# sshd AuthorizedKeysCommand of the tunnel account (owner 02.12.2026, «Установить кассу»):
# prints the keys of point servers installed from a back-office code, with the same
# restrictions as the hand-written key of infra/staging/install-edge-tunnel-account.sh.
# Installed by infra/staging/install-point-tunnel-keys.sh; runs as its own account, which alone
# reads the header file with the API token. Any failure prints nothing: sshd then knows only the
# keys in authorized_keys, exactly as before this command existed.
set -u
account=pickchick-edge-link
url=${2:-http://127.0.0.1:13100/internal/v1/point-install/tunnel-keys}
header=${3:-/etc/pickchick/point-tunnel-keys.header}
[ "$#" -ge 1 ] && [ "$1" = "$account" ] || exit 0
curl -fsS --max-time 3 --noproxy '*' --proto =http -H "@$header" "$url" 2>/dev/null |
  head -n 1000 |
  grep -E '^ssh-ed25519 [A-Za-z0-9+/]{68}$' |
  sed 's|^|restrict,port-forwarding,permitopen="127.0.0.1:13100",command="/usr/sbin/nologin" |'
exit 0

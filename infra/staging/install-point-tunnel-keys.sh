#!/usr/bin/env bash
# Root-only, on the VPS, after install-edge-tunnel-account.sh: the tunnel account also accepts
# the keys of point servers installed from a back-office code (owner 02.12.2026). The keys come
# from the API (GET /internal/v1/point-install/tunnel-keys, POINT_INSTALL_TUNNEL_KEYS_TOKEN) through
# sshd AuthorizedKeysCommand, run as its own system account. The hand-written key in
# authorized_keys keeps working. Argument: a file with the same 64-hex token the API has.
# Undo: remove the sshd snippet, `sshd -t`, `systemctl reload ssh`.
set -euo pipefail
export LC_ALL=C
[[ $EUID == 0 ]] || { echo 'Run from the VPS root console.' >&2; exit 1; }
[[ $# == 1 && -f $1 && ! -L $1 ]] || { echo 'Supply one token file.' >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
account=pickchick-tunnel-keys
tunnel=pickchick-edge-link
command=/usr/local/libexec/pickchick-point-tunnel-keys
header=/etc/pickchick/point-tunnel-keys.header
config=/etc/ssh/sshd_config.d/61-pickchick-point-tunnel-keys.conf
token=$(tr -d '[:space:]' < "$1")
[[ $token =~ ^[a-f0-9]{64}$ ]] || { echo 'The token must be 64 hex characters.' >&2; exit 1; }
getent passwd "$tunnel" >/dev/null || { echo 'Run install-edge-tunnel-account.sh first.' >&2; exit 1; }
[[ ! -e $config ]] || { echo 'Setup exists; inspect it.' >&2; exit 1; }
command -v curl >/dev/null || { echo 'curl is missing.' >&2; exit 1; }
# The API must already answer with this token, or every new point would be refused silently.
code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 --noproxy '*' \
  -H "@"<(printf 'Authorization: Bearer %s\n' "$token") \
  http://127.0.0.1:13100/internal/v1/point-install/tunnel-keys)
[[ $code == 200 ]] || { echo "The API answered $code; set POINT_INSTALL_TUNNEL_KEYS_TOKEN first." >&2; exit 1; }

getent passwd "$account" >/dev/null ||
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$account"
install -d -m 755 -o root -g root /usr/local/libexec /etc/pickchick
install -m 755 -o root -g root "$here/point-tunnel-keys.sh" "$command"
umask 077
printf 'Authorization: Bearer %s\n' "$token" > "$header.new"
chown "$account:$account" "$header.new"
chmod 400 "$header.new"
mv "$header.new" "$header"
(set -o noclobber; cat > "$config" <<CONFIG
Match User $tunnel
    AuthorizedKeysCommand $command %u
    AuthorizedKeysCommandUser $account
Match all
CONFIG
)
chmod 644 "$config"
/usr/sbin/sshd -t || { rm -f "$config"; echo 'sshd refused the setting; nothing changed.' >&2; exit 1; }
effective=$(/usr/sbin/sshd -T -C user="$tunnel",host=localhost,addr=127.0.0.1)
grep -Fxq "authorizedkeyscommand $command %u" <<< "$effective" &&
  grep -Fxq "authorizedkeyscommanduser $account" <<< "$effective" ||
  { rm -f "$config"; echo 'Effective policy differs; nothing changed.' >&2; exit 1; }
# The command answers as its own account before sshd is told about it.
runuser -u "$account" -- "$command" "$tunnel" >/dev/null
systemctl reload ssh
echo "READY: $tunnel also accepts keys of point servers installed from a back-office code."

#!/usr/bin/env python3
"""Back-office read routes ops/costing and ops/kitchen-speed for the installed gateway (28.11.2026).

Reads the INSTALLED gateway Caddyfile on stdin and prints the candidate on stdout.
The installed file differs from the repository copy (feed route, TipTopPay routes), so only
the reviewed @backoffice_get group is extended. Everything else stays byte-for-byte.
Accepts the 17.11 baseline (no costing) or one that already has costing; refuses a second run.
"""
import sys

HEAD = 'path_regexp backoffice_get ^/v1/admin/backoffice/branches/'
OLD = ('|staff-assignments)|/orders/', '|staff-assignments|costing)|/orders/')
NEW = '|staff-assignments|costing|kitchen-speed)|/orders/'


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def extend(text):
    require('kitchen-speed' not in text, 'Already applied')
    lines = [i for i, line in enumerate(text.split('\n')) if HEAD in line]
    require(len(lines) == 1, 'Back-office GET group not found exactly once')
    found = [old for old in OLD if text.count(old) == 1]
    require(len(found) == 1 and sum(text.count(old) for old in OLD) == 1, 'Back-office GET baseline differs')
    line = text.split('\n')[lines[0]]
    require(found[0] in line, 'Baseline is outside the back-office GET group')
    result = text.replace(found[0], NEW, 1)
    require(len(result) - len(text) == len(NEW) - len(found[0]), 'Unexpected change size')
    return result


if __name__ == '__main__':
    data = sys.stdin.buffer.read().decode('utf-8')
    sys.stdout.buffer.write(extend(data).encode('utf-8'))

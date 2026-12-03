import importlib.util
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('claim_gateway', ROOT/'infra/public-staging/pairing-claim-gateway.py')
g = importlib.util.module_from_spec(spec)
spec.loader.exec_module(g)
spec = importlib.util.spec_from_file_location('install_gateway', ROOT/'infra/public-staging/point-install-gateway.py')
install = importlib.util.module_from_spec(spec)
spec.loader.exec_module(install)


class PairingClaimGatewayTests(unittest.TestCase):
    """«Код из 4 цифр» (owner 03.12.2026): one more public route, nothing else changes."""

    def test_only_the_claim_block_is_added_next_to_the_installed_point_install_route(self):
        source = (ROOT/'infra/domains/pairing-claim.Caddyfile').read_text()
        block = g.START + source.split(g.START)[1].split(g.END)[0] + g.END
        base = (ROOT/'infra/public-staging/gateway.Caddyfile').read_text()
        # The VPS gateway already carries the point install route (03.12.2026).
        old = install.candidate(base, (ROOT/'infra/domains/point-install.Caddyfile').read_text())
        new = g.candidate(old, source)
        self.assertEqual(new.replace(block+'\n', ''), old)
        self.assertIn('path /v1/pairing/claim\n', block)
        self.assertIn('header_up -Authorization', block)
        self.assertIn('header_up -Cookie', block)
        self.assertIn('header_up X-Forwarded-For {client_ip}', block)
        self.assertIn('max_size 1KB', block)
        with self.assertRaises(RuntimeError):
            g.candidate(new, source)
        with self.assertRaises(RuntimeError):
            g.candidate(old.replace('@backoffice_get {', '@different {'), source)


if __name__ == '__main__':
    unittest.main()

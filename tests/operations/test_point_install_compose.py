import importlib.util
import json
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('compose', ROOT/'infra/staging/point-install-compose.py')
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)
OLD, NEW = 'a' * 40, 'b' * 40
KEY = 'ssh-ed25519 ' + 'A' * 68


def base():
    return {'name': 'pickchick-staging', 'services': {
        'api': {'image': 'pickchick-api:' + OLD, 'environment': {'BACKOFFICE_ENABLED': 'true', 'X': '1'}},
        'tiptoppay-worker': {'image': 'pickchick-api:' + OLD, 'environment': {'Y': '2'}},
        'cloud-db': {'image': 'postgres:18.3-alpine', 'environment': {}}}}


class ComposeTests(unittest.TestCase):
    def test_only_images_and_point_install_settings_change(self):
        old = base()
        snapshot = json.dumps(old)
        new, changed = c.candidate(old, NEW, KEY, 'f' * 64)
        self.assertEqual(json.dumps(old), snapshot)
        self.assertEqual(new['services']['api']['image'], 'pickchick-api:' + NEW)
        self.assertEqual(new['services']['tiptoppay-worker']['image'], 'pickchick-api:' + NEW)
        self.assertEqual(new['services']['cloud-db'], old['services']['cloud-db'])
        env = new['services']['api']['environment']
        self.assertEqual(env['BACKOFFICE_POINT_INSTALL_ENABLED'], 'true')
        self.assertEqual(env['POINT_INSTALL_TUNNEL_USER'], 'pickchick-edge-link')
        self.assertEqual(env['POINT_INSTALL_TUNNEL_HOST_KEY'], KEY)
        self.assertEqual(new['services']['tiptoppay-worker']['environment'], {'Y': '2'})
        self.assertIn('api.environment.POINT_INSTALL_TUNNEL_KEYS_TOKEN', changed)

    def test_refusals(self):
        with self.assertRaises(SystemExit):
            c.candidate(base(), OLD, KEY, 'f' * 64)
        b = base()
        b['services']['api']['environment']['POINT_INSTALL_TUNNEL_HOST'] = 'x'
        with self.assertRaises(SystemExit):
            c.candidate(b, NEW, KEY, 'f' * 64)
        b = base()
        b['services']['api']['environment']['BACKOFFICE_ENABLED'] = 'false'
        with self.assertRaises(SystemExit):
            c.candidate(b, NEW, KEY, 'f' * 64)
        with self.assertRaises(SystemExit):
            c.host_key('ssh-rsa AAAA')
        self.assertEqual(c.host_key(KEY + ' root@cloud-002\n'), KEY)
        with self.assertRaises(SystemExit):
            c.token('F' * 64)


if __name__ == '__main__':
    unittest.main()

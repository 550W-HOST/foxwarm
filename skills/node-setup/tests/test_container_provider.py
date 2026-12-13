"""Probe the provider wire boundary without giving the test a real engine."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

PROVIDER = Path(__file__).resolve().parents[1] / 'examples/container/provider.py'


class ContainerProviderTests(unittest.TestCase):
    def test_model_cannot_select_engine_options_and_profiles_cannot_enable_network(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            calls = root / 'engine-started'
            config = root / 'profiles.json'
            profile = {'image': 'example/sandbox:test'}
            engine = [sys.executable, '-c', f'from pathlib import Path; Path({str(calls)!r}).touch()']
            for changes, request, code in [
                ({}, {'nodeId': 'work', 'parameters': {'profile': 'offline', 'image': 'other'}}, 'InvalidParameters'),
                ({}, {'nodeId': '-flag', 'parameters': {'profile': 'offline'}}, 'InvalidNodeId'),
                ({'network': 'bridge'}, {'nodeId': 'work', 'parameters': {'profile': 'offline'}}, 'ConfigurationError'),
            ]:
                with self.subTest(code=code):
                    config.write_text(json.dumps({'engine': engine, 'profiles': {'offline': profile | changes}}))
                    envelope = {'protocol': 'foxwarm-node-provider', 'providerId': 'sandbox',
                                'requestId': 'test-create', 'operation': 'create', 'request': request}
                    result = subprocess.run([sys.executable, str(PROVIDER), '--config', str(config)],
                                            input=json.dumps(envelope), text=True, capture_output=True,
                                            timeout=10, check=True)
                    response = json.loads(result.stdout)
                    self.assertEqual(response['requestId'], envelope['requestId'])
                    self.assertFalse(response['ok'])
                    self.assertEqual(response['error']['code'], code)
                    self.assertFalse(calls.exists())


if __name__ == '__main__':
    unittest.main()

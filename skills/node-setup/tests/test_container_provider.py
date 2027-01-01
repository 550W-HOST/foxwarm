"""Probe the provider wire boundary without giving the test a real engine."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

PROVIDER = Path(__file__).resolve().parents[1] / 'examples/container/provider.py'


class ContainerProviderTests(unittest.TestCase):
    def test_tree_budgets_are_committed_for_entire_subtrees(self):
        # Use the adapter's pure admission code without giving it host or engine access.
        import runpy
        tree = runpy.run_path(str(PROVIDER.with_name('tree.py')))
        admit, allocation = tree['admit'], tree['allocation']
        empty = tree['ZERO']
        leaf = {'cpus': 0.5, 'memory': '128m', 'diskMiB': 32, 'children': empty}
        budget = allocation(leaf)
        branch = allocation(dict(leaf, children=budget))
        root = {'node': 'team', 'parent': '', 'charge': allocation(dict(leaf, children=branch)), 'reserve': branch}
        child = {'node': 'child', 'parent': 'pool/team', 'charge': branch, 'reserve': budget, 'status': 'exited'}
        admit([root], 'pool', 'pool/team', branch, 3)
        admit([root, child], 'pool', 'pool/child', budget, 3)
        # The nested reservation stays charged even while stopped, and doesn't count twice at root level.
        admit([root, child], 'pool', None, budget, 4)
        with self.assertRaisesRegex(tree['ProviderError'], 'no room'):
            admit([root, child], 'pool', None, budget, 3)
        with self.assertRaisesRegex(tree['ProviderError'], 'Not enough'):
            admit([root, child], 'pool', 'pool/team', budget, 3)
        for resource in budget:
            with self.subTest(resource=resource), self.assertRaisesRegex(tree['ProviderError'], resource):
                admit([root], 'pool', 'pool/team', branch | {resource: branch[resource] + 1}, 3)

    def test_only_local_docker_tree_profiles_opt_in_to_dynamic_parents(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / 'profile.json'
            envelope = {'protocol': 'foxwarm-node-provider', 'providerId': 'sandbox',
                        'requestId': 'check', 'operation': 'describe'}
            profile = {'image': 'sandbox', 'user': '1000:1000', 'cpus': 1, 'memory': '128m', 'pids': 50}
            tree = {'directory': str(Path(directory).resolve()), 'firstProject': 20000}

            def describe(value):
                config.write_text(json.dumps(value))
                result = subprocess.run([sys.executable, str(PROVIDER), '--config', str(config)],
                                        input=json.dumps(envelope), text=True, capture_output=True,
                                        timeout=10, check=True)
                return json.loads(result.stdout)

            basic = {'profiles': {'worker': profile}, 'engine': ['docker']}
            self.assertNotIn('dynamicParent', describe(basic)['result'])
            self.assertFalse(describe(basic | {'tree': tree})['ok'])
            profile['diskMiB'] = 64
            self.assertTrue(describe(basic | {'tree': tree})['result']['dynamicParent'])
            self.assertFalse(describe(basic | {'tree': tree, 'engine': ['podman']})['ok'])

    def test_tree_reclaims_only_unoccupied_projects_and_separates_command_storage(self):
        import runpy
        import shutil
        from unittest.mock import Mock, patch
        tree = runpy.run_path(str(PROVIDER.with_name('tree.py')))
        with tempfile.TemporaryDirectory() as directory:
            settings = {'directory': directory, 'firstProject': 20000, 'mount': directory}
            config = {'tree': settings, 'maxNodes': 2}
            engine = Mock()
            engine.run.side_effect = [(0, b'null'), (0, b'2 []')]
            profile = {'image': 'worker', 'user': '1000:1000', 'memory': '128m', 'cpus': 1,
                       'diskMiB': 32, 'children': tree['ZERO']}
            stopped = {'project': 20000, 'parent': '', 'charge': tree['allocation'](profile)}
            live = Path(directory) / 'foxwarm-20000'
            orphan = Path(directory) / 'foxwarm-20001'
            for path in [live, orphan]:
                path.mkdir()
                (path / 'file').touch()
            projects = {}

            def admin(command, *args):
                if command == 'rm':
                    self.assertEqual(args[-1], str(orphan))
                    shutil.rmtree(orphan)
                if command == 'xfs_quota':
                    if args[2] == 'state -p':
                        return 'Enforcement: ON'
                    if args[2].startswith('project '):
                        folder, number = args[2].rsplit(' ', 2)[1:]
                        projects[Path(folder).name] = number

            prepare = tree['prepare']
            with patch.dict(prepare.__globals__, admin=admin):
                prepare(engine, config, 'pool', {'context': {}}, profile, [stopped], {})
            self.assertTrue((live / 'file').exists())
            self.assertFalse((orphan / 'file').exists())
            self.assertNotEqual(projects['work'], projects['state'])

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

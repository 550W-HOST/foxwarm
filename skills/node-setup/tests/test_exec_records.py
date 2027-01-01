"""Exercise the shared SSH/container helper with actual detached processes on Linux."""
import base64
import concurrent.futures
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
import uuid


HELPER = Path(__file__).resolve().parents[1] / 'examples/linux-ssh/target.py'
if sys.platform.startswith('linux'):
    spec = importlib.util.spec_from_file_location('target', HELPER)
    target = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(target)


@unittest.skipUnless(sys.platform.startswith('linux'), 'requires Linux process identity')
class ExecRecordTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def start(self, command, supervisor=None, env=None):
        launcher = [sys.executable, str(HELPER)]
        if supervisor:
            launcher = [sys.executable, '-c', f'_FOXWARM_HELPER_SOURCE = {supervisor!r}; exec({HELPER.read_text()!r})']
        request = {'operation': 'exec-start', 'request': {'command': command, 'env': env or {}},
                   'defaultCwd': str(self.root), 'stateDir': str(self.root)}
        response = subprocess.run(launcher, input=json.dumps(request),
                                  text=True, capture_output=True, check=True, timeout=10)
        return json.loads(response.stdout)['result']

    def wait(self, receipt):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            status = target.poll(receipt, self.root)
            if status['state'] != 'running':
                self.assertEqual(status.get('exitCode'), 0, status)
                return
            time.sleep(.01)
        self.fail('Supervisor did not report completion')

    def read(self, receipt, offset, count):
        response = target.filesystem({'operation': 'read', 'path': receipt['outputPath'],
                                      'offset': offset, 'count': count}, str(self.root), self.root)
        return base64.b64decode(response['dataBase64'])

    def record(self, age, collected=False):
        directory = self.root / str(uuid.uuid4())
        directory.mkdir()
        (directory / 'output.log').write_bytes(b'log')
        (directory / ('collected' if collected else 'process.json')).write_text('{}')
        status = directory / 'status.json'
        target.atomic_json(status, {'state': 'finished', 'exitCode': 0})
        when = time.time() - age
        os.utime(status, (when, when))
        return directory

    def test_concurrent_starts_and_pressure_protect_shell_unpolled_and_incomplete_reads(self):
        with concurrent.futures.ThreadPoolExecutor(6) as pool:
            receipts = list(pool.map(self.start, [f'printf value{i}' for i in range(12)]))
        runners = list(self.root.glob('runner-*.py'))
        self.assertEqual(len(runners), 1)
        self.assertEqual(runners[0].read_text(), HELPER.read_text())
        obsolete = self.root / ('runner-' + 'a' * 64 + '.py')
        obsolete.touch()
        os.utime(obsolete, (1, 1))
        target.reclaim(self.root)
        self.assertFalse(obsolete.exists())
        self.assertTrue(runners[0].is_file())
        live = self.start('while [ ! -f done ]; do sleep .05; done')
        try:
            argv = Path(f'/proc/{live["pid"]}/cmdline').read_bytes().split(b'\0')
            self.assertEqual(argv[1:-1], [b'-I', os.fsencode(runners[0]), b'--run', os.fsencode(Path(live['outputPath']).parent)])
            for receipt in receipts:
                self.wait(receipt)
            for i, receipt in enumerate(receipts[1:], 1):
                self.assertEqual(self.read(receipt, 0, 32), f'value{i}'.encode())
            self.assertEqual(self.read(receipts[0], 0, 1), b'v')
            empty = self.start(':')
            self.wait(empty)
            target.filesystem({'operation': 'stat', 'path': empty['outputPath']}, str(self.root), self.root)
            with patch.object(time, 'time', return_value=time.time() + 3601):
                target.reclaim(self.root, emergency=True)
            self.assertEqual(target.poll(live, self.root)['state'], 'running')
            self.assertEqual(self.read(receipts[0], 1, 32), b'alue0')
            for receipt in receipts[1:] + [empty]:
                lost = target.poll(receipt, self.root)
                self.assertEqual(lost['state'], 'lost')
                self.assertIn('expire', lost['reason'])
                with self.assertRaisesRegex(FileNotFoundError, 'expire'):
                    self.read(receipt, 0, 100)
        finally:
            (self.root / 'done').touch()
            self.wait(live)

    def test_old_records_migrate_after_tracking_window_and_keep_newest_within_budget(self):
        old = self.record(90000)
        recent = self.record(30)
        for directory in (old, recent):
            (directory / 'runner.py').write_bytes(b'x' * 12000)
        unrelated = self.root / 'workspace'
        unrelated.mkdir()
        entries = [self.record(age, True) for age in range(1100)]
        volume = os.statvfs(self.root)
        small = os.statvfs_result((4096, 4096, 16384, *volume[3:]))
        with patch.object(os, 'statvfs', return_value=small):
            target.reclaim(self.root)
            self.assertFalse(old.exists())
            self.assertTrue(unrelated.exists())
            self.assertEqual([p for p in entries if p.exists()], entries[:1024])
            self.wait({'ref': 'process:' + recent.name})
            (entries[0] / 'output.log').write_bytes(b'x' * (20 * target.MIB))
            target.reclaim(self.root)
            self.assertTrue(entries[0].exists())
            self.assertFalse(entries[1023].exists())
            self.assertTrue(recent.exists())

    def test_isolated_runner_passes_environment_and_keeps_recent_logs(self):
        receipt = self.start('printf "%s:%s" "$PYTHONPATH" "$SAMPLE"',
                             env={'PYTHONPATH': 'custom/path', 'SAMPLE': 'example'})
        self.wait(receipt)
        self.assertEqual(self.read(receipt, 0, 100), b'custom/path:example')
        reserve = self.root / '.reserve'
        self.assertGreaterEqual(reserve.stat().st_blocks * 512, target.MIB)
        log = Path(receipt['outputPath'])
        older = self.record(3601, True)
        target.reclaim(self.root, emergency=True)
        self.assertFalse(older.exists())
        self.assertTrue(log.exists())
        volume = os.statvfs(self.root)
        full = os.statvfs_result((*volume[:3], 0, 0, *volume[5:]))
        with patch.object(os, 'statvfs', return_value=full):
            target.reclaim(self.root, emergency=True)
        self.assertFalse(log.exists())

    def test_live_cwd_can_disappear_before_shell_exit_is_published(self):
        directory = self.root / str(uuid.uuid4())
        directory.mkdir()
        for name in ('process.json', 'shell.json'):
            target.atomic_json(directory / name, {'pid': os.getpid(), 'identity': target.identity(os.getpid())})
        with patch.object(os, 'readlink', side_effect=PermissionError):
            result = target.poll({'ref': 'process:' + directory.name}, self.root)
        self.assertEqual(result, {'state': 'running'})

    def test_partial_launch_directories_expire_after_a_day(self):
        empty, partial, recent = [self.root / str(uuid.uuid4()) for _ in range(3)]
        for directory in (empty, partial, recent):
            directory.mkdir()
        (partial / 'command.sh').touch()
        for directory in (empty, partial):
            os.utime(directory, (1, 1))
        target.reclaim(self.root)
        self.assertFalse(empty.exists() or partial.exists())
        self.assertTrue(recent.exists())

    def test_full_volume_reclaims_before_launch_without_waiting_for_migration(self):
        stale = [self.record(90000) for _ in range(200)]
        pending = self.record(120)
        volume = os.statvfs(self.root)
        full = os.statvfs_result((*volume[:3], 0, 0, *volume[5:]))
        # The first shared script must fit even on a full volume.
        def launch(*args, **kwargs):
            remaining = sum(path.exists() for path in stale)
            self.assertGreater(remaining, 0)
            self.assertLess(remaining, len(stale))
            self.assertTrue(pending.exists())
            raise InterruptedError()

        original_runner = target.runner

        def first_install(root):
            self.assertLess(sum(path.exists() for path in stale), len(stale))
            return original_runner(root)

        with patch.object(os, 'statvfs', return_value=full), patch.object(subprocess, 'Popen', side_effect=launch), \
                patch.object(target, 'runner', side_effect=first_install):
            with self.assertRaises(InterruptedError):
                target.start({'command': ':'}, str(self.root), self.root)

    def test_killed_supervisor_leaves_tail_until_its_shell_is_gone(self):
        directory = self.root / str(uuid.uuid4())
        directory.mkdir()
        receipt = {'ref': 'process:' + directory.name}
        target.atomic_json(directory / 'process.json', {'pid': os.getpid(), 'identity': None})
        target.atomic_json(directory / 'shell.json', {'pid': os.getpid(), 'identity': target.identity(os.getpid())})
        (directory / 'output.log').touch()
        tail = directory / 'tail.log'
        tail.write_text('diagnostics')
        os.utime(directory, (1, 1))
        target.reclaim(self.root)
        self.assertIn(str(tail), target.poll(receipt, self.root)['reason'])
        (directory / 'shell.json').unlink()
        os.utime(directory, (1, 1))
        target.reclaim(self.root)
        self.assertFalse(directory.exists())

    def test_oversize_line_and_storage_failure_do_not_interrupt_producer(self):
        path = self.root / 'output.log'
        data = ('一行' * 3000).encode()
        with path.open('wb') as stream, patch.object(target, 'log_limit', return_value=4096):
            log = target.CommandLog(self.root, stream)
            for pos in range(0, len(data), 257):
                log.write(data[pos:pos + 257])
            log.finish()
        self.assertTrue(path.read_bytes().endswith('一行'.encode()))
        with subprocess.Popen(['head', '-c', '1000000', '/dev/zero'], stdout=subprocess.PIPE) as producer:
            with patch.object(log, 'write', side_effect=OSError('out of space')):
                results = []
                target.capture(producer, log, lambda code, failed: results.append((code, failed)))
                self.assertEqual(results, [(0, True)])
            self.assertEqual(producer.wait(timeout=5), 0)

    def eventually(self, predicate):
        deadline = time.monotonic() + 10
        while not predicate():
            self.assertLess(time.monotonic(), deadline)
            time.sleep(.01)

    def test_inherited_output_is_live_after_completion_until_eof(self):
        # A writer keeps producing data after the shell, and is still available for
        # a second request after execution tracking, receipt and low-space cleanup.
        writer = ('for i in {1..100}; do echo "tick $i"; '
                  'if [ -f finish ]; then echo LAST; exit; fi; sleep .05; done')
        for launcher in ('bash', 'setsid bash', 'nohup bash'):
            with self.subTest(launcher=launcher):
                receipt = self.start(f"echo READY; {launcher} -c '{writer}' &")
                log = Path(receipt['outputPath'])
                directory = log.parent
                try:
                    self.wait(receipt)
                    self.assertEqual(target.stop(receipt, self.root)['state'], 'finished')
                    with patch.object(time, 'time', return_value=time.time() + 90000):
                        target.reclaim(self.root)
                    before = self.read(receipt, 0, 4096)
                    self.assertTrue(before.startswith(b'READY\n'))
                    self.assertTrue((directory / 'collected').exists())
                    with patch.object(time, 'time', return_value=time.time() + 3601):
                        target.reclaim(self.root, emergency=True)
                    self.eventually(lambda: log.stat().st_size > len(before))
                    self.assertTrue(log.read_bytes().startswith(before))
                finally:
                    (self.root / 'finish').touch()
                self.eventually(lambda: log.read_bytes().endswith(b'LAST\n'))
                self.eventually(lambda: not (directory / 'shell.json').exists())
                with patch.object(time, 'time', return_value=time.time() + 3601):
                    target.reclaim(self.root, emergency=True)
                self.assertFalse(directory.exists())
                (self.root / 'finish').unlink()

    def test_background_rotation_and_explicit_redirection(self):
        receipt = self.start('printf first; (while [ ! -f more ]; do sleep .02; done; '
                             'head -c 9000000 /dev/zero; echo FINAL) &', self.small_runner())
        try:
            self.wait(receipt)
            self.assertEqual(self.read(receipt, 0, 20), b'first')
        finally:
            (self.root / 'more').touch()
        log = Path(receipt['outputPath'])
        self.eventually(lambda: not (log.parent / 'shell.json').exists())
        self.assertLessEqual(log.stat().st_size, 4 * target.MIB)
        self.assertTrue(log.read_bytes().startswith(b'first'))
        self.assertTrue(log.read_bytes().endswith(b'FINAL\n'))
        self.assertFalse(list(log.parent.glob('tail*.log')))
        receipt = self.start('(sleep .2; echo redirected) > service.log 2>&1 &')
        self.wait(receipt)
        self.eventually(lambda: (self.root / 'service.log').read_text() == 'redirected\n')
        self.assertEqual(self.read(receipt, 0, 4096), b'')

    def small_runner(self):
        return (f'import sys; sys.path.insert(0, {str(HELPER.parent)!r}); import target; '
                'target.log_limit = lambda volume: 4 * target.MIB; target.main()')

    def test_live_rotation_keeps_published_offsets_and_merges_utf8_at_line_boundary(self):
        source = self.small_runner()
        row = ('中文' * 35 + '\n').encode()
        part = row * 30000
        cmd = ('python3 -c \'import sys;sys.stdout.buffer.write(("中文"*35+"\\n").encode()*30000)\'; '
               'while [ ! -f more ]; do sleep .02; done; '
               'python3 -c \'import sys;sys.stdout.buffer.write(("中文"*35+"\\n").encode()*30000)\'; echo LAST')
        receipt = self.start(cmd, source)
        directory = Path(receipt['outputPath']).parent
        deadline = time.monotonic() + 10
        try:
            while not (directory / 'tail.previous.log').exists():
                self.assertLess(time.monotonic(), deadline)
                time.sleep(.01)
            published = Path(receipt['outputPath']).read_bytes()
            self.assertIn(b'tail.log', published)
            self.assertEqual(self.read(receipt, 8181, 1000), part[8181:9181])
        finally:
            (self.root / 'more').touch()
            self.wait(receipt)
        final = Path(receipt['outputPath']).read_bytes()
        self.assertLessEqual(len(final), 4 * target.MIB)
        self.assertTrue(final.startswith(published))
        self.assertFalse(list(directory.glob('tail*.log')))
        self.assertFalse((directory / 'runner.py').exists())
        match = re.search(rb'\[foxwarm: (\d+) bytes omitted from the middle\]\n', final)
        tail = final[match.end():]
        self.assertTrue(tail.startswith(row))
        full = part + part + b'LAST\n'
        head = published.split(b'\n[foxwarm:')[0]
        self.assertEqual(tail, full[len(head) + int(match[1]):])


if __name__ == '__main__':
    unittest.main()

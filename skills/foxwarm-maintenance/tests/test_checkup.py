import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/checkup.py'


class CheckupTests(unittest.TestCase):
    def report(self, root):
        env = {key: value for key, value in os.environ.items() if key != 'FOXWARM_AGENTS_DIR'}
        result = subprocess.run([sys.executable, str(SCRIPT), str(root)], capture_output=True, text=True, check=True, env=env)
        return json.loads(result.stdout)

    def test_reports_memory_failures_and_unrestricted_chats(self):
        with tempfile.TemporaryDirectory() as directory:
            root, now = Path(directory), int(time.time() * 1000)
            state = root / 'state'
            (state / 'logs').mkdir(parents=True)
            for agent, text in (('base', 'b' * 10), ('desk', 'd' * 5), ('team', 't' * 3)):
                (root / 'agents' / agent / 'memory').mkdir(parents=True)
                (root / 'agents' / agent / 'memory/MEMORY.md').write_text(text)
            (state / 'agents.json').write_text(json.dumps({'team': {'inherit': 'base', 'createdBy': 'base'}, 'base': {'rules': [{'id': 'r'}]}}))
            (state / 'timers.json').write_text(json.dumps({'timers': [
                {'id': 'good', 'sessionId': 'desk/main', 'recentRuns': [{'at': now, 'outcome': 'delivered'}]},
                {'id': 'bad', 'sessionId': 'desk/main', 'cron': '0 2 * * *', 'message': 'Back up', 'recentRuns': [
                    {'at': now, 'outcome': 'failed', 'error': 'no route'}, {'at': now, 'outcome': 'delivered'}]},
            ]}))
            (state / 'channels.json').write_text(json.dumps({'channels': {
                'webui:main': {'sessionId': 'main'}, 'telegram:-1': {'sessionId': 'desk/main', 'dangerouslyAllowAllUsers': True},
                'telegram:-2': 'team/main', 'telegram:-3': {'sessionId': 'desk/main', 'mode': 'send-only'}}}))
            (state / 'logs/foxwarm.log').write_text(
                '[2026-12-31 04:16:41.939 +0800] ERROR: Channel telegram: rejected (401).\n'
                '[2026-12-31 04:16:46.938 +0800] INFO: Channel telegram (telegram) startup attempt 4/4.\n')
            database = sqlite3.connect(state / 'llm-request-journal.sqlite')
            database.executescript(
                'CREATE TABLE llm_journal_requests(request_id TEXT PRIMARY KEY,session_id TEXT);'
                'CREATE TABLE llm_journal_attempt_starts(request_id TEXT,attempt INTEGER,concrete_model_id TEXT);'
                'CREATE TABLE llm_journal_attempt_results(request_id TEXT,attempt INTEGER,completed_at INTEGER,outcome TEXT,error_json TEXT);')
            for request, at, outcome, error in (('a', now, 'failure', '{"message":"refused"}'), ('b', now, 'success', None), ('c', 1, 'failure', '{"message":"old"}')):
                database.execute('INSERT INTO llm_journal_requests VALUES(?,?)', (request, 'desk/main'))
                database.execute('INSERT INTO llm_journal_attempt_starts VALUES(?,1,?)', (request, 'local/m'))
                database.execute('INSERT INTO llm_journal_attempt_results VALUES(?,1,?,?,?)', (request, at, outcome, error))
            database.commit()
            database.close()

            report = self.report(root)

            sizes = {row['agent']: row['promptMemoryBytes'] for row in report['memory']['agents']}
            self.assertEqual(sizes, {'base': 10, 'desk': 5, 'team': 13})
            self.assertEqual([(row['id'], row['failed'], row['error']) for row in report['timers']['withFailures']], [('bad', 1, 'no route')])
            requests = report['modelRequests']
            self.assertEqual((requests['attempts'], requests['failedAttempts']), (2, 1))
            self.assertEqual((requests['failures'][0]['model'], requests['failures'][0]['error']), ('local/m', 'refused'))
            self.assertEqual([(row['error'], row['count']) for row in report['channelErrors']], [('Channel telegram: rejected (401).', 1)])
            self.assertEqual(
                [(row['chat'], row['agent'], row['everyoneAllowed'], row['agentsWithRules']) for row in report['chats']],
                [('telegram:-1', 'desk', True, []), ('telegram:-2', 'team', False, ['base'])])

    def test_a_new_installation_and_an_unreadable_file_still_report(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'state').mkdir()
            (root / 'agents').mkdir()
            self.assertEqual(self.report(root)['timers'], {'total': 0, 'withFailures': []})
            (root / 'state/timers.json').write_text('{')
            report = self.report(root)
            self.assertIn('unreadable', report['timers'])
            self.assertEqual(report['chats'], [])


if __name__ == '__main__':
    unittest.main()

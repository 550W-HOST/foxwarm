import hashlib
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/sqlite-chunks.py'


class SqliteChunksTests(unittest.TestCase):
    def test_online_wal_and_legacy_snapshots_restore_rows(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, current, restored = (root / name for name in ('source.sqlite', 'current', 'restored.sqlite'))
            with sqlite3.connect(source) as db:
                db.execute('PRAGMA journal_mode=WAL')
                db.execute('PRAGMA wal_autocheckpoint=0')
                db.execute('CREATE TABLE items(value)')
                db.execute("INSERT INTO items VALUES ('kept in WAL')")
                db.commit()
                self.cli('create', source, current, '--chunk-size', 4096)
                self.cli('verify', current)
                self.cli('restore', current, restored)
            db.close()
            self.check_rows(restored)

            legacy = root / 'legacy'
            (legacy / 'chunks').mkdir(parents=True)
            data = source.read_bytes()
            for index, offset in enumerate(range(0, len(data), 4096)):
                (legacy / 'chunks' / f'chunk-{index:08d}').write_bytes(data[offset:offset + 4096])
            for name, value in [('size', len(data)), ('chunk-size', 4096), ('sha256', hashlib.sha256(data).hexdigest())]:
                (legacy / name).write_text(f'{value}\n', encoding='ascii')
            self.cli('verify', legacy)
            self.cli('restore', legacy, root / 'legacy.sqlite')
            self.check_rows(root / 'legacy.sqlite')

            self.cli('restore', current, restored, succeeds=False)
            self.check_rows(restored)
            chunk = current / 'chunks/chunk-00000000'
            payload = chunk.read_bytes()
            broken = root / 'must-not-exist.sqlite'
            chunk.write_bytes(bytes([payload[0] ^ 255]) + payload[1:])
            self.cli('verify', current, succeeds=False)
            self.cli('restore', current, broken, succeeds=False)
            self.assertFalse(broken.exists())
            # Even a link to an external copy of the correct bytes is invalid.
            external = root / 'external'
            external.write_bytes(payload)
            chunk.unlink()
            chunk.symlink_to(external)
            self.cli('restore', current, broken, succeeds=False)
            self.assertFalse(broken.exists())

    def cli(self, *args, succeeds=True):
        result = subprocess.run([sys.executable, str(SCRIPT), *map(str, args)],
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode == 0, succeeds, result.stdout + result.stderr)

    def check_rows(self, db_path):
        with sqlite3.connect(db_path) as db:
            self.assertEqual(db.execute('SELECT value FROM items').fetchall(), [('kept in WAL',)])
        db.close()


if __name__ == '__main__':
    unittest.main()

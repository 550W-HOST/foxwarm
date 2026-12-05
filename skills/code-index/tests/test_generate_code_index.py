#!/usr/bin/env python3
import importlib.util
from pathlib import Path
import tempfile
import unittest


MODULE_PATH = Path(__file__).resolve().parents[1] / "generate_code_index_standalone.py"
SPEC = importlib.util.spec_from_file_location("generate_code_index", MODULE_PATH)
generator = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(generator)


class GeneratorSafetyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.source = self.root / "source"
        self.output = self.root / "output"
        self.source.mkdir()
        self.output.mkdir()
        (self.source / "src").mkdir()
        (self.source / "src" / "safe.ts").write_text("export function safe() {}\n", encoding="utf-8")
        (self.source / "src" / "other.ts").write_text("export const other = 1;\n", encoding="utf-8")
        self.file_list = [
            {"path": "src/other.ts", "lines": 1},
            {"path": "src/safe.ts", "lines": 1},
        ]

    def tearDown(self):
        self.temp.cleanup()

    def test_groupings_reject_absolute_parent_unknown_and_malicious_names(self):
        cases = [
            [{"name": "safe", "files": ["/etc/hostname", "src/other.ts"]}],
            [{"name": "safe", "files": ["../outside.ts", "src/other.ts"]}],
            [{"name": "safe", "files": ["src/missing.ts", "src/other.ts"]}],
            [{"name": "../../escape", "files": ["src/safe.ts", "src/other.ts"]}],
        ]
        for value in cases:
            with self.subTest(value=value), self.assertRaises(generator.ValidationError):
                generator.validate_groupings(value, self.source, self.file_list)

    def test_existing_docs_are_preserved_without_force_and_replaced_with_force(self):
        target = self.output / "modules" / "core.md"
        target.parent.mkdir()
        target.write_text("# Existing\n\n## Design Decisions\n- keep me\n", encoding="utf-8")
        self.assertFalse(generator.write_generated_doc(target, "replacement", force=False))
        self.assertIn("keep me", target.read_text(encoding="utf-8"))
        self.assertTrue(generator.write_generated_doc(target, "replacement\n", force=True))
        self.assertEqual(target.read_text(encoding="utf-8"), "replacement\n")

    def test_output_subdirectory_symlink_cannot_escape_output_root(self):
        outside = self.root / "outside"
        outside.mkdir()
        (self.output / "units").symlink_to(outside, target_is_directory=True)
        with self.assertRaises(generator.ValidationError):
            generator.ensure_output_directory(self.output, "units")


if __name__ == "__main__":
    unittest.main()

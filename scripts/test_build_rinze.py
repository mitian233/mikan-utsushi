import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from scripts.ingest_rinze import build_corpus


class BuildRinzeTest(unittest.TestCase):
    def test_build_from_separate_checkout_and_ingest(self):
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            source = base / "source [test]"
            data = source / "data"
            story = data / "story" / "series"
            story.mkdir(parents=True)
            for name in ("comm-story", "name", "profile"):
                (data / f"{name}.csv").write_text("id,text\n", encoding="utf8")
            (story / "test.csv").write_text(
                "id,name,text,trans\n1,凛世,テスト,测试文本\n", encoding="utf8"
            )
            output = base / "output"
            command = [sys.executable, "-B", str(Path(__file__).with_name("build_rinze.py").resolve()),
                       "--source", str(source), "--output", str(output)]
            result = subprocess.run(command, cwd=base, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            _, manifest = build_corpus(output / "rinze_rag.db", output / "rinze_episodes.jsonl")
            self.assertEqual(manifest["counts"]["episode"], 1)
            (data / "name.csv").unlink()
            result = subprocess.run(command, cwd=base, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("name.csv", result.stderr)
            self.assertTrue((output / "rinze_rag.db").is_file())

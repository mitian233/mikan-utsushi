import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

from scripts.ingest_rinze import build_corpus, dialogue_windows, vector_record


class RinzeIngestTest(unittest.TestCase):
    def test_windows_repeat_complete_lines_and_make_progress(self):
        windows = list(dialogue_windows(["abcd", "e", "fg", "hij"], 8, 2))
        self.assertEqual(windows, [(0, 2), (1, 4)])
        self.assertEqual(list(dialogue_windows(["012345678", "abc"], 7, 2)), [(0, 1), (1, 2)])

    def test_stable_short_id_and_metadata_limit(self):
        first = vector_record("ep", "章" * 50, "输入", {"kind": "episode"})
        self.assertEqual(first, vector_record("ep", "章" * 50, "输入", {"kind": "episode"}))
        self.assertLessEqual(len(first["id"].encode()), 64)
        with self.assertRaisesRegex(ValueError, "metadata"):
            vector_record("ep", "long", "输入", {"text": "章" * 4000})

    def test_corpus_annotates_choices_and_rejects_incomplete_style(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            database = base / "rag.db"
            episodes = base / "episodes.jsonl"
            turns = [
                dict(speaker_zh="凛世", role="rinze_solo", zh="春天", ja=""),
                dict(speaker_zh="选项", role="select", zh="去公园", ja=""),
                dict(speaker_zh="旁白", role="narration", zh="", ja="公園"),
            ]
            dialogue = "凛世：春天\n选项：去公园\n旁白：公園"
            episodes.write_text(json.dumps(dict(episode_id="one", dialogue_text_zh=dialogue, turns=turns)), encoding="utf8")
            with sqlite3.connect(database) as db:
                db.executescript("""
                    CREATE TABLE episodes(episode_id, category, series_or_card, chapter_title, summary_zh,
                        participants_json, dialogue_text_zh);
                    CREATE TABLE style_pairs(turn_id, episode_id, category, series_or_card, chapter_title,
                        interlocutor, context_json, context_text_zh, response_zh, is_high_signal, has_zh);
                """)
                db.execute("INSERT INTO episodes VALUES ('one','event','series','chapter','','[]',?)", (dialogue,))
                for i, context in enumerate([[], turns[:1], turns[:1], turns[2:]]):
                    db.execute("INSERT INTO style_pairs VALUES (?,'one','event','series','chapter','tester',?,?,'reply',1,1)",
                               (str(i), json.dumps(context), "context" if context else ""))
            records, manifest = build_corpus(database, episodes)
            self.assertEqual(manifest["counts"], {"episode": 1, "style": 1})
            self.assertEqual(manifest["skipped"], {"empty_style": 1, "duplicate_style": 1, "untranslated_style_context": 1})
            self.assertTrue(records[0]["metadata"]["has_choice"])
            self.assertTrue(records[0]["metadata"]["rinze_speaks"])
            self.assertTrue(records[0]["metadata"]["contains_japanese_fallback"])
            self.assertEqual(records[0]["metadata"]["choice_lines"], ["1"])
            self.assertEqual(records[0]["metadata"]["japanese_fallback_lines"], ["2"])
            self.assertEqual(records[1]["metadata"]["response"], "reply")
            self.assertEqual((records, manifest), build_corpus(database, episodes))


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""refresh_plan.py のテスト。python3 -m unittest で実行する。"""

import hashlib
import tempfile
import unittest
from pathlib import Path

from refresh_plan import build_plan, excerpt


def write(home: Path, rel: str, text: str) -> Path:
    path = home / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def index_row(home: Path, rel: str) -> dict:
    data = (home / rel).read_bytes()
    return {"path": rel, "contentHash": hashlib.sha256(data).hexdigest()}


class ExcerptTest(unittest.TestCase):
    def test_skips_heading_and_takes_first_paragraph(self):
        text = "# 題名\n\nこれは**冒頭**の段落で、[リンク](https://example.com)を含む。\n続きの行。\n\n## 次\n\n別の段落。\n"
        self.assertEqual(excerpt(text), "これは冒頭の段落で、リンクを含む。 続きの行。")

    def test_skips_list_quote_and_fence(self):
        text = "# 題名\n\n- 項目\n> 引用\n\n```\nコード\n```\n\n本当の段落。\n"
        self.assertEqual(excerpt(text), "本当の段落。")

    def test_truncates_long_paragraph(self):
        result = excerpt("# 題名\n\n" + "あ" * 300 + "\n")
        self.assertTrue(result.endswith("…"))
        self.assertLessEqual(len(result), 141)

    def test_skips_multiline_html_comment(self):
        text = "# 題名\n\n<!--\nコメントの続き\n-->\n\n本当の段落。\n"
        self.assertEqual(excerpt(text), "本当の段落。")

    def test_keeps_underscore_inside_words(self):
        text = "# 題名\n\nfoo_bar と _強調_ を含む段落。\n"
        self.assertEqual(excerpt(text), "foo_bar と 強調 を含む段落。")

    def test_empty_when_no_paragraph(self):
        self.assertEqual(excerpt("# 題名\n\n- 項目だけ\n"), "")


class BuildPlanTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_new_file_gets_excerpt_description(self):
        write(self.home, "workspace/your_files/技術メモ/新しい文書-2027-01-01.md",
              "# 新しい文書\n\n冒頭の説明になる段落。\n")
        plan = build_plan(self.home, [])
        self.assertTrue(plan["ok"])
        self.assertEqual(len(plan["upserts"]), 1)
        upsert = plan["upserts"][0]
        self.assertEqual(upsert["description"], "冒頭の説明になる段落。")
        self.assertEqual(upsert["category"], "技術メモ")
        self.assertEqual(upsert["dateLabel"], "2027-01-01")
        self.assertEqual(plan["mark"], {"ok": True, "scannedCount": 1})

    def test_changed_file_keeps_existing_description(self):
        rel = "workspace/your_files/技術メモ/文書.md"
        write(self.home, rel, "# 文書\n\n新しい冒頭。\n")
        plan = build_plan(self.home, [{"path": rel, "contentHash": "0" * 64}])
        self.assertTrue(plan["ok"])
        self.assertEqual(plan["upserts"][0]["description"], "")

    def test_unchanged_file_produces_empty_plan(self):
        rel = "workspace/your_files/技術メモ/文書.md"
        write(self.home, rel, "# 文書\n\n段落。\n")
        plan = build_plan(self.home, [index_row(self.home, rel)])
        self.assertTrue(plan["ok"])
        self.assertEqual(plan["upserts"], [])
        self.assertEqual(plan["removals"], [])

    def test_waiting_list_is_the_only_root_exception(self):
        write(self.home, "workspace/your_files/貴方待ち一覧.md", "# 貴方待ち一覧\n\n正本。\n")
        write(self.home, "workspace/your_files/別の文書.md", "# 別\n\n段落。\n")
        plan = build_plan(self.home, [])
        self.assertEqual([u["path"] for u in plan["upserts"]],
                         ["workspace/your_files/貴方待ち一覧.md"])
        self.assertEqual(plan["upserts"][0]["category"], "貴方待ち")

    def test_proactive_messages_and_images_are_excluded(self):
        write(self.home, "workspace/your_files/proactive_messages/内部.md", "# 内部\n\n段落。\n")
        write(self.home, "workspace/your_files/技術メモ/文書.md", "# 文書\n\n段落。\n")
        write(self.home, "workspace/your_files/技術メモ/画像.png", "binary")
        plan = build_plan(self.home, [])
        self.assertEqual(plan["scannedCount"], 1)

    def test_aborts_when_scan_is_too_small(self):
        write(self.home, "workspace/your_files/技術メモ/文書.md", "# 文書\n\n段落。\n")
        index = [{"path": f"workspace/your_files/技術メモ/旧{i}.md", "contentHash": "0" * 64}
                 for i in range(5)]
        plan = build_plan(self.home, index)
        self.assertFalse(plan["ok"])
        self.assertEqual(plan["upserts"], [])
        self.assertFalse(plan["mark"]["ok"])

    def test_aborts_on_oversize_file(self):
        write(self.home, "workspace/your_files/技術メモ/巨大.md",
              "# 巨大\n\n" + "あ" * 600_000 + "\n")
        plan = build_plan(self.home, [])
        self.assertFalse(plan["ok"])
        self.assertIn("サイズ上限", plan["reason"])

    def test_goals_uppercase_extension_is_scanned(self):
        write(self.home, "workspace/goals/goal-x/files/文書.MD", "# 文書\n\n段落。\n")
        plan = build_plan(self.home, [])
        self.assertEqual(plan["scannedCount"], 1)

    def test_removal_plan(self):
        keep = "workspace/your_files/技術メモ/残る.md"
        write(self.home, keep, "# 残る\n\n段落。\n")
        index = [index_row(self.home, keep),
                 {"path": "workspace/your_files/技術メモ/消えた.md", "contentHash": "0" * 64}]
        plan = build_plan(self.home, index)
        self.assertTrue(plan["ok"])
        self.assertEqual(plan["removals"], ["workspace/your_files/技術メモ/消えた.md"])


if __name__ == "__main__":
    unittest.main()

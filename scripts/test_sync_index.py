import hashlib
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import sync_index  # noqa: E402
from sync_index import excerpt, sync  # noqa: E402

SCHEMA = """
CREATE TABLE documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL, title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '', path TEXT NOT NULL,
  date_label TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL DEFAULT '', staged INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL DEFAULT '');
CREATE UNIQUE INDEX documents_path_staged_unique ON documents (path, staged);
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""


def write(home: Path, rel: str, text: str) -> Path:
    p = home / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")
    return p


class ExcerptTest(unittest.TestCase):
    def test_skips_heading_and_strips_markup(self):
        text = "# 題名\n\nこれは**大事な**段落で、[リンク](https://example.com)を含む。\n"
        self.assertEqual(excerpt(text), "これは大事な段落で、リンクを含む。")

    def test_skips_multiline_html_comment(self):
        text = "# 題名\n\n<!--\nコメントの続き\n-->\n\n本当の段落。\n"
        self.assertEqual(excerpt(text), "本当の段落。")

    def test_fence_other_marker_does_not_close(self):
        text = "# 題名\n\n```\nコード\n~~~\nまだコード\n```\n\n本当の段落。\n"
        self.assertEqual(excerpt(text), "本当の段落。")

    def test_fence_shorter_or_trailing_text_does_not_close(self):
        text = ("# 題名\n\n~~~~\nコード\n~~~\nまだコード\n~~~~ 終わり\n"
                "まだコード\n~~~~\n\n本当の段落。\n")
        self.assertEqual(excerpt(text), "本当の段落。")

    def test_fence_longer_closing_closes(self):
        text = "# 題名\n\n~~~\nコード\n~~~~~  \n\n本当の段落。\n"
        self.assertEqual(excerpt(text), "本当の段落。")

    def test_keeps_underscore_inside_words(self):
        self.assertEqual(excerpt("# 題名\n\nfoo_bar と _強調_。\n"),
                         "foo_bar と 強調。")


class SyncTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / "home"
        (self.home / "workspace/your_files").mkdir(parents=True)
        (self.home / "workspace/goals").mkdir(parents=True)
        self.db = Path(self.tmp.name) / "app.db"
        con = sqlite3.connect(self.db)
        con.executescript(SCHEMA)
        con.commit()
        con.close()

    def tearDown(self):
        self.tmp.cleanup()

    def rows(self):
        con = sqlite3.connect(self.db)
        try:
            return con.execute(
                "SELECT path, title, description, content_hash FROM documents ORDER BY path"
            ).fetchall()
        finally:
            con.close()

    def meta(self):
        con = sqlite3.connect(self.db)
        try:
            return dict(con.execute("SELECT key, value FROM meta").fetchall())
        finally:
            con.close()

    def test_insert_new_with_excerpt(self):
        write(self.home, "workspace/your_files/技術メモ/文書-2027-01-01.md",
              "# 文書\n\n冒頭の段落。\n")
        result = sync(self.home, self.db)
        self.assertTrue(result["ok"])
        self.assertEqual(result["upserted"], 1)
        [(path, title, desc, _)] = self.rows()
        self.assertEqual((title, desc), ("文書", "冒頭の段落。"))
        self.assertEqual(self.meta()["last_refresh_status"], "ok")

    def test_update_keeps_description(self):
        p = write(self.home, "workspace/your_files/技術メモ/文書.md",
                  "# 文書\n\n最初の段落。\n")
        sync(self.home, self.db)
        p.write_text("# 文書\n\n書き換えた段落。\n", encoding="utf-8")
        result = sync(self.home, self.db)
        self.assertTrue(result["ok"])
        [(_, _, desc, h)] = self.rows()
        self.assertEqual(desc, "最初の段落。")
        self.assertEqual(h, hashlib.sha256(p.read_bytes()).hexdigest())

    def test_no_change_only_advances_checked_at(self):
        write(self.home, "workspace/your_files/技術メモ/文書.md", "# 文書\n\n段落。\n")
        sync(self.home, self.db)
        before = self.rows()
        result = sync(self.home, self.db)
        self.assertTrue(result["ok"])
        self.assertEqual(result["upserted"], 0)
        self.assertEqual(self.rows(), before)
        self.assertIn("last_checked_at", self.meta())

    def test_removal(self):
        write(self.home, "workspace/your_files/技術メモ/a.md", "# A\n\n段落。\n")
        write(self.home, "workspace/your_files/技術メモ/b.md", "# B\n\n段落。\n")
        write(self.home, "workspace/your_files/技術メモ/c.md", "# C\n\n段落。\n")
        sync(self.home, self.db)
        (self.home / "workspace/your_files/技術メモ/c.md").unlink()
        result = sync(self.home, self.db)
        self.assertTrue(result["ok"])
        self.assertEqual(result["removed"], 1)
        self.assertEqual(len(self.rows()), 2)

    def test_abort_when_scan_empty(self):
        write(self.home, "workspace/your_files/技術メモ/a.md", "# A\n\n段落。\n")
        sync(self.home, self.db)
        (self.home / "workspace/your_files/技術メモ/a.md").unlink()
        result = sync(self.home, self.db)
        self.assertFalse(result["ok"])
        self.assertEqual(len(self.rows()), 1)
        self.assertEqual(self.meta()["last_refresh_status"], "rejected")

    def test_abort_when_schema_unexpected(self):
        write(self.home, "workspace/your_files/技術メモ/a.md", "# A\n\n段落。\n")
        con = sqlite3.connect(self.db)
        con.execute("ALTER TABLE documents ADD COLUMN extra TEXT")
        con.commit()
        con.close()
        result = sync(self.home, self.db)
        self.assertFalse(result["ok"])
        self.assertEqual(self.rows(), [])

    def test_goals_files_as_regular_file_is_skipped(self):
        write(self.home, "workspace/your_files/技術メモ/a.md", "# A\n\n段落。\n")
        write(self.home, "workspace/goals/goal-x/files", "通常ファイル")
        result = sync(self.home, self.db)
        self.assertTrue(result["ok"])
        self.assertEqual(result["scannedCount"], 1)

    def test_abort_when_goals_root_missing(self):
        # your_files 側が索引の半分以上でも、goals 欠落で中止し行を保持する。
        for i in range(3):
            write(self.home, f"workspace/your_files/技術メモ/{i}.md", f"# {i}\n\n段落。\n")
        write(self.home, "workspace/goals/goal-x/files/a.md", "# A\n\n段落。\n")
        write(self.home, "workspace/goals/goal-x/files/b.md", "# B\n\n段落。\n")
        sync(self.home, self.db)
        self.assertEqual(len(self.rows()), 5)
        import shutil
        shutil.rmtree(self.home / "workspace/goals")
        result = sync(self.home, self.db)
        self.assertFalse(result["ok"])
        self.assertIn("workspace/goals", result["reason"])
        self.assertEqual(len(self.rows()), 5)
        self.assertEqual(self.meta()["last_refresh_status"], "rejected")

    def test_abort_when_your_files_root_missing(self):
        write(self.home, "workspace/your_files/技術メモ/a.md", "# A\n\n段落。\n")
        sync(self.home, self.db)
        import shutil
        shutil.rmtree(self.home / "workspace/your_files")
        result = sync(self.home, self.db)
        self.assertFalse(result["ok"])
        self.assertEqual(len(self.rows()), 1)

    def test_abort_when_root_disappears_after_precheck(self):
        # 事前確認をすり抜けても、scan 自身が欠落を検出して中止する。
        for i in range(3):
            write(self.home, f"workspace/your_files/技術メモ/{i}.md", f"# {i}\n\n段落。\n")
        write(self.home, "workspace/goals/goal-x/files/a.md", "# A\n\n段落。\n")
        write(self.home, "workspace/goals/goal-x/files/b.md", "# B\n\n段落。\n")
        sync(self.home, self.db)
        self.assertEqual(len(self.rows()), 5)
        import shutil
        from unittest import mock
        shutil.rmtree(self.home / "workspace/goals")
        # 開始時の確認だけをすり抜け、走査中に欠落が判明する状況を模す。
        real_missing = sync_index.missing_roots
        calls = {"n": 0}

        def first_call_passes(home):
            calls["n"] += 1
            return [] if calls["n"] == 1 else real_missing(home)

        with mock.patch.object(sync_index, "missing_roots", first_call_passes):
            result = sync(self.home, self.db)
        self.assertFalse(result["ok"])
        self.assertEqual(len(self.rows()), 5)

    def test_abort_when_root_disappears_during_scan(self):
        for i in range(3):
            write(self.home, f"workspace/your_files/技術メモ/{i}.md", f"# {i}\n\n段落。\n")
        write(self.home, "workspace/goals/goal-x/files/a.md", "# A\n\n段落。\n")
        write(self.home, "workspace/goals/goal-x/files/b.md", "# B\n\n段落。\n")
        sync(self.home, self.db)
        self.assertEqual(len(self.rows()), 5)
        import shutil
        from unittest import mock
        original = sync_index.scan_file
        removed = False

        def deleting_scan_file(home, path, category):
            nonlocal removed
            if not removed:
                removed = True
                shutil.rmtree(home / "workspace/goals")
            return original(home, path, category)

        with mock.patch.object(sync_index, "scan_file", deleting_scan_file):
            result = sync(self.home, self.db)
        self.assertFalse(result["ok"])
        self.assertEqual(len(self.rows()), 5)
        self.assertEqual(self.meta()["last_refresh_status"], "rejected")

    def _seed_five(self):
        for i in range(3):
            write(self.home, f"workspace/your_files/技術メモ/{i}.md", f"# {i}\n\n段落。\n")
        write(self.home, "workspace/goals/goal-x/files/a.md", "# A\n\n段落。\n")
        write(self.home, "workspace/goals/goal-x/files/b.md", "# B\n\n段落。\n")
        sync(self.home, self.db)
        self.assertEqual(len(self.rows()), 5)

    def test_abort_when_category_dir_disappears_during_scan(self):
        self._seed_five()
        import shutil
        from unittest import mock
        original = sync_index.scan_file
        removed = False

        def deleting_scan_file(home, path, category):
            nonlocal removed
            if not removed:
                removed = True
                shutil.rmtree(home / "workspace/your_files/技術メモ")
            return original(home, path, category)

        with mock.patch.object(sync_index, "scan_file", deleting_scan_file):
            result = sync(self.home, self.db)
        self.assertFalse(result["ok"])
        self.assertEqual(len(self.rows()), 5)

    def test_abort_when_goal_files_dir_disappears_during_scan(self):
        self._seed_five()
        import shutil
        from unittest import mock
        original = sync_index.scan_file
        removed = False

        def deleting_scan_file(home, path, category):
            nonlocal removed
            if not removed:
                removed = True
                shutil.rmtree(home / "workspace/goals/goal-x/files")
            return original(home, path, category)

        with mock.patch.object(sync_index, "scan_file", deleting_scan_file):
            result = sync(self.home, self.db)
        self.assertFalse(result["ok"])
        self.assertEqual(len(self.rows()), 5)
        self.assertEqual(self.meta()["last_refresh_status"], "rejected")

    def test_abort_when_indexed_category_dir_already_gone(self):
        # 一覧作成前に消えていても、索引の前状態から検出して中止する。
        self._seed_five()
        import shutil
        shutil.rmtree(self.home / "workspace/your_files/技術メモ")
        result = sync(self.home, self.db)
        self.assertFalse(result["ok"])
        self.assertEqual(len(self.rows()), 5)

    def test_abort_when_indexed_goal_files_dir_already_gone(self):
        self._seed_five()
        import shutil
        shutil.rmtree(self.home / "workspace/goals/goal-x/files")
        result = sync(self.home, self.db)
        self.assertFalse(result["ok"])
        self.assertEqual(len(self.rows()), 5)
        self.assertEqual(self.meta()["last_refresh_status"], "rejected")

    def test_listing_disappearance_is_incomplete(self):
        # 列挙済み項目が種別判定前に消えたら、部分一覧を返さない。
        from unittest import mock
        write(self.home, "workspace/your_files/技術メモ/a.md", "# A\n\n段落。\n")

        class GoneEntry:
            path = str(self.home / "workspace/your_files/技術メモ")

            def stat(self):
                raise FileNotFoundError(self.path)

            def is_dir(self):
                return False

        class FakeScandir:
            def __enter__(self):
                return iter([GoneEntry()])

            def __exit__(self, *args):
                return False

        with mock.patch.object(sync_index.os, "scandir", return_value=FakeScandir()):
            with self.assertRaises(sync_index.ScanIncomplete):
                sync_index._list_dirs(self.home / "workspace/your_files")

    def test_missing_db_does_not_create_file(self):
        write(self.home, "workspace/your_files/技術メモ/a.md", "# A\n\n段落。\n")
        missing = Path(self.tmp.name) / "nope.db"
        result = sync(self.home, missing)
        self.assertFalse(result["ok"])
        self.assertFalse(missing.exists())

    def test_success_clears_rejection(self):
        write(self.home, "workspace/your_files/技術メモ/a.md", "# A\n\n段落。\n")
        sync(self.home, self.db)
        con = sqlite3.connect(self.db)
        con.execute("INSERT INTO meta(key, value) VALUES('last_refresh_rejected', 'old') "
                    "ON CONFLICT(key) DO UPDATE SET value='old'")
        con.commit()
        con.close()
        sync(self.home, self.db)
        self.assertEqual(self.meta()["last_refresh_rejected"], "")

    def test_waiting_list_root_exception_and_exclusions(self):
        write(self.home, "workspace/your_files/貴方待ち一覧.md", "# 貴方待ち一覧\n\n段落。\n")
        write(self.home, "workspace/your_files/通常.md", "# 通常\n\n段落。\n")
        write(self.home, "workspace/your_files/proactive_messages/x.md", "# X\n\n段落。\n")
        write(self.home, "workspace/your_files/技術メモ/画像.png", "not markdown")
        result = sync(self.home, self.db)
        self.assertTrue(result["ok"])
        self.assertEqual(result["scannedCount"], 1)


if __name__ == "__main__":
    unittest.main()

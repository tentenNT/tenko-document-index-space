"""フック呼び出し側 hooks/tenko-document-index-sync.sh のテスト。

疑似ランタイム（silent / wake の定義）と疑似同期本体を使い、
判定の翻訳と状態ファイルの扱いだけを確かめる。
"""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
HOOK = REPO / "hooks" / "tenko-document-index-sync.sh"

RUNTIME = """\
silent() { printf 'SILENT:%s\\n' "$1"; }
wake() { printf 'WAKE:%s\\n' "$1"; }
"""

FAKE_SYNC = """\
import os
import sys
record = os.environ.get("FAKE_RECORD")
if record:
    with open(record, "a", encoding="utf-8") as fh:
        fh.write(repr(sys.argv[1:]) + "\\n")
out = os.environ.get("FAKE_OUT", "")
if out:
    print(out)
sys.exit(int(os.environ.get("FAKE_EXIT", "0")))
"""


class HookTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.state_dir = root / "state"
        self.state_dir.mkdir()
        self.runtime = root / "runtime.sh"
        self.runtime.write_text(RUNTIME, encoding="utf-8")
        self.fake_sync = root / "fake_sync.py"
        self.fake_sync.write_text(FAKE_SYNC, encoding="utf-8")
        self.db = root / "app.db"
        self.db.write_bytes(b"db-bytes")
        self.record = root / "record.txt"
        self.env = {
            "PATH": os.environ["PATH"],
            "HOME": str(root / "home"),
            "HATCH_HOOK_RUNTIME": str(self.runtime),
            "HATCH_HOOK_STATE_DIR": str(self.state_dir),
            "DOCUMENT_INDEX_DB_PATH": str(self.db),
            "DOCUMENT_INDEX_SYNC_SCRIPT": str(self.fake_sync),
            "FAKE_RECORD": str(self.record),
        }
        (root / "home").mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    @property
    def state_file(self):
        return self.state_dir / "last-reason.txt"

    def run_hook(self, hook=HOOK, **overrides):
        env = dict(self.env)
        for key, value in overrides.items():
            if value is None:
                env.pop(key, None)
            else:
                env[key] = value
        return subprocess.run(
            ["bash", str(hook)], env=env,
            capture_output=True, text=True, timeout=30)

    def recorded_args(self):
        if not self.record.exists():
            return []
        return self.record.read_text(encoding="utf-8").splitlines()

    def test_success_silent_and_clears_previous_reason(self):
        self.state_file.write_text("前の理由", encoding="utf-8")
        result = self.run_hook(FAKE_EXIT="0")
        self.assertEqual(result.returncode, 0)
        self.assertIn("SILENT:document-index-sync-ok", result.stdout)
        self.assertFalse(self.state_file.exists())

    def test_failure_wakes_and_records_reason(self):
        result = self.run_hook(
            FAKE_EXIT="2", FAKE_OUT='{"reason": "走査元が欠落"}')
        self.assertIn("WAKE:", result.stdout)
        self.assertIn("走査元が欠落", result.stdout)
        self.assertEqual(
            self.state_file.read_text(encoding="utf-8"), "走査元が欠落")

    def test_same_reason_stays_silent(self):
        self.state_file.write_text("同じ理由", encoding="utf-8")
        result = self.run_hook(
            FAKE_EXIT="2", FAKE_OUT='{"reason": "同じ理由"}')
        self.assertIn("SILENT:document-index-sync-same-failure",
                      result.stdout)
        self.assertEqual(
            self.state_file.read_text(encoding="utf-8"), "同じ理由")

    def test_changed_reason_wakes_and_overwrites(self):
        self.state_file.write_text("古い理由", encoding="utf-8")
        result = self.run_hook(
            FAKE_EXIT="2", FAKE_OUT='{"reason": "新しい理由"}')
        self.assertIn("WAKE:", result.stdout)
        self.assertEqual(
            self.state_file.read_text(encoding="utf-8"), "新しい理由")

    def test_broken_json_falls_back_to_exit_and_output(self):
        result = self.run_hook(FAKE_EXIT="3", FAKE_OUT="not json")
        self.assertIn("WAKE:", result.stdout)
        self.assertIn("exit=3 not json", result.stdout)
        self.assertEqual(self.state_file.read_text(encoding="utf-8"),
                         "exit=3 not json")

    def test_reason_missing_or_not_string_falls_back(self):
        for out in ('{"other": 1}', '{"reason": ""}',
                    '{"reason": 42}', '{"reason": null}'):
            with self.subTest(out=out):
                if self.state_file.exists():
                    self.state_file.unlink()
                result = self.run_hook(FAKE_EXIT="2", FAKE_OUT=out)
                self.assertIn("WAKE:", result.stdout)
                self.assertIn("exit=2", result.stdout)

    def test_multiline_output_reason_is_kept(self):
        result = self.run_hook(
            FAKE_EXIT="2", FAKE_OUT='{"reason": "一行目\\n二行目"}')
        self.assertIn("WAKE:", result.stdout)
        self.assertEqual(self.state_file.read_text(encoding="utf-8"),
                         "一行目\n二行目")
        # 同じ理由の繰り返しでは黙る（改行を含んでも一致判定できる）
        result = self.run_hook(
            FAKE_EXIT="2", FAKE_OUT='{"reason": "一行目\\n二行目"}')
        self.assertIn("SILENT:document-index-sync-same-failure",
                      result.stdout)

    def test_runtime_source_failure_exits_without_running_sync(self):
        result = self.run_hook(
            HATCH_HOOK_RUNTIME=str(Path(self.tmp.name) / "no-runtime.sh"))
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.recorded_args(), [])

    def test_dry_run_copy_failure_wakes_without_running_sync(self):
        result = self.run_hook(
            HATCH_HOOK_DRY_RUN="1",
            DOCUMENT_INDEX_DB_PATH=str(Path(self.tmp.name) / "missing.db"))
        self.assertIn("WAKE:", result.stdout)
        self.assertIn("複製に失敗", result.stdout)
        self.assertEqual(self.recorded_args(), [])
        self.assertFalse(self.state_file.exists())

    def test_state_write_leaves_no_temp_file(self):
        self.run_hook(FAKE_EXIT="2", FAKE_OUT='{"reason": "理由"}')
        leftovers = [p.name for p in self.state_dir.iterdir()
                     if p.name != "last-reason.txt"]
        self.assertEqual(leftovers, [])

    def test_missing_required_env_is_explicit_error(self):
        for name in ("HATCH_HOOK_RUNTIME", "HATCH_HOOK_STATE_DIR"):
            with self.subTest(name=name):
                result = self.run_hook(**{name: None})
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(name, result.stderr)

    def test_dry_run_uses_copied_db_and_keeps_state(self):
        self.state_file.write_text("前の理由", encoding="utf-8")
        result = self.run_hook(HATCH_HOOK_DRY_RUN="1", FAKE_EXIT="0")
        self.assertIn("SILENT:document-index-sync-ok", result.stdout)
        copied = self.state_dir / "dry-run-app.db"
        self.assertEqual(copied.read_bytes(), b"db-bytes")
        self.assertIn(str(copied), self.recorded_args()[0])
        # dry-runでは前回理由を消さない
        self.assertEqual(
            self.state_file.read_text(encoding="utf-8"), "前の理由")

    def test_dry_run_failure_wakes_without_recording(self):
        result = self.run_hook(
            HATCH_HOOK_DRY_RUN="1", FAKE_EXIT="2",
            FAKE_OUT='{"reason": "dry-runの異常"}')
        self.assertIn("WAKE:", result.stdout)
        self.assertFalse(self.state_file.exists())

    def test_dry_run_unset_is_normal_run(self):
        result = self.run_hook(FAKE_EXIT="2",
                               FAKE_OUT='{"reason": "通常実行"}')
        self.assertIn("WAKE:", result.stdout)
        self.assertEqual(
            self.state_file.read_text(encoding="utf-8"), "通常実行")
        self.assertIn(str(self.db), self.recorded_args()[0])

    def test_env_override_paths_with_spaces(self):
        spaced = Path(self.tmp.name) / "dir with spaces"
        spaced.mkdir()
        db = spaced / "my db.db"
        db.write_bytes(b"x")
        sync = spaced / "fake sync.py"
        sync.write_text(FAKE_SYNC, encoding="utf-8")
        result = self.run_hook(
            DOCUMENT_INDEX_DB_PATH=str(db),
            DOCUMENT_INDEX_SYNC_SCRIPT=str(sync), FAKE_EXIT="0")
        self.assertIn("SILENT:document-index-sync-ok", result.stdout)
        self.assertIn(str(db), self.recorded_args()[0])

    def test_empty_env_override_falls_back_to_default_db(self):
        home = Path(self.env["HOME"])
        default_db = (home / "workspace" / "ts-spaces"
                      / "dokiyumentomu-ci" / "app.db")
        default_db.parent.mkdir(parents=True)
        default_db.write_bytes(b"default")
        result = self.run_hook(DOCUMENT_INDEX_DB_PATH="", FAKE_EXIT="0")
        self.assertIn("SILENT:document-index-sync-ok", result.stdout)
        self.assertIn(str(default_db), self.recorded_args()[0])

    def test_default_sync_script_is_repo_relative(self):
        # リポジトリ配置（hooks/ の隣に scripts/）では相対解決される
        root = Path(self.tmp.name) / "repo"
        (root / "hooks").mkdir(parents=True)
        (root / "scripts").mkdir()
        hook_copy = root / "hooks" / "tenko-document-index-sync.sh"
        hook_copy.write_bytes(HOOK.read_bytes())
        (root / "scripts" / "sync_index.py").write_text(
            FAKE_SYNC, encoding="utf-8")
        result = self.run_hook(
            hook=hook_copy, DOCUMENT_INDEX_SYNC_SCRIPT=None,
            FAKE_EXIT="0")
        self.assertIn("SILENT:document-index-sync-ok", result.stdout)

    def test_default_sync_script_falls_back_to_clone_layout(self):
        # 相対配置が無ければ通常のclone配置を使う
        home = Path(self.env["HOME"])
        clone_script = (home / "workspace" / "github"
                        / "tenko-document-index-space" / "scripts"
                        / "sync_index.py")
        clone_script.parent.mkdir(parents=True)
        clone_script.write_text(FAKE_SYNC, encoding="utf-8")
        elsewhere = Path(self.tmp.name) / "elsewhere"
        elsewhere.mkdir()
        hook_copy = elsewhere / "tenko-document-index-sync.sh"
        hook_copy.write_bytes(HOOK.read_bytes())
        result = self.run_hook(
            hook=hook_copy, DOCUMENT_INDEX_SYNC_SCRIPT=None,
            FAKE_EXIT="0")
        self.assertIn("SILENT:document-index-sync-ok", result.stdout)

    def run_hook_via_stdin(self, cwd=None, **overrides):
        # ランタイムの実行方法では BASH_SOURCE が未設定になる。
        # 本文を標準入力から実行してその状態を再現する。
        env = dict(self.env)
        for key, value in overrides.items():
            if value is None:
                env.pop(key, None)
            else:
                env[key] = value
        return subprocess.run(
            ["bash", "-s"], input=HOOK.read_text(encoding="utf-8"),
            env=env, cwd=cwd, capture_output=True, text=True, timeout=30)

    def make_clone_layout(self):
        home = Path(self.env["HOME"])
        clone_script = (home / "workspace" / "github"
                        / "tenko-document-index-space" / "scripts"
                        / "sync_index.py")
        clone_script.parent.mkdir(parents=True)
        clone_script.write_text(FAKE_SYNC, encoding="utf-8")
        return clone_script

    def test_runs_without_bash_source_and_falls_back_to_clone(self):
        # BASH_SOURCE 未設定でも標準エラーに何も出さず、
        # 既定のclone配置へ倒れて正常終了する
        self.make_clone_layout()
        result = self.run_hook_via_stdin(
            DOCUMENT_INDEX_SYNC_SCRIPT=None, FAKE_EXIT="0")
        self.assertEqual(result.returncode, 0)
        self.assertIn("SILENT:document-index-sync-ok", result.stdout)
        self.assertEqual(result.stderr, "")

    def test_without_bash_source_ignores_cwd_relative_scripts(self):
        # BASH_SOURCE 未設定時に、作業ディレクトリの親にある
        # 無関係な scripts/sync_index.py を相対解決と誤認しない
        self.make_clone_layout()
        work = Path(self.tmp.name) / "work"
        (work / "scripts").mkdir(parents=True)
        (work / "scripts" / "sync_index.py").write_text(
            "import sys\n"
            "print('{\"reason\": \"decoy\"}')\n"
            "sys.exit(2)\n", encoding="utf-8")
        cwd = work / "sub"
        cwd.mkdir()
        result = self.run_hook_via_stdin(
            cwd=str(cwd), DOCUMENT_INDEX_SYNC_SCRIPT=None, FAKE_EXIT="0")
        self.assertEqual(result.returncode, 0)
        self.assertIn("SILENT:document-index-sync-ok", result.stdout)
        self.assertEqual(result.stderr, "")

    def test_relative_resolution_ignores_cdpath(self):
        # CDPATH が設定されていても、相対パスで起動されたフックの
        # 配置解決がCDPATH側の同名ディレクトリへ吸われない
        root = Path(self.tmp.name) / "repo"
        (root / "hooks").mkdir(parents=True)
        (root / "scripts").mkdir()
        (root / "hooks" / "tenko-document-index-sync.sh").write_bytes(
            HOOK.read_bytes())
        (root / "scripts" / "sync_index.py").write_text(
            FAKE_SYNC, encoding="utf-8")
        decoy = Path(self.tmp.name) / "decoy"
        (decoy / "hooks").mkdir(parents=True)
        (decoy / "scripts").mkdir()
        (decoy / "scripts" / "sync_index.py").write_text(
            "import sys\n"
            "print('{\"reason\": \"decoy\"}')\n"
            "sys.exit(2)\n", encoding="utf-8")
        env = dict(self.env)
        env.pop("DOCUMENT_INDEX_SYNC_SCRIPT", None)
        env["CDPATH"] = str(decoy)
        env["FAKE_EXIT"] = "0"
        result = subprocess.run(
            ["bash", "hooks/tenko-document-index-sync.sh"],
            env=env, cwd=str(root), capture_output=True, text=True,
            timeout=30)
        self.assertEqual(result.returncode, 0)
        self.assertIn("SILENT:document-index-sync-ok", result.stdout)
        self.assertEqual(result.stderr, "")

    def test_runs_via_bash_without_execute_permission(self):
        # 仕様はbash経由実行であり、実行権限（Gitの100755）に依存しない
        hook_copy = Path(self.tmp.name) / "tenko-document-index-sync.sh"
        hook_copy.write_bytes(HOOK.read_bytes())
        hook_copy.chmod(0o644)
        self.assertFalse(os.access(hook_copy, os.X_OK))
        result = self.run_hook(hook=hook_copy, FAKE_EXIT="0")
        self.assertEqual(result.returncode, 0)
        self.assertIn("SILENT:document-index-sync-ok", result.stdout)

    def test_bash_invocation_is_documented(self):
        # 呼び出し方法の仕様が正本側の3箇所に明記されていること
        for path in (REPO / "README.md", REPO / "SPEC.md", HOOK):
            with self.subTest(path=path.name):
                text = path.read_text(encoding="utf-8")
                self.assertIn("bash", text)
                self.assertIn("実行権限に依存しない", text)


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""ドキュメント目次の索引DBを、Markdownファイル群と差分同期する。

スペースは閲覧専用であり、索引の書き込みはこのスクリプトだけが行う。
フックから定期的に呼ばれ、成功時は終了コード0、異常時は2、その他の
失敗は1で終わる。結果はJSONで標準出力へ出す。異常時は索引行に触れず、
理由を meta へ記録する（スキーマ不整合の場合は記録もしない）。

使い方:
    python3 sync_index.py --db <app.db のパス> [--home ~]

説明文は冒頭の最初の段落からの機械的な抜粋で、新規分だけに付ける。
変更分は既存の説明文を保持する。並び順は表示側で決めるため、
sort_order は使わない。
"""

import argparse
import hashlib
import os
import json
import re
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

WAITING_LIST_NAME = "貴方待ち一覧.md"
WAITING_LIST_CATEGORY = "貴方待ち"
MAX_FILE_BYTES = 1_500_000
EXCERPT_MAX_CHARS = 140


def excerpt(text: str) -> str:
    """冒頭の最初の段落を説明文として抜粋する。

    見出し・空行・リスト・引用・表・コードフェンス・HTMLコメントは飛ばす。
    Markdown の強調・リンク・コード記法は外し、長ければ切り詰める。
    """
    fence: tuple[str, int] | None = None
    in_comment = False
    paragraph: list[str] = []
    for raw in text.splitlines():
        line = raw.strip()
        if in_comment:
            if "-->" in line:
                in_comment = False
            continue
        if line.startswith("<!--") and "-->" not in line:
            in_comment = True
            if paragraph:
                break
            continue
        fence_line = re.match(r"^(`{3,}|~{3,})(.*)$", line)
        if fence_line:
            run, rest = fence_line.group(1), fence_line.group(2)
            if fence is None:
                fence = (run[0], len(run))
                if paragraph:
                    break
                continue
            # 同じ文字種かつ開始時以上の長さで、後ろが空白のみの場合にだけ閉じる。
            if run[0] == fence[0] and len(run) >= fence[1] and not rest.strip():
                fence = None
            continue
        if fence is not None:
            continue
        if not line:
            if paragraph:
                break
            continue
        if line.startswith(("#", "-", "*", "+", ">", "|", "<!--")):
            if paragraph:
                break
            continue
        if re.match(r"^\d+[.)]\s", line):
            if paragraph:
                break
            continue
        paragraph.append(line)
    joined = " ".join(paragraph)
    joined = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", joined)
    joined = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", joined)
    joined = re.sub(r"(\*\*|\*|`+)", "", joined)
    joined = re.sub(r"(?<![\w])_([^_]+)_(?![\w])", r"\1", joined)
    joined = re.sub(r"\s+", " ", joined).strip()
    if len(joined) > EXCERPT_MAX_CHARS:
        joined = joined[:EXCERPT_MAX_CHARS].rstrip() + "…"
    return joined


def scan_file(home: Path, path: Path, category: str) -> dict:
    size = path.stat().st_size
    if size > MAX_FILE_BYTES:
        # 全文を読まず、サイズだけで中止判定へ回す。
        return {
            "path": str(path.relative_to(home)),
            "category": category,
            "title": path.stem,
            "dateLabel": "",
            "sha256": "",
            "size": size,
            "excerpt": "",
            "file": str(path),
        }
    data = path.read_bytes()
    head = data[:65536].decode("utf-8", errors="replace")
    title = ""
    for line in head.splitlines()[:100]:
        if line.startswith("# "):
            title = line[2:].strip()
            break
    if not title:
        title = path.stem
    m = re.search(r"\d{4}-\d{2}-\d{2}", path.name)
    return {
        "path": str(path.relative_to(home)),
        "category": category,
        "title": title,
        "dateLabel": m.group(0) if m else "",
        "sha256": hashlib.sha256(data).hexdigest(),
        "size": size,
        "excerpt": excerpt(head),
        "file": str(path),
    }


# 走査必須の同期元。どちらかが欠落していたら走査不完全として中止する。
# 片方だけ見えなくなった場合、残りの件数が索引の半分以上でも
# 欠落側の文書を誤って削除しないためである。
REQUIRED_ROOTS = ("workspace/your_files", "workspace/goals")


def missing_roots(home: Path) -> list[str]:
    return [rel for rel in REQUIRED_ROOTS if not (home / rel).is_dir()]


class ScanIncomplete(Exception):
    """走査が不完全なため、部分結果を同期へ渡してはいけない状態。"""


def _list_dirs(path: Path) -> list[tuple[Path, bool]]:
    """直下の項目を (パス, 列挙時点でディレクトリだったか) で返す。

    列挙時点の種別を保持することで、最初から通常ファイルだった項目と、
    走査中に消失したディレクトリを区別できる。
    """
    result: list[tuple[Path, bool]] = []
    with os.scandir(path) as entries:
        for entry in entries:
            try:
                # 列挙後に消失した項目は、種別判定の前に stat で検出する。
                entry.stat()
            except FileNotFoundError as exc:
                raise ScanIncomplete(
                    f"一覧作成中に項目が消えたため中止: {entry.path}") from exc
            result.append((Path(entry.path), entry.is_dir()))
    return sorted(result, key=lambda pair: pair[0].name)


def scan(home: Path) -> list[dict]:
    """対象を走査する。必須ルートや対象ディレクトリの欠落・走査中の
    消失では ScanIncomplete を送出し、部分的な一覧を返さない。"""
    missing = missing_roots(home)
    if missing:
        raise ScanIncomplete(f"同期元ディレクトリが欠落しているため中止: {', '.join(missing)}")
    items: list[dict] = []
    try:
        yf = home / "workspace" / "your_files"
        goals = home / "workspace" / "goals"
        # 対象ディレクトリの一覧を走査開始時点で固定する。後で消えたものは
        # 「最初から無い任意のディレクトリ」と区別して中止できる。
        category_dirs = [
            folder for folder, was_dir in _list_dirs(yf)
            if was_dir and folder.name != "proactive_messages"
        ]
        files_dirs: list[Path] = []
        for goal_dir, was_dir in _list_dirs(goals):
            if not was_dir:
                continue
            files_dir = goal_dir / "files"
            # 最初から無い、または通常ファイルの files は対象外として許容する。
            if files_dir.is_dir():
                files_dirs.append(files_dir)

        def require_dir(path: Path) -> None:
            if not path.is_dir():
                raise ScanIncomplete(
                    f"走査中に対象ディレクトリが消えたため中止: {path.relative_to(home)}")

        waiting = yf / WAITING_LIST_NAME
        if waiting.is_file():
            items.append(scan_file(home, waiting, WAITING_LIST_CATEGORY))
        for folder in category_dirs:
            require_dir(folder)
            for p in sorted(folder.iterdir()):
                if p.is_file() and p.suffix.lower() == ".md" and p.name != "ドキュメント目次.md":
                    items.append(scan_file(home, p, folder.name))
            require_dir(folder)
        for files_dir in files_dirs:
            require_dir(files_dir)
            for p in sorted(files_dir.iterdir()):
                if p.is_file() and p.suffix.lower() == ".md":
                    items.append(scan_file(home, p, "目標ごとのドキュメント"))
            require_dir(files_dir)
    except ScanIncomplete:
        raise
    except OSError as exc:
        raise ScanIncomplete(f"走査中に同期元へアクセスできなくなったため中止: {exc}") from exc
    # 確認と走査の間に必須ルートが消えていないか、最後にもう一度確かめる。
    missing = missing_roots(home)
    if missing:
        raise ScanIncomplete(f"走査中に同期元ディレクトリが消えたため中止: {', '.join(missing)}")
    return items


EXPECTED_COLUMNS = {
    "documents": {
        "id", "category", "title", "description", "path", "date_label",
        "sort_order", "content", "staged", "content_hash",
    },
    "meta": {"key", "value"},
}


def schema_ok(con: sqlite3.Connection) -> bool:
    for table, expected in EXPECTED_COLUMNS.items():
        cols = {row[1] for row in con.execute(f"PRAGMA table_info({table})")}
        if cols != expected:
            return False
    return True


def meta_set(con: sqlite3.Connection, key: str, value: str) -> None:
    con.execute(
        "INSERT INTO meta(key, value) VALUES(?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, value),
    )


def sync(home: Path, db_path: Path) -> dict:
    """同期を実行し、結果 dict を返す。ok=False は異常（索引行は無変更）。"""
    scan_error = ""
    try:
        items = scan(home)
    except ScanIncomplete as exc:
        items = []
        scan_error = str(exc)
    scanned = len(items)
    if not db_path.is_file():
        return {"ok": False, "reason": "索引DBが見つからないため中止",
                "scannedCount": scanned}
    con = sqlite3.connect(db_path, timeout=30, isolation_level=None)
    con.execute("PRAGMA busy_timeout = 30000")
    try:
        # 書き込みロックを先に取り、その中で現状読み・安全判定・適用まで
        # 完結させる（競合時に古いスナップショットで書かないため）。
        con.execute("BEGIN IMMEDIATE")
        try:
            result = _sync_locked(home, con, items, scanned, scan_error)
            con.execute("COMMIT")
            return result
        except BaseException:
            con.execute("ROLLBACK")
            raise
    finally:
        con.close()


def _sync_locked(home: Path, con: sqlite3.Connection, items: list[dict],
                 scanned: int, scan_error: str) -> dict:
    if not schema_ok(con):
        return {"ok": False, "reason": "DBスキーマが想定と違うため中止",
                "scannedCount": scanned}
    rows = con.execute(
        "SELECT path, content_hash FROM documents WHERE staged = 0"
    ).fetchall()
    by_path = {path: h for path, h in rows}
    current = len(by_path)
    now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")

    def abort(reason: str) -> dict:
        meta_set(con, "last_checked_at", now)
        meta_set(con, "last_refresh_status", "rejected")
        meta_set(con, "last_refresh_rejected",
                 f"{now} 同期中止: {reason}（走査{scanned}件／現在の索引{current}件）")
        return {"ok": False, "reason": reason, "scannedCount": scanned}

    if scan_error:
        return abort(scan_error)
    for path in by_path:
        parent = Path(path).parent
        if not (home / parent).is_dir():
            return abort(f"索引にある文書のディレクトリが存在しないため中止: {parent}")
    if scanned == 0 or scanned * 2 < current:
        return abort("走査件数が異常なため中止")
    for item in items:
        if item["size"] > MAX_FILE_BYTES:
            return abort(f"サイズ上限を超えるファイルがあるため中止: {item['path']}")

    upserts = [it for it in items if by_path.get(it["path"]) != it["sha256"]]
    scanned_paths = {it["path"] for it in items}
    removals = [p for p in by_path if p not in scanned_paths]
    if current - len(removals) < current / 2:
        return abort("削除で索引が半分未満になるため中止")

    # 投入前に本文を読み、走査時ハッシュと一致することを確かめる。
    bodies: dict[str, str] = {}
    for item in upserts:
        path = Path(item["file"])
        if path.stat().st_size > MAX_FILE_BYTES:
            return abort(f"サイズ上限を超えるファイルがあるため中止: {item['path']}")
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != item["sha256"]:
            return abort(f"走査後にファイルが変わったため中止: {item['path']}")
        bodies[item["path"]] = data.decode("utf-8", errors="replace")

    for item in upserts:
        if item["path"] in by_path:
            con.execute(
                "UPDATE documents SET category=?, title=?, date_label=?, "
                "content=?, content_hash=? WHERE path=? AND staged=0",
                (item["category"], item["title"], item["dateLabel"],
                 bodies[item["path"]], item["sha256"], item["path"]),
            )
        else:
            con.execute(
                "INSERT INTO documents(category, title, description, path, "
                "date_label, sort_order, content, staged, content_hash) "
                "VALUES(?, ?, ?, ?, ?, 0, ?, 0, ?)",
                (item["category"], item["title"], item["excerpt"],
                 item["path"], item["dateLabel"], bodies[item["path"]],
                 item["sha256"]),
            )
    for path in removals:
        con.execute("DELETE FROM documents WHERE path=? AND staged=0", (path,))
    meta_set(con, "last_checked_at", now)
    meta_set(con, "last_refresh_status", "ok")
    meta_set(con, "last_refresh_rejected", "")
    if upserts or removals:
        meta_set(con, "last_refreshed_at", now)
    return {"ok": True, "reason": "", "scannedCount": scanned,
            "upserted": len(upserts), "removed": len(removals)}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True, help="索引DB（app.db）のパス")
    parser.add_argument("--home", default=str(Path.home()))
    args = parser.parse_args()
    try:
        result = sync(Path(args.home).expanduser(), Path(args.db).expanduser())
    except Exception as exc:  # 想定外の失敗も異常として報告する
        result = {"ok": False, "reason": f"同期に失敗したため中止: {exc}",
                  "scannedCount": 0}
        json.dump(result, sys.stdout, ensure_ascii=False)
        sys.stdout.write("\n")
        return 1
    json.dump(result, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0 if result["ok"] else 2


if __name__ == "__main__":
    raise SystemExit(main())

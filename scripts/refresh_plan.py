#!/usr/bin/env python3
"""ドキュメント目次の差分更新計画を決定的に作る。

走査対象の .md を集め、索引（path と contentHash の一覧）と突き合わせて、
投入・削除・最終記録の計画を JSON で標準出力へ出す。判断仕事はしない。
説明文は冒頭の最初の段落からの機械的な抜粋であり、変更ファイルでは
空文字を渡してサーバー側の既存説明文を保持させる。

使い方:
    python3 refresh_plan.py --index index.json [--home ~]

index.json は [{"path": ..., "contentHash": ...}, ...] の配列。
出力は {"ok", "reason", "scannedCount", "upserts", "removals", "mark"}。
ok が false のときは索引に触れず、mark の引数で失敗を記録すること。
"""

import argparse
import hashlib
import json
import re
import sys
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
    in_fence = False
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
        if line.startswith("```") or line.startswith("~~~"):
            in_fence = not in_fence
            if paragraph:
                break
            continue
        if in_fence:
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


def scan(home: Path) -> list[dict]:
    items: list[dict] = []
    yf = home / "workspace" / "your_files"
    if yf.is_dir():
        waiting = yf / WAITING_LIST_NAME
        if waiting.is_file():
            items.append(scan_file(home, waiting, WAITING_LIST_CATEGORY))
        for folder in sorted(yf.iterdir()):
            if not folder.is_dir() or folder.name == "proactive_messages":
                continue
            for p in sorted(folder.iterdir()):
                if p.is_file() and p.suffix.lower() == ".md" and p.name != "ドキュメント目次.md":
                    items.append(scan_file(home, p, folder.name))
    goals = home / "workspace" / "goals"
    if goals.is_dir():
        for files_dir in sorted(goals.glob("*/files")):
            for p in sorted(files_dir.iterdir()):
                if p.is_file() and p.suffix.lower() == ".md":
                    items.append(scan_file(home, p, "目標ごとのドキュメント"))
    return items


def build_plan(home: Path, index: list[dict]) -> dict:
    items = scan(home)
    scanned = len(items)
    current = len(index)

    def abort(reason: str) -> dict:
        return {
            "ok": False,
            "reason": reason,
            "scannedCount": scanned,
            "upserts": [],
            "removals": [],
            "mark": {"ok": False, "reason": reason, "scannedCount": scanned},
        }

    if scanned == 0 or scanned * 2 < current:
        return abort("走査件数が異常なため中止")

    by_path = {row["path"]: row.get("contentHash", "") for row in index}
    upserts: list[dict] = []
    for item in items:
        if item["size"] > MAX_FILE_BYTES:
            return abort(f"サイズ上限を超えるファイルがあるため中止: {item['path']}")
        known_hash = by_path.get(item["path"])
        if known_hash is not None and known_hash == item["sha256"]:
            continue
        upserts.append(
            {
                "category": item["category"],
                "title": item["title"],
                # 新規は冒頭抜粋、変更は空文字で既存説明文を保持させる。
                "description": item["excerpt"] if known_hash is None else "",
                "path": item["path"],
                "dateLabel": item["dateLabel"],
                "contentHash": item["sha256"],
                "file": item["file"],
            }
        )

    scanned_paths = {item["path"] for item in items}
    removals = [path for path in by_path if path not in scanned_paths]
    if current - len(removals) < current / 2:
        return abort("削除で索引が半分未満になるため中止")

    return {
        "ok": True,
        "reason": "",
        "scannedCount": scanned,
        "upserts": upserts,
        "removals": removals,
        "mark": {"ok": True, "scannedCount": scanned},
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--index", required=True, help="索引JSON（pathとcontentHashの配列）")
    parser.add_argument("--home", default=str(Path.home()))
    args = parser.parse_args()
    index = json.loads(Path(args.index).expanduser().read_text(encoding="utf-8"))
    plan = build_plan(Path(args.home).expanduser(), index)
    json.dump(plan, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

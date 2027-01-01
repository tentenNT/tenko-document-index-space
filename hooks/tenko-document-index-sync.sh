#!/usr/bin/env bash
# ドキュメント目次の索引同期フック（呼び出し側）。
# このファイルが正本であり、フック定義側へ配布される実物はその写しである。
# 指示文・実行間隔・届け先はこのスクリプトの外でランタイム側が持つ。
# 呼び出し方法は bash 経由（bash <このスクリプト>）が仕様であり、
# 実行権限に依存しない。直接実行は前提としない。
#
# 環境変数による上書き:
#   DOCUMENT_INDEX_DB_PATH     索引DBのパス
#   DOCUMENT_INDEX_SYNC_SCRIPT 同期本体 scripts/sync_index.py のパス
set -uo pipefail
: "${HATCH_HOOK_RUNTIME:?HATCH_HOOK_RUNTIME is required}"
: "${HATCH_HOOK_STATE_DIR:?HATCH_HOOK_STATE_DIR is required}"
source "$HATCH_HOOK_RUNTIME" || exit 1

db="${DOCUMENT_INDEX_DB_PATH:-$HOME/workspace/ts-spaces/dokiyumentomu-ci/app.db}"

# 同期本体の既定値は、まずこのスクリプトから見たリポジトリ相対の配置
# （hooks/ の隣の scripts/）を使い、無ければ通常のclone配置を使う。
# cloneのディレクトリ名に依存する場合は環境変数で差し替えること。
# ランタイムの実行方法では BASH_SOURCE が未設定のため、その場合は
# 相対解決を試みずclone配置へ倒す（作業ディレクトリ基準で探さない）。
sync_script="${DOCUMENT_INDEX_SYNC_SCRIPT:-}"
if [ -z "$sync_script" ]; then
  hook_source="${BASH_SOURCE[0]:-}"
  hook_dir=""
  if [ -n "$hook_source" ]; then
    hook_dir="$(CDPATH= cd -- "$(dirname -- "$hook_source")" && pwd)"
  fi
  if [ -n "$hook_dir" ] && [ -f "$hook_dir/../scripts/sync_index.py" ]; then
    sync_script="$hook_dir/../scripts/sync_index.py"
  else
    sync_script="$HOME/workspace/github/tenko-document-index-space/scripts/sync_index.py"
  fi
fi

if [ "${HATCH_HOOK_DRY_RUN:-0}" = "1" ]; then
  dry_run_db="$HATCH_HOOK_STATE_DIR/dry-run-app.db"
  if ! cp "$db" "$dry_run_db"; then
    wake "ドキュメント目次の自動同期が異常で中止しました。理由: dry-run用DBの複製に失敗" '{}'
    exit 0
  fi
  db="$dry_run_db"
fi

out=$(python3 "$sync_script" --db "$db" 2>&1)
code=$?
state="$HATCH_HOOK_STATE_DIR/last-reason.txt"
if [ "$code" -eq 0 ]; then
  if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then
    rm -f "$state"
  fi
  silent "document-index-sync-ok" '{}'
  exit 0
fi

reason=$(printf '%s' "$out" | python3 -c 'import json,sys
try:
    value = json.load(sys.stdin).get("reason", "")
    print(value if isinstance(value, str) else "")
except Exception:
    print("")' 2>/dev/null)
if [ -z "$reason" ]; then
  reason="exit=$code $out"
fi

if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ] && [ -f "$state" ] && [ "$(cat "$state")" = "$reason" ]; then
  silent "document-index-sync-same-failure" '{}'
  exit 0
fi
if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then
  state_tmp="$state.tmp.$$"
  printf '%s' "$reason" > "$state_tmp" && mv -f "$state_tmp" "$state"
fi
wake "ドキュメント目次の自動同期が異常で中止しました。理由: $reason" '{}'

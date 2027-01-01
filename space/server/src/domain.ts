// 索引更新の判定ロジック（DB・ネットワークに触れない純粋関数）。
// アクション本体とテストの両方から使う。

/** documentInput.content の上限（文字数）。base64化された本文にも同じ上限がかかる。 */
export const MAX_CONTENT_CHARS = 2_000_000;

/**
 * $file 方式（base64）で送れる元ファイルの上限バイト数。
 * base64長は 4 * ceil(n / 3) なので、2,000,000文字以下になるのは n <= 1,500,000。
 */
export const MAX_FILE_BYTES_FOR_BASE64 = 1_500_000;

/** 同じ path が2回以上現れたら、その path を返す。なければ null。 */
export function findDuplicatePath(paths: string[]): string | null {
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) return path;
    seen.add(path);
  }
  return null;
}

/**
 * 新しい索引データが妥当か検証する。妥当でなければ中止理由を返す。
 * - 取得件数が0件
 * - 必須項目（category・title・path）が欠けた項目がある
 * - path が重複している（path は文書のキーなので一意でなければならない）
 * - 取得件数が現在の索引件数の半分未満（1件だけの索引で上書きする事故の防止）
 */
export function validateReplacement(
  docs: { category: string; title: string; path: string }[],
  currentCount: number,
): string | null {
  if (docs.length === 0) return "取得件数が0件のため";
  const missing = docs.findIndex(
    (d) => !d.category.trim() || !d.title.trim() || !d.path.trim(),
  );
  if (missing !== -1)
    return `${missing + 1}件目に必須項目（category・title・path）の欠けがあるため`;
  const duplicate = findDuplicatePath(docs.map((d) => d.path));
  if (duplicate !== null) return `path が重複しているため（${duplicate}）`;
  if (currentCount > 0 && docs.length * 2 < currentCount) {
    return `取得件数（${docs.length}件）が現在の索引件数（${currentCount}件）の半分未満のため`;
  }
  return null;
}

/** 削除後に索引が現在の半分未満になるなら true（安全装置で拒否すべき削除）。 */
export function removalWouldBreachGuard(currentCount: number, matchedCount: number): boolean {
  return currentCount > 0 && (currentCount - matchedCount) * 2 < currentCount;
}

/** トップへ固定表示する貴方待ち一覧の path（ホームからの相対パス）。正本はこのMarkdownファイル側にある。 */
export const WAITING_LIST_PATH = "workspace/your_files/貴方待ち一覧.md";

/** 貴方待ち一覧の分類名。話題一覧とは分けて、トップの固定表示だけに使う。 */
export const WAITING_LIST_CATEGORY = "貴方待ち";

/** 貴方待ち一覧で数える状態の節。順序は表示順。 */
export const WAITING_SECTIONS = ["選択待ち", "決定待ち", "確認待ち", "保留"] as const;

export interface WaitingSummary {
  total: number;
  sections: { name: string; count: number }[];
}

/**
 * 貴方待ち一覧の本文から、状態ごとの項目数を数える。
 * 「## 状態名」の節の下にある「### 項目」見出しだけを数え、
 * 状態でない節（運用の決まり等）とコードフェンスの中は数えない。
 * 状態の節が欠けていれば0件として返す。
 */
export function parseWaitingSummary(content: string): WaitingSummary {
  const counts = new Map<string, number>(WAITING_SECTIONS.map((name) => [name, 0]));
  let current: string | null = null;
  // コードフェンスは、開始時と同じ文字かつ開始時以上の長さで、
  // 後ろが空白だけの行でのみ閉じる（文字列が付いた行は終了ではない）。
  let fence: { marker: string; length: number } | null = null;
  for (const line of content.split("\n")) {
    const fenceLine = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceLine) {
      const run = fenceLine[1] ?? "";
      const rest = fenceLine[2] ?? "";
      if (!fence) {
        fence = { marker: run[0] ?? "", length: run.length };
      } else if (run[0] === fence.marker && run.length >= fence.length && rest.trim() === "") {
        fence = null;
      }
      continue;
    }
    if (fence) continue;
    if (/^#\s+/.test(line)) {
      current = null;
      continue;
    }
    const section = line.match(/^##\s+(.+?)\s*$/);
    if (section) {
      const name = section[1] ?? "";
      current = counts.has(name) ? name : null;
      continue;
    }
    if (current && /^###\s+\S/.test(line)) {
      counts.set(current, (counts.get(current) ?? 0) + 1);
    }
  }
  const sections = WAITING_SECTIONS.map((name) => ({ name, count: counts.get(name) ?? 0 }));
  return { total: sections.reduce((sum, s) => sum + s.count, 0), sections };
}

/** base64化すると content 上限を超えるファイルの path 一覧を返す。 */
export function oversizedPaths(items: { path: string; size: number }[]): string[] {
  return items.filter((it) => it.size > MAX_FILE_BYTES_FOR_BASE64).map((it) => it.path);
}

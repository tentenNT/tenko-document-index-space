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

/** base64化すると content 上限を超えるファイルの path 一覧を返す。 */
export function oversizedPaths(items: { path: string; size: number }[]): string[] {
  return items.filter((it) => it.size > MAX_FILE_BYTES_FOR_BASE64).map((it) => it.path);
}

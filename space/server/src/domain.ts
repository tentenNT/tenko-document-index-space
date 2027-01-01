// 閲覧側の判定ロジック（DB・ネットワークに触れない純粋関数）。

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


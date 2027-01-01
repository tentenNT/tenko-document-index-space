import { describe, expect, test } from "bun:test";
import {
  MAX_FILE_BYTES_FOR_BASE64,
  findDuplicatePath,
  oversizedPaths,
  parseWaitingSummary,
  removalWouldBreachGuard,
  validateReplacement,
} from "./domain";

const doc = (path: string) => ({ category: "技術メモ", title: path, path });

describe("validateReplacement", () => {
  test("通常の置き換えは通る", () => {
    expect(validateReplacement([doc("a.md"), doc("b.md")], 4)).toBeNull();
  });

  test("path重複を拒否する", () => {
    expect(validateReplacement([doc("a.md"), doc("a.md")], 2)).toContain("重複");
  });

  test("半分未満の置き換えを拒否する", () => {
    expect(validateReplacement([doc("a.md")], 4)).toContain("半分未満");
  });
});

describe("findDuplicatePath", () => {
  test("重複がなければnull", () => {
    expect(findDuplicatePath(["a.md", "b.md"])).toBeNull();
  });
  test("重複したpathを返す", () => {
    expect(findDuplicatePath(["a.md", "b.md", "a.md"])).toBe("a.md");
  });
});

describe("removalWouldBreachGuard", () => {
  test("閾値以内の削除は通る", () => {
    expect(removalWouldBreachGuard(4, 2)).toBe(false);
    expect(removalWouldBreachGuard(27, 13)).toBe(false);
  });
  test("半分未満になる削除は拒否対象", () => {
    expect(removalWouldBreachGuard(4, 3)).toBe(true);
    expect(removalWouldBreachGuard(27, 14)).toBe(true);
  });
});

describe("oversizedPaths", () => {
  test("上限ちょうどは通し、1バイト超過を検出する", () => {
    expect(
      oversizedPaths([
        { path: "ok.md", size: MAX_FILE_BYTES_FOR_BASE64 },
        { path: "big.md", size: MAX_FILE_BYTES_FOR_BASE64 + 1 },
      ]),
    ).toEqual(["big.md"]);
  });
});

describe("parseWaitingSummary", () => {
  test("状態ごとの項目数を数え、状態でない節は数えない", () => {
    const content = [
      "# 貴方待ち一覧",
      "## 運用の決まり",
      "### これは数えない",
      "## 選択待ち",
      "### 項目A",
      "### 項目B",
      "## 決定待ち",
      "### 項目C",
      "## 確認待ち",
      "## 保留",
      "### 項目D",
      "### 項目E",
      "### 項目F",
    ].join("\n");
    expect(parseWaitingSummary(content)).toEqual({
      total: 6,
      sections: [
        { name: "選択待ち", count: 2 },
        { name: "決定待ち", count: 1 },
        { name: "確認待ち", count: 0 },
        { name: "保留", count: 3 },
      ],
    });
  });

  test("状態の節が欠けていれば0件として返す", () => {
    const summary = parseWaitingSummary("## 選択待ち\n### 項目A\n");
    expect(summary.total).toBe(1);
    expect(summary.sections.map((s) => s.count)).toEqual([1, 0, 0, 0]);
  });

  test("同じ状態の節が複数あれば合算する", () => {
    const content = "## 保留\n### A\n## 選択待ち\n### B\n## 保留\n### C\n";
    const summary = parseWaitingSummary(content);
    expect(summary.total).toBe(3);
    expect(summary.sections.find((s) => s.name === "保留")?.count).toBe(2);
  });

  test("節の外の項目見出しとコードフェンスの中は数えない", () => {
    const content = [
      "### 節の外",
      "## 選択待ち",
      "```",
      "### フェンスの中",
      "## 保留",
      "```",
      "### 本物",
      "#### 深い見出しは項目ではない",
    ].join("\n");
    const summary = parseWaitingSummary(content);
    expect(summary.total).toBe(1);
    expect(summary.sections.find((s) => s.name === "選択待ち")?.count).toBe(1);
    expect(summary.sections.find((s) => s.name === "保留")?.count).toBe(0);
  });

  test("空の本文は全て0件", () => {
    const summary = parseWaitingSummary("");
    expect(summary.total).toBe(0);
    expect(summary.sections).toHaveLength(4);
  });
});

describe("parseWaitingSummaryの境界", () => {
  test("フェンスは同じ文字かつ開始時以上の長さでのみ閉じる", () => {
    const content = [
      "## 選択待ち",
      "````",
      "```",
      "### フェンスの中",
      "~~~",
      "### まだフェンスの中",
      "````",
      "### 本物",
    ].join("\n");
    const summary = parseWaitingSummary(content);
    expect(summary.total).toBe(1);
    expect(summary.sections.find((s) => s.name === "選択待ち")?.count).toBe(1);
  });

  test("H1見出しで直前の状態の節が終わる", () => {
    const content = "## 保留\n### A\n# 別の文書\n### B\n";
    const summary = parseWaitingSummary(content);
    expect(summary.total).toBe(1);
    expect(summary.sections.find((s) => s.name === "保留")?.count).toBe(1);
  });
});

describe("parseWaitingSummaryのフェンス終了", () => {
  test("後ろに文字列が付いた行ではフェンスを閉じない", () => {
    const content = [
      "## 選択待ち",
      "```markdown",
      "### フェンスの中",
      "```typescript",
      "### まだフェンスの中",
      "```  ",
      "### 本物",
    ].join("\n");
    const summary = parseWaitingSummary(content);
    expect(summary.total).toBe(1);
    expect(summary.sections.find((s) => s.name === "選択待ち")?.count).toBe(1);
  });
});

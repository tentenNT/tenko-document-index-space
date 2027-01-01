import { describe, expect, test } from "bun:test";
import { parseWaitingSummary } from "./domain";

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

import { describe, expect, test } from "bun:test";
import {
  MAX_FILE_BYTES_FOR_BASE64,
  findDuplicatePath,
  oversizedPaths,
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

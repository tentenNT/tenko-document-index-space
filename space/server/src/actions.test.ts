// 閲覧アクションのテスト。実DB（libsql in-memory）にマイグレーションを
// 適用し、Actions のハンドラを実コードで実行する。索引の書き込みは
// 同期スクリプト（scripts/sync_index.py）の仕事であり、ここでは扱わない。
// 実行: bun test
import { describe, expect, test } from "bun:test";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Actions } from "./actions";
import * as schema from "./schema";

async function setup() {
  const client = createClient({ url: ":memory:" });
  const dir = join(import.meta.dir, "../../drizzle");
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    for (const stmt of readFileSync(join(dir, file), "utf8").split(
      "--> statement-breakpoint",
    )) {
      if (stmt.trim()) await client.execute(stmt);
    }
  }
  const db = drizzle(client, { schema });
  const ctx: any = { db: () => db, invalidateQueries: () => {} };
  return { client, db, ctx };
}

async function insert(db: any, doc: Record<string, unknown>) {
  await db.insert(schema.documents).values({
    description: "",
    dateLabel: "",
    sortOrder: 0,
    content: "",
    staged: 0,
    contentHash: "",
    ...doc,
  });
}

describe("閲覧専用アクション", () => {
  test("書き込みアクションが存在しない", () => {
    expect(Object.keys(Actions).sort()).toEqual(["getDocument", "listDocuments"]);
  });

  test("一覧は分類順→日付の新しい順に並ぶ", async () => {
    const { db, ctx } = await setup();
    await insert(db, { category: "技術メモ", title: "古い", path: "a.md", dateLabel: "2026-12-20" });
    await insert(db, { category: "日記", title: "日記", path: "b.md", dateLabel: "2026-12-19" });
    await insert(db, { category: "技術メモ", title: "新しい", path: "c.md", dateLabel: "2026-12-25" });
    const r = await Actions.listDocuments.handler(ctx, {});
    expect(r.documents.map((d) => d.title)).toEqual(["日記", "新しい", "古い"]);
  });

  test("貴方待ち件数を本文から数え、未取り込みは null", async () => {
    const { db, ctx } = await setup();
    const empty = await Actions.listDocuments.handler(ctx, {});
    expect(empty.waitingSummary).toBeNull();
    await insert(db, {
      category: "貴方待ち",
      title: "貴方待ち一覧",
      path: "workspace/your_files/貴方待ち一覧.md",
      content: "## 選択待ち\n\n### 項目A\n\n## 保留\n\n### 項目B\n\n### 項目C\n",
    });
    const r = await Actions.listDocuments.handler(ctx, {});
    expect(r.waitingSummary?.total).toBe(3);
  });

  test("本文取得と存在しないID", async () => {
    const { db, ctx } = await setup();
    await insert(db, { category: "技術メモ", title: "文書", path: "a.md", content: "# 文書\n本文" });
    const list = await Actions.listDocuments.handler(ctx, {});
    const id = list.documents[0]!.id;
    const got = await Actions.getDocument.handler(ctx, { id });
    expect(got.document?.content).toContain("本文");
    const missing = await Actions.getDocument.handler(ctx, { id: id + 100 });
    expect(missing.document).toBeNull();
  });
});

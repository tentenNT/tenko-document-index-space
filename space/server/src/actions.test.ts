// 差分更新の安全装置の回帰テスト。実DB（libsql in-memory）に
// マイグレーションを適用し、Actions のハンドラを実コードで実行する。
// 実行: bun test
import { describe, expect, test } from "bun:test";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Actions, REFRESH_TASK } from "./actions";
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

const doc = (i: number) => ({
  category: "技術メモ",
  title: `doc${i}`,
  description: "",
  path: `workspace/your_files/技術メモ/doc${i}.md`,
  dateLabel: "2026-12-23",
  content: `# doc${i}\n本文${i}`,
  contentHash: "",
});

async function seed4(ctx: any) {
  const docs = [1, 2, 3, 4].map(doc);
  const r = await Actions.replaceIndex.handler(ctx, { documents: docs });
  expect(r).toEqual({ replaced: true, count: 4, reason: "" });
  return docs;
}

async function metaMap(db: any) {
  const rows = await db.select().from(schema.meta);
  return Object.fromEntries(rows.map((r: any) => [r.key, r.value]));
}

describe("P1: 削除拒否を成功扱いにしない", () => {
  test("閾値以内の削除は通常どおり完了し、ok:trueが記録される", async () => {
    const { db, ctx } = await setup();
    const docs = await seed4(ctx);
    const removed = await Actions.removeDocuments.handler(ctx, {
      paths: [docs[0]!.path],
    });
    expect(removed.refused).toBe(false);
    expect(removed.count).toBe(3);
    const marked = await Actions.markRefreshChecked.handler(ctx, {
      ok: true,
      reason: "",
      scannedCount: 3,
    });
    expect(marked.ok).toBe(true);
    expect((await metaMap(db)).last_refresh_status).toBe("ok");
  });

  test("削除拒否後は索引が保持され、直後のok:trueも成功として記録されない", async () => {
    const { db, ctx } = await setup();
    const docs = await seed4(ctx);
    const removed = await Actions.removeDocuments.handler(ctx, {
      paths: docs.slice(0, 3).map((d) => d.path),
    });
    expect(removed.refused).toBe(true);
    expect(removed.count).toBe(4);

    // タスク側が誤って成功経路へ進んでも、サーバー側で失敗として記録される。
    const marked = await Actions.markRefreshChecked.handler(ctx, {
      ok: true,
      reason: "",
      scannedCount: 1,
    });
    expect(marked.ok).toBe(false);
    const meta = await metaMap(db);
    expect(meta.last_refresh_status).toBe("rejected");
    expect(meta.last_refresh_rejected).toContain("半分を超える");

    // 既存索引と本文はそのまま保持される。
    const list = await Actions.listDocuments.handler(ctx, {});
    expect(list.documents).toHaveLength(4);
    const detail = await Actions.getDocument.handler(ctx, {
      id: list.documents[0]!.id,
    });
    expect(detail.document?.content).toContain("本文");

    // 未確認分は確認済みになったので、次回の正常な確認は受け付ける。
    const next = await Actions.markRefreshChecked.handler(ctx, {
      ok: true,
      reason: "",
      scannedCount: 4,
    });
    expect(next.ok).toBe(true);
    expect((await metaMap(db)).last_refresh_status).toBe("ok");
  });

  test("ok:falseで明示的に記録すれば、その後のok:trueは受け付ける", async () => {
    const { db, ctx } = await setup();
    const docs = await seed4(ctx);
    await Actions.removeDocuments.handler(ctx, {
      paths: docs.slice(0, 3).map((d) => d.path),
    });
    const failed = await Actions.markRefreshChecked.handler(ctx, {
      ok: false,
      reason: "削除が安全装置で拒否されたため",
      scannedCount: 1,
    });
    expect(failed.ok).toBe(false);
    expect((await metaMap(db)).last_refresh_status).toBe("rejected");
    const next = await Actions.markRefreshChecked.handler(ctx, {
      ok: true,
      reason: "",
      scannedCount: 4,
    });
    expect(next.ok).toBe(true);
  });

  test("REFRESH_TASKは決定的スクリプトの計画実行だけを指示している", () => {
    expect(REFRESH_TASK).toContain("refresh_plan.py");
    expect(REFRESH_TASK).toContain("indexHashes");
    expect(REFRESH_TASK).toContain("refused: true");
    expect(REFRESH_TASK).toContain('"ok": false');
    expect(REFRESH_TASK).toContain("本文は読まないでください");
  });
});

describe("P2: path重複の拒否", () => {
  test("replaceIndexはpath重複を拒否し、既存索引を保持する", async () => {
    const { ctx } = await setup();
    await seed4(ctx);
    const dup = [doc(1), doc(1), doc(2), doc(3)];
    const r = await Actions.replaceIndex.handler(ctx, { documents: dup });
    expect(r.replaced).toBe(false);
    expect(r.reason).toContain("重複");
    expect((await Actions.listDocuments.handler(ctx, {})).documents).toHaveLength(4);
  });

  test("appendIndexDocumentsはチャンク内・投入済みとの重複を受け付けない", async () => {
    const { ctx } = await setup();
    await seed4(ctx);
    await Actions.beginIndexUpdate.handler(ctx, {});
    await expect(
      Actions.appendIndexDocuments.handler(ctx, { documents: [doc(5), doc(5)] }),
    ).rejects.toThrow("重複");
    await Actions.appendIndexDocuments.handler(ctx, { documents: [doc(5)] });
    await expect(
      Actions.appendIndexDocuments.handler(ctx, { documents: [doc(5)] }),
    ).rejects.toThrow("重複");
    const aborted = await Actions.abortIndexUpdate.handler(ctx, {});
    expect(aborted.count).toBe(4);
  });

  test("upsertDocumentsは入力内のpath重複を受け付けない", async () => {
    const { ctx } = await setup();
    await seed4(ctx);
    await expect(
      Actions.upsertDocuments.handler(ctx, { documents: [doc(5), doc(5)] }),
    ).rejects.toThrow("重複");
    expect((await Actions.listDocuments.handler(ctx, {})).documents).toHaveLength(4);
  });

  test("DBの一意制約が本番索引内のpath重複を防ぐ", async () => {
    const { db, ctx } = await setup();
    const docs = await seed4(ctx);
    await expect(
      (async () => {
        await db.insert(schema.documents).values({
          category: "技術メモ",
          title: "dup",
          path: docs[0]!.path,
          staged: 0,
        });
      })(),
    ).rejects.toThrow();
    // 段階投入（staged=1）には同じpathが1件だけ存在してよい。
    await db.insert(schema.documents).values({
      category: "技術メモ",
      title: "staged",
      path: docs[0]!.path,
      staged: 1,
    });
  });
});

describe("P2: 本文サイズ上限超過時の保全", () => {
  test("content上限を超える入力は検証で弾かれ、既存索引は保持される", async () => {
    const { ctx } = await setup();
    await seed4(ctx);
    const oversized = { ...doc(5), content: "x".repeat(2_000_001) };
    const parsed = Actions.upsertDocuments.request.safeParse({
      documents: [oversized],
    });
    expect(parsed.success).toBe(false);
    const list = await Actions.listDocuments.handler(ctx, {});
    expect(list.documents).toHaveLength(4);
    expect(list.documents.every((d: any) => d.hasContent)).toBe(true);
  });
});

describe("貴方待ち一覧の固定表示", () => {
  test("listDocumentsが状態別件数を返し、本文は含めない", async () => {
    const { ctx } = await setup();
    const waiting = {
      category: "貴方待ち",
      title: "貴方待ち一覧",
      description: "",
      path: "workspace/your_files/貴方待ち一覧.md",
      dateLabel: "",
      content: "# 貴方待ち一覧\n## 選択待ち\n### A\n### B\n## 保留\n### C\n",
      contentHash: "",
    };
    const r = await Actions.replaceIndex.handler(ctx, {
      documents: [waiting, doc(1), doc(2), doc(3)],
    });
    expect(r.replaced).toBe(true);
    const list = await Actions.listDocuments.handler(ctx, {});
    expect(list.waitingSummary).toEqual({
      total: 3,
      sections: [
        { name: "選択待ち", count: 2 },
        { name: "決定待ち", count: 0 },
        { name: "確認待ち", count: 0 },
        { name: "保留", count: 1 },
      ],
    });
    expect(JSON.stringify(list.documents)).not.toContain("### A");
  });

  test("貴方待ち一覧が未取り込みならwaitingSummaryはnull", async () => {
    const { ctx } = await setup();
    await seed4(ctx);
    const list = await Actions.listDocuments.handler(ctx, {});
    expect(list.waitingSummary).toBeNull();
  });
});

describe("貴方待ち一覧の本文未取り込み", () => {
  test("本文が空ならwaitingSummaryは0件ではなくnull", async () => {
    const { ctx } = await setup();
    const waiting = {
      category: "貴方待ち",
      title: "貴方待ち一覧",
      description: "",
      path: "workspace/your_files/貴方待ち一覧.md",
      dateLabel: "",
      content: "",
      contentHash: "",
    };
    const r = await Actions.replaceIndex.handler(ctx, {
      documents: [waiting, doc(1), doc(2), doc(3)],
    });
    expect(r.replaced).toBe(true);
    const list = await Actions.listDocuments.handler(ctx, {});
    expect(list.waitingSummary).toBeNull();
  });
});

describe("スクリプト化した差分更新", () => {
  test("indexHashesはpathとcontentHashだけを返す", async () => {
    const { ctx } = await setup();
    const docs = await seed4(ctx);
    const r = await Actions.indexHashes.handler(ctx, {});
    expect(r.documents).toHaveLength(4);
    expect(r.documents.map((d: any) => d.path).sort()).toEqual(
      docs.map((d) => d.path).sort(),
    );
    for (const row of r.documents) {
      expect(Object.keys(row).sort()).toEqual(["contentHash", "path"]);
      expect(row.contentHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test("説明文が空の変更投入では既存説明文を保持する", async () => {
    const { ctx } = await setup();
    const base = { ...doc(1), description: "既存の説明文" };
    await Actions.replaceIndex.handler(ctx, { documents: [base] });
    await Actions.upsertDocuments.handler(ctx, {
      documents: [{ ...base, description: "", content: "# doc1\n新しい本文" }],
    });
    const list = await Actions.listDocuments.handler(ctx, {});
    expect(list.documents[0]?.description).toBe("既存の説明文");
  });
});

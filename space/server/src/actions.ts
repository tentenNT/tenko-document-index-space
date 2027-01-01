import { defineAction, z, type ActionsModule } from "@hatch/space-sdk";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "./schema";
import { WAITING_LIST_PATH, parseWaitingSummary } from "./domain";

// このスペースは閲覧専用である。索引の書き込みは、リポジトリ管理の
// 同期スクリプト（scripts/sync_index.py）がフック経由でDBへ直接行う。
// ここには読み取りアクションだけを置く。

const documentOut = z.object({
  id: z.number(),
  category: z.string(),
  title: z.string(),
  description: z.string(),
  path: z.string(),
  dateLabel: z.string(),
  hasContent: z.boolean(),
  contentHash: z.string(),
});

const CATEGORY_ORDER = ["日記", "AIと心の話", "心の整え方", "技術メモ"];

function categoryRank(name: string): number {
  if (name === "目標ごとのドキュメント") return CATEGORY_ORDER.length + 1;
  const i = CATEGORY_ORDER.indexOf(name);
  return i === -1 ? CATEGORY_ORDER.length : i;
}

export const Actions = {
  listDocuments: defineAction({
    description:
      "Lists the indexed documents (metadata only, no body text) grouped by topic category, with the waiting-list counts and the last sync times.",
    request: z.object({}),
    response: z.object({
      documents: z.array(documentOut),
      // 貴方待ち一覧の状態別件数。本文は含めず、未取り込みなら null。
      waitingSummary: z
        .object({
          total: z.number(),
          sections: z.array(z.object({ name: z.string(), count: z.number() })),
        })
        .nullable(),
      lastRefreshedAt: z.string().nullable(),
      lastCheckedAt: z.string().nullable(),
      lastRefreshRejected: z.string().nullable(),
      lastRefreshStatus: z.string().nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({
          id: schema.documents.id,
          category: schema.documents.category,
          title: schema.documents.title,
          description: schema.documents.description,
          path: schema.documents.path,
          dateLabel: schema.documents.dateLabel,
          contentHash: schema.documents.contentHash,
          // 本文そのものは読み込まず、長さだけ取る
          contentLength: sql<number>`length(${schema.documents.content})`,
        })
        .from(schema.documents)
        .where(eq(schema.documents.staged, 0));
      // 並び順は表示側で決める（分類順→日付の新しい順→題名順）。
      // 同期スクリプトは sort_order を管理しない。
      rows.sort(
        (a, b) =>
          categoryRank(a.category) - categoryRank(b.category) ||
          a.category.localeCompare(b.category, "ja") ||
          b.dateLabel.localeCompare(a.dateLabel) ||
          a.title.localeCompare(b.title, "ja"),
      );
      const metaRows = await db.select().from(schema.meta);
      const meta = new Map(metaRows.map((r) => [r.key, r.value]));
      // 貴方待ち一覧の本文だけを読み、状態別件数を数える（他の本文は読まない）。
      const waitingRows = await db
        .select({ content: schema.documents.content })
        .from(schema.documents)
        .where(
          and(eq(schema.documents.path, WAITING_LIST_PATH), eq(schema.documents.staged, 0)),
        )
        .limit(1);
      const waitingContent = waitingRows[0]?.content;
      return {
        // 本文が空（メタデータのみ取り込み）のときは0件と誤表示せず null とする。
        waitingSummary: waitingContent ? parseWaitingSummary(waitingContent) : null,
        documents: rows.map((r) => ({
          id: r.id,
          category: r.category,
          title: r.title,
          description: r.description,
          path: r.path,
          dateLabel: r.dateLabel,
          hasContent: r.contentLength > 0,
          contentHash: r.contentHash,
        })),
        lastRefreshedAt: meta.get("last_refreshed_at") ?? null,
        lastCheckedAt: meta.get("last_checked_at") ?? null,
        lastRefreshRejected: meta.get("last_refresh_rejected") || null,
        lastRefreshStatus: meta.get("last_refresh_status") ?? null,
      };
    },
  }),

  getDocument: defineAction({
    description: "Returns one indexed document with its full text so it can be read inside this space.",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      document: documentOut.extend({ content: z.string() }).nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.documents)
        .where(and(eq(schema.documents.id, args.id), eq(schema.documents.staged, 0)))
        .limit(1);
      const r = rows[0];
      if (!r) return { document: null };
      return {
        document: {
          id: r.id,
          category: r.category,
          title: r.title,
          description: r.description,
          path: r.path,
          dateLabel: r.dateLabel,
          hasContent: r.content.length > 0,
          contentHash: r.contentHash,
          content: r.content,
        },
      };
    },
  }),
} satisfies ActionsModule;

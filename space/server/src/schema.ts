import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const documents = sqliteTable(
  "documents",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    category: text("category").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    path: text("path").notNull(),
    dateLabel: text("date_label").notNull().default(""),
    content: text("content").notNull().default(""),
    sortOrder: integer("sort_order").notNull().default(0),
    // 実ファイルのバイト列のSHA-256（差分更新の比較用）。本文から計算しても同じ値になる。
    // 空文字は未計算で、listDocuments が保存済み本文から補完する。
    contentHash: text("content_hash").notNull().default(""),
    // 1 = 更新の段階投入中（未確定）。一覧・本文には出さず、commit時の検証を通ったときだけ0になる。
    staged: integer("staged").notNull().default(0),
  },
  (t) => [
    // path は文書のキー。本番索引（staged=0）と段階投入（staged=1）の
    // それぞれの中で一意であることをDB側でも保証する。段階投入中は
    // 本番と段階投入に同じ path が1件ずつ存在してよい。
    uniqueIndex("documents_path_staged_unique").on(t.path, t.staged),
  ],
);

export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

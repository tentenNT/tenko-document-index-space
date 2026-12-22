import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const documents = sqliteTable("documents", {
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
});

export const meta = sqliteTable("meta", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

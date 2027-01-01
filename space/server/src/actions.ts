import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import * as schema from "./schema";
import {
  MAX_CONTENT_CHARS,
  WAITING_LIST_CATEGORY,
  WAITING_LIST_PATH,
  findDuplicatePath,
  parseWaitingSummary,
  removalWouldBreachGuard,
  validateReplacement,
} from "./domain";

const documentInput = z.object({
  category: z.string().trim().min(1).max(60),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(300).default(""),
  path: z.string().trim().min(1).max(400),
  dateLabel: z.string().trim().max(30).default(""),
  // base64化された大きな本文も受け付けられる上限。
  content: z.string().max(MAX_CONTENT_CHARS).default(""),
  // 実ファイルのバイト列のSHA-256（差分更新の比較用）。空なら本文から計算する。
  // 走査で得たファイルのハッシュがある場合は、それをそのまま渡す。
  contentHash: z
    .string()
    .trim()
    .regex(/^([0-9a-f]{64})?$/, "contentHash は64桁の16進数か空文字")
    .default(""),
});

type DocumentInput = z.infer<typeof documentInput>;

/**
 * content が base64 文字列として渡された場合だけ、UTF-8 テキストへ復号する。
 * 判定は決定的: 空でなく、base64 の文字集合のみで、長さが4の倍数であり、
 * 厳密なUTF-8復号が成功し、再base64化すると元の文字列と一致する場合に限る。
 * それ以外（通常のMarkdown本文・空文字）はそのまま返す。
 */
function decodeContentIfBase64(content: string): string {
  if (!content) return content;
  if (content.length % 4 !== 0) return content;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(content)) return content;
  let bytes: Uint8Array;
  try {
    const binary = atob(content);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  } catch {
    return content;
  }
  // 再base64化して元と一致するか（正規形のbase64だけを対象にする）
  let reencoded = "";
  // 3の倍数で区切らないと chunk ごとに padding が入って元の文字列と一致しない。
  const CHUNK = 32766;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    reencoded += btoa(String.fromCharCode(...bytes.subarray(i, i + CHUNK)));
  }
  if (reencoded !== content) return content;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return content;
  }
}

function decodeDocuments(docs: DocumentInput[]): DocumentInput[] {
  return docs.map((d) => ({ ...d, content: decodeContentIfBase64(d.content) }));
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 渡されたファイルハッシュを優先し、なければ本文から計算する。 */
async function resolveContentHash(doc: DocumentInput): Promise<string> {
  return doc.contentHash || (await sha256Hex(doc.content));
}

/**
 * ハッシュ未計算の行を、保存済み本文から補完する。
 * 既存索引（本文取り込み済み）への移行用で、初回の差分更新で読み直しを不要にする。
 */
async function backfillContentHashes(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ id: schema.documents.id, content: schema.documents.content })
    .from(schema.documents)
    .where(eq(schema.documents.contentHash, ""));
  if (rows.length === 0) return;
  const statements: BatchItem<"sqlite">[] = [];
  for (const row of rows) {
    statements.push(
      db
        .update(schema.documents)
        .set({ contentHash: await sha256Hex(row.content) })
        .where(eq(schema.documents.id, row.id)),
    );
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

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

const replaceResult = z.object({
  replaced: z.boolean(),
  count: z.number(),
  reason: z.string(),
});

function metaUpsert(ctx: Ctx, key: string, value: string) {
  const db = ctx.db<typeof schema>();
  return db
    .insert(schema.meta)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.meta.key, set: { value } });
}

/**
 * 置き換えを中止したことを記録する。既存の索引には触れない。
 * あわせて未確認の失敗（refresh_failure_pending）を残す。これがある間は
 * markRefreshChecked の ok:true を成功として記録せず、失敗として扱う。
 * 削除拒否の直後に成功扱いで上書きされる事故を、タスク側の指示だけでなく
 * サーバー側でも防ぐための仕組みである。
 */
async function recordRejection(ctx: Ctx, reason: string, attempted: number, current: number) {
  const db = ctx.db<typeof schema>();
  const note = `${new Date().toISOString()} 置き換え中止: ${reason}（取得${attempted}件／現在の索引${current}件）`;
  await db.batch([
    metaUpsert(ctx, "last_refresh_rejected", note),
    metaUpsert(ctx, "last_refresh_status", "rejected"),
    metaUpsert(ctx, "refresh_failure_pending", note),
  ]);
}

/** 未確認の失敗が残っていればその記録を返す。なければ空文字。 */
async function pendingRefreshFailure(ctx: Ctx): Promise<string> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.meta)
    .where(eq(schema.meta.key, "refresh_failure_pending"))
    .limit(1);
  return rows[0]?.value ?? "";
}

async function liveCount(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({ id: schema.documents.id })
    .from(schema.documents)
    .where(eq(schema.documents.staged, 0));
  return rows.length;
}

const CATEGORY_ORDER = ["日記", "AIと心の話", "心の整え方", "技術メモ"];

function categoryRank(name: string): number {
  if (name === "目標ごとのドキュメント") return CATEGORY_ORDER.length + 1;
  const i = CATEGORY_ORDER.indexOf(name);
  return i === -1 ? CATEGORY_ORDER.length : i;
}

/**
 * 差分更新のあと、並び順（カテゴリ順→日付の新しい順）を付け直す。
 * 同順位は現在の並びを保つので、既存の表示順は変わらない。
 */
async function resortLiveIndex(ctx: Ctx): Promise<void> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select({
      id: schema.documents.id,
      category: schema.documents.category,
      dateLabel: schema.documents.dateLabel,
      sortOrder: schema.documents.sortOrder,
    })
    .from(schema.documents)
    .where(eq(schema.documents.staged, 0));
  const sorted = [...rows].sort(
    (a, b) =>
      categoryRank(a.category) - categoryRank(b.category) ||
      a.category.localeCompare(b.category, "ja") ||
      b.dateLabel.localeCompare(a.dateLabel) ||
      a.sortOrder - b.sortOrder,
  );
  const statements: BatchItem<"sqlite">[] = [];
  sorted.forEach((row, i) => {
    if (row.sortOrder !== i) {
      statements.push(
        db.update(schema.documents).set({ sortOrder: i }).where(eq(schema.documents.id, row.id)),
      );
    }
  });
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

/** 検証を通ったデータで索引全体を置き換える（段階投入中の行も消す）。 */
async function writeIndex(ctx: Ctx, docs: DocumentInput[]) {
  const db = ctx.db<typeof schema>();
  const now = new Date().toISOString();
  const hashes = await Promise.all(docs.map((doc) => resolveContentHash(doc)));
  const statements: BatchItem<"sqlite">[] = [db.delete(schema.documents)];
  docs.forEach((doc, i) => {
    statements.push(
      db.insert(schema.documents).values({
        category: doc.category,
        title: doc.title,
        description: doc.description,
        path: doc.path,
        dateLabel: doc.dateLabel,
        content: doc.content,
        sortOrder: i,
        staged: 0,
        contentHash: hashes[i] ?? "",
      }),
    );
  });
  statements.push(metaUpsert(ctx, "last_refreshed_at", now));
  statements.push(metaUpsert(ctx, "last_checked_at", now));
  statements.push(metaUpsert(ctx, "last_refresh_status", "ok"));
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  ctx.invalidateQueries();
}

/** 検証してから置き換える。中止した場合は既存の索引を残し、理由を記録して返す。 */
async function replaceIndexGuarded(
  ctx: Ctx,
  docs: DocumentInput[],
): Promise<z.infer<typeof replaceResult>> {
  const current = await liveCount(ctx);
  const reason = validateReplacement(docs, current);
  if (reason) {
    await recordRejection(ctx, reason, docs.length, current);
    return { replaced: false, count: current, reason };
  }
  await writeIndex(ctx, docs);
  return { replaced: true, count: docs.length, reason: "" };
}

export const REFRESH_TASK = `ドキュメント目次スペース（slug: dokiyumentomu-ci）の索引を、現在のワークスペースの実ファイルと差分同期してください。

最重要: 変更のないドキュメントの本文は絶対に読まないこと。巨大なドキュメントでも、更新のたびに本文を読み直してトークンを消費しないための仕様です。本文に触れるのは新規・変更されたファイルだけ、それも説明文のために先頭約2,000字までです。本文の投入は $file 方式で、モデル出力を経由させません。

手順:
1. まず exec で次のスクリプトを実行し、メタデータだけを取得する（本文は出力されない。cat やファイル読み取りで本文を読まないこと）。

python3 - <<'PY'
import hashlib, json, re
from pathlib import Path

home = Path.home()
items = []

def scan_file(p, category):
    data = p.read_bytes()
    title = ""
    text = data[:65536].decode("utf-8", errors="replace")
    for line in text.splitlines()[:100]:
        if line.startswith("# "):
            title = line[2:].strip()
            break
    if not title:
        title = p.stem
    m = re.search(r"\\d{4}-\\d{2}-\\d{2}", p.name)
    items.append({
        "path": str(p.relative_to(home)),
        "category": category,
        "title": title,
        "dateLabel": m.group(0) if m else "",
        "sha256": hashlib.sha256(data).hexdigest(),
        "size": len(data),
    })

yf = home / "workspace" / "your_files"
if yf.is_dir():
    # 貴方待ち一覧だけはルート直下でも例外として取り込み、トップへ固定表示する。
    waiting = yf / "貴方待ち一覧.md"
    if waiting.is_file():
        scan_file(waiting, "${WAITING_LIST_CATEGORY}")
    for folder in sorted(yf.iterdir()):
        if not folder.is_dir() or folder.name == "proactive_messages":
            continue
        for p in sorted(folder.iterdir()):
            if p.is_file() and p.suffix.lower() == ".md" and p.name != "ドキュメント目次.md":
                scan_file(p, folder.name)

goals = home / "workspace" / "goals"
if goals.is_dir():
    for files_dir in sorted(goals.glob("*/files")):
        for p in sorted(files_dir.iterdir()):
            if p.is_file() and p.suffix == ".md":
                scan_file(p, "目標ごとのドキュメント")

for it in items:
    print(json.dumps(it, ensure_ascii=False))
print("TOTAL", len(items))
PY

対象はスクリプトの通り: ~/workspace/your_files/ の話題フォルダ内の .md（proactive_messages 配下と旧索引「ドキュメント目次.md」は除く）、~/workspace/goals/*/files/ 直下の .md（hidden_files と .py 等のコードファイルは除く）。例外として、ルート直下の「貴方待ち一覧.md」だけは分類「貴方待ち」で取り込み、トップへ固定表示する。それ以外のルート直下の .md は対象外。画像は目次の対象外で、走査にも件数にも含めない。

2. listDocuments アクションを引数 {} で呼び、現在の索引（path・contentHash・title・description 等。本文は含まれない）を取得する。

3. 安全確認: スクリプトの取得件数が0件、または現在の索引件数の半分未満なら、走査が壊れているとみなして索引には一切触れず、markRefreshChecked の引数 {"ok": false, "reason": "走査件数が異常なため中止", "scannedCount": 取得件数} を結果として返して終了する。

4. path ごとにスクリプトの sha256 と索引の contentHash を比較する。
- 一致: 変更なし。何もしない。本文も説明も保存済みのまま。ファイルを開かないこと。
- 索引にない path: 新規。
- ハッシュ不一致（contentHash が空の場合も含む）: 変更あり。
- 索引にあってスクリプト結果にない path: 削除されたファイル。

5. 投入前の安全確認（ここで中止する場合は索引に一切触れず、markRefreshChecked の引数 {"ok": false, "reason": 理由, "scannedCount": 取得件数} を結果として返して終了する。ok: true は絶対に返さない）:
- 新規・変更ありのファイルに 1,500,000 バイトを超えるものがある場合。本文は base64 化して送るため、それ以上は content の上限（2,000,000文字）を超えて投入できない。既存本文を保持したまま、サイズ超過を明示的な失敗として記録する。
- 削除対象の件数が多く、削除後の索引が現在の索引件数の半分未満になる場合。removeDocuments の安全装置で拒否される削除を、成功扱いにしないためである。

6. 新規・変更ありのファイルだけを upsertDocuments で投入する（1回最大5件、100KBを超えるファイルは単独で送る）。upsertDocuments が失敗したら、それ以上進めず markRefreshChecked の引数 {"ok": false, "reason": "投入に失敗したため", "scannedCount": 取得件数} を結果として返して終了する。
- category・title・dateLabel: スクリプトの結果を使う。title がファイル名由来（見出しがなかった）場合は、先頭を読んだついでに適切な題名に直してよい。
- description: 新規ファイルは先頭約2,000字までだけ読んで一文で書く（goals 配下は、どの目標のものかも分かるように）。変更ファイルは listDocuments の既存 description を再利用し、内容と合わなくなった場合だけ先頭約2,000字を読んで書き直す。
- content: {"$file": "絶対パス"} の形で渡す（ランタイムがファイルのバイト列を base64 で送り、サーバー側で復号される）。本文を自分の出力に書き写さないこと。
- contentHash: スクリプトの sha256 をそのまま渡す。

7. 削除されたファイルがあれば removeDocuments に {"paths": [削除されたpath...]} で渡し、戻り値を必ず確認する。refused: true の場合やアクション自体が失敗した場合は、成功経路へ進まず markRefreshChecked の引数 {"ok": false, "reason": 拒否・失敗の理由, "scannedCount": 取得件数} を結果として返して終了する。既存索引は保持されたまま、同期失敗として記録される。

8. すべての投入と削除が成功した場合にだけ、最後に markRefreshChecked の引数 {"ok": true, "scannedCount": 取得件数} を結果として返す。変更が何もなかった場合も同じで、その場合は索引には触れず最終確認時刻だけが記録される。

ドキュメントのファイル名は原則として日本語（題名を基にし、日付が要るものは -YYYY-MM-DD 付き、固有名詞は元の表記のまま）。2026-12-21に既存ファイルも日本語名へリネーム済みなので、path は必ずスクリプトが出力した現在の実ファイル名のまま使うこと。旧い英字名を推測で書かないこと。実在するファイルだけを載せ、推測で項目を作らないこと。`;

export const Actions = {
  listDocuments: defineAction({
    description:
      "Lists the indexed documents (metadata and content hash only, no body text) grouped by topic category, with the last refresh and last checked times.",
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
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      // 既存索引の移行: ハッシュ未計算の行を保存済み本文から補完してから返す。
      // 差分更新はまずこのアクションを呼ぶので、初回から読み直しなしで比較できる。
      await backfillContentHashes(ctx);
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
        .where(eq(schema.documents.staged, 0))
        .orderBy(asc(schema.documents.sortOrder), asc(schema.documents.id));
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
        lastRefreshRejected: meta.get("last_refresh_rejected") ?? null,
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

  seedIndex: defineAction({
    description: "Seeds the document index with the initial entries; does nothing if the index already has rows.",
    request: z.object({ documents: z.array(documentInput).min(1).max(200) }),
    response: z.object({ seeded: z.boolean(), count: z.number() }),
    async handler(ctx, args) {
      const current = await liveCount(ctx);
      if (current > 0) return { seeded: false, count: current };
      const result = await replaceIndexGuarded(ctx, decodeDocuments(args.documents));
      return { seeded: result.replaced, count: result.count };
    },
  }),

  replaceIndex: defineAction({
    description:
      "Replaces the whole document index with a freshly scanned list, but only when the new list is valid; otherwise keeps the existing index and records why.",
    request: z.object({ documents: z.array(documentInput).max(500) }),
    response: replaceResult,
    async handler(ctx, args) {
      return replaceIndexGuarded(ctx, decodeDocuments(args.documents));
    },
  }),

  beginIndexUpdate: defineAction({
    description:
      "Starts a chunked index update: clears any previously staged (uncommitted) documents without touching the live index.",
    request: z.object({}),
    response: z.object({ started: z.boolean(), currentCount: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.documents).where(eq(schema.documents.staged, 1));
      return { started: true, currentCount: await liveCount(ctx) };
    },
  }),

  appendIndexDocuments: defineAction({
    description:
      "Appends one chunk (at most 10 documents) to the staged index update; staged documents stay invisible until commitIndexUpdate validates them.",
    request: z.object({ documents: z.array(documentInput).min(1).max(10) }),
    response: z.object({ stagedCount: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ id: schema.documents.id })
        .from(schema.documents)
        .where(eq(schema.documents.staged, 1));
      const base = existing.length;
      const docs = decodeDocuments(args.documents);
      // path は文書のキー。チャンク内・投入済み staged のどちらと重複しても受け付けない。
      const stagedPaths = (
        await db
          .select({ path: schema.documents.path })
          .from(schema.documents)
          .where(eq(schema.documents.staged, 1))
      ).map((r) => r.path);
      const duplicate = findDuplicatePath([...stagedPaths, ...docs.map((d) => d.path)]);
      if (duplicate !== null) {
        throw new Error(`path が重複しているため段階投入を受け付けない: ${duplicate}`);
      }
      const hashes = await Promise.all(docs.map((doc) => resolveContentHash(doc)));
      const statements: BatchItem<"sqlite">[] = docs.map((doc, i) =>
        db.insert(schema.documents).values({
          category: doc.category,
          title: doc.title,
          description: doc.description,
          path: doc.path,
          dateLabel: doc.dateLabel,
          content: doc.content,
          sortOrder: base + i,
          staged: 1,
          contentHash: hashes[i] ?? "",
        }),
      );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      return { stagedCount: base + args.documents.length };
    },
  }),

  commitIndexUpdate: defineAction({
    description:
      "Validates the staged documents and, only if valid, replaces the live index with them; otherwise discards the staged set, keeps the existing index, and records why.",
    request: z.object({}),
    response: replaceResult,
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const staged = await db
        .select()
        .from(schema.documents)
        .where(eq(schema.documents.staged, 1))
        .orderBy(asc(schema.documents.sortOrder), asc(schema.documents.id));
      const current = await liveCount(ctx);
      const reason = validateReplacement(staged, current);
      if (reason) {
        await db.delete(schema.documents).where(eq(schema.documents.staged, 1));
        await recordRejection(ctx, reason, staged.length, current);
        return { replaced: false, count: current, reason };
      }
      const now = new Date().toISOString();
      await db.batch([
        db.delete(schema.documents).where(eq(schema.documents.staged, 0)),
        db
          .update(schema.documents)
          .set({ staged: 0 })
          .where(eq(schema.documents.staged, 1)),
        metaUpsert(ctx, "last_refreshed_at", now),
        metaUpsert(ctx, "last_checked_at", now),
        metaUpsert(ctx, "last_refresh_status", "ok"),
      ]);
      ctx.invalidateQueries();
      return { replaced: true, count: staged.length, reason: "" };
    },
  }),

  abortIndexUpdate: defineAction({
    description:
      "Aborts a chunked index update: discards staged documents, keeps the existing index, and records the abort.",
    request: z.object({}),
    response: z.object({ aborted: z.boolean(), count: z.number() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const staged = await db
        .select({ id: schema.documents.id })
        .from(schema.documents)
        .where(eq(schema.documents.staged, 1));
      await db.delete(schema.documents).where(eq(schema.documents.staged, 1));
      const current = await liveCount(ctx);
      await recordRejection(ctx, "再走査が中止されたため", staged.length, current);
      return { aborted: true, count: current };
    },
  }),

  upsertDocuments: defineAction({
    description:
      "Inserts or updates indexed documents by path; used by the incremental hash-based refresh for new or changed files only. Content may be plain text or base64 (e.g. passed via $file so the body never goes through model output).",
    request: z.object({ documents: z.array(documentInput).min(1).max(10) }),
    response: z.object({
      upserted: z.number(),
      inserted: z.number(),
      updated: z.number(),
      count: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const docs = decodeDocuments(args.documents);
      const duplicate = findDuplicatePath(docs.map((d) => d.path));
      if (duplicate !== null) {
        throw new Error(`path が重複しているため投入を受け付けない: ${duplicate}`);
      }
      let inserted = 0;
      let updated = 0;
      for (const doc of docs) {
        const existing = (
          await db
            .select()
            .from(schema.documents)
            .where(and(eq(schema.documents.path, doc.path), eq(schema.documents.staged, 0)))
            .limit(1)
        )[0];
        const hash = await resolveContentHash(doc);
        if (existing) {
          // 本文が空で、ハッシュが未指定か既存と一致する場合はメタデータのみの更新として
          // 保存済み本文とハッシュを保持する（誤って本文を消さないため）。
          const metadataOnly =
            doc.content === "" &&
            existing.content !== "" &&
            (doc.contentHash === "" || doc.contentHash === existing.contentHash);
          await db
            .update(schema.documents)
            .set({
              category: doc.category,
              title: doc.title,
              description: doc.description || existing.description,
              dateLabel: doc.dateLabel,
              content: metadataOnly ? existing.content : doc.content,
              contentHash: metadataOnly ? existing.contentHash : hash,
            })
            .where(eq(schema.documents.id, existing.id));
          updated++;
        } else {
          const orders = await db
            .select({ sortOrder: schema.documents.sortOrder })
            .from(schema.documents)
            .where(eq(schema.documents.staged, 0));
          const nextOrder = orders.reduce((m, r) => Math.max(m, r.sortOrder), -1) + 1;
          await db.insert(schema.documents).values({
            category: doc.category,
            title: doc.title,
            description: doc.description,
            path: doc.path,
            dateLabel: doc.dateLabel,
            content: doc.content,
            sortOrder: nextOrder,
            staged: 0,
            contentHash: hash,
          });
          inserted++;
        }
      }
      await resortLiveIndex(ctx);
      const now = new Date().toISOString();
      await db.batch([
        metaUpsert(ctx, "last_refreshed_at", now),
        metaUpsert(ctx, "last_checked_at", now),
        metaUpsert(ctx, "last_refresh_status", "ok"),
      ]);
      ctx.invalidateQueries();
      return { upserted: inserted + updated, inserted, updated, count: await liveCount(ctx) };
    },
  }),

  removeDocuments: defineAction({
    description:
      "Removes indexed documents by path (files deleted from disk); refuses when the removal would leave fewer than half of the current index, keeping the index untouched.",
    request: z.object({
      paths: z.array(z.string().trim().min(1).max(400)).min(1).max(100),
    }),
    response: z.object({
      removed: z.number(),
      count: z.number(),
      refused: z.boolean(),
      reason: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const current = await liveCount(ctx);
      const matched = await db
        .select({ id: schema.documents.id })
        .from(schema.documents)
        .where(and(eq(schema.documents.staged, 0), inArray(schema.documents.path, args.paths)));
      if (removalWouldBreachGuard(current, matched.length)) {
        const reason = `削除対象（${matched.length}件）が現在の索引件数（${current}件）の半分を超えるため`;
        await recordRejection(ctx, reason, current - matched.length, current);
        return { removed: 0, count: current, refused: true, reason };
      }
      if (matched.length > 0) {
        await db
          .delete(schema.documents)
          .where(and(eq(schema.documents.staged, 0), inArray(schema.documents.path, args.paths)));
        await resortLiveIndex(ctx);
        const now = new Date().toISOString();
        await db.batch([
          metaUpsert(ctx, "last_refreshed_at", now),
          metaUpsert(ctx, "last_checked_at", now),
          metaUpsert(ctx, "last_refresh_status", "ok"),
        ]);
        ctx.invalidateQueries();
      }
      return { removed: matched.length, count: await liveCount(ctx), refused: false, reason: "" };
    },
  }),

  markRefreshChecked: defineAction({
    description:
      "Records that an incremental refresh check finished: on success only the last-checked time is stored (index untouched when nothing changed); on abort the reason is recorded and the index is kept as is.",
    request: z.object({
      ok: z.boolean().default(true),
      reason: z.string().trim().max(300).default(""),
      scannedCount: z.number().int().min(0).optional(),
    }),
    response: z.object({ recorded: z.boolean(), ok: z.boolean(), count: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = new Date().toISOString();
      if (args.ok) {
        // 未確認の失敗（削除拒否など）が残っている間の ok:true は成功として
        // 記録しない。失敗として記録し、未確認分はここで確認済みにする。
        // 次回の正常な確認からは ok:true を受け付ける。
        const pending = await pendingRefreshFailure(ctx);
        if (pending) {
          await db.batch([
            metaUpsert(ctx, "last_checked_at", now),
            metaUpsert(ctx, "last_refresh_status", "rejected"),
            metaUpsert(ctx, "refresh_failure_pending", ""),
          ]);
          ctx.invalidateQueries();
          return { recorded: true, ok: false, count: await liveCount(ctx) };
        }
        await db.batch([
          metaUpsert(ctx, "last_checked_at", now),
          metaUpsert(ctx, "last_refresh_status", "ok"),
        ]);
        ctx.invalidateQueries();
        return { recorded: true, ok: true, count: await liveCount(ctx) };
      }
      const current = await liveCount(ctx);
      await recordRejection(
        ctx,
        args.reason || "再走査が中止されたため",
        args.scannedCount ?? 0,
        current,
      );
      // 失敗として明示的に記録されたので、未確認分は確認済みにする。
      await db.batch([
        metaUpsert(ctx, "last_checked_at", now),
        metaUpsert(ctx, "refresh_failure_pending", ""),
      ]);
      ctx.invalidateQueries();
      return { recorded: true, ok: false, count: await liveCount(ctx) };
    },
  }),

  requestRefresh: defineAction({
    description:
      "Asks the user's agent to incrementally sync this index with the workspace documents by comparing file hashes, reading only new or changed files.",
    request: z.object({}),
    response: z.object({ started: z.boolean() }),
    async handler(ctx) {
      const result = await ctx.agent.spawnTask(REFRESH_TASK, {
        expectsAction: "markRefreshChecked",
        dedupeKey: "dokiyumentomu-ci-refresh",
      });
      if (!result.ok) {
        const current = await liveCount(ctx);
        await recordRejection(ctx, "再走査の依頼を開始できなかったため", 0, current);
      }
      return { started: result.ok };
    },
  }),
} satisfies ActionsModule;

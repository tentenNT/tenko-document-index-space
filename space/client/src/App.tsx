import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";
import { Markdown } from "./markdown";

type Doc = ApiResponse<typeof api, "listDocuments">["documents"][number];

const CATEGORY_ORDER = [
  "日記",
  "AIと心の話",
  "心の整え方",
  "技術メモ",
  "目標ごとのドキュメント",
];

// トップへ固定表示する貴方待ち一覧。正本はMarkdownファイル側にあり、
// ここでは索引に取り込まれた写しを表示するだけ。
// サーバー側 domain.ts の WAITING_LIST_PATH と同じ値を保つこと。
const WAITING_LIST_PATH = "workspace/your_files/貴方待ち一覧.md";

type WaitingSummary = ApiResponse<typeof api, "listDocuments">["waitingSummary"];

function categoryRank(name: string): number {
  const i = CATEGORY_ORDER.indexOf(name);
  return i === -1 ? CATEGORY_ORDER.length : i;
}

function formatRefreshed(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("ja-JP", {
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(d);
}

function CopyPathButton({ doc }: { doc: Doc }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <>
      <button
        type="button"
        aria-label={`${doc.title}のパスをコピー`}
        className="shrink-0 rounded-md border border-[var(--border)] px-2 py-0.5 text-[11px] text-[var(--accent)]"
        onClick={() => {
          const done = (ok: boolean) => {
            setState(ok ? "copied" : "failed");
            window.setTimeout(() => setState("idle"), 2600);
          };
          if (!navigator.clipboard?.writeText) {
            done(false);
            return;
          }
          void navigator.clipboard.writeText(doc.path).then(
            () => done(true),
            () => done(false),
          );
        }}
      >
        {state === "copied" ? "コピーしたわ" : "パスをコピー"}
      </button>
      {state === "failed" && (
        <span role="status" className="text-[11px] text-[var(--verm)]">
          コピーできなかったわ。下のパスを長押しで選んでちょうだい。
        </span>
      )}
    </>
  );
}

function DocRow({
  doc,
  isNewest,
  onOpen,
}: {
  doc: Doc;
  isNewest: boolean;
  onOpen: (doc: Doc) => void;
}) {
  return (
    <li className="py-3.5 first:pt-1 last:pb-1">
      <div className="flex items-baseline gap-2">
        <button
          type="button"
          onClick={() => onOpen(doc)}
          aria-label={`${doc.title}を開く`}
          className="font-mincho text-left text-[17px] leading-snug font-semibold text-[var(--text)] underline decoration-[var(--accent)] decoration-1 underline-offset-4"
        >
          {doc.title}
        </button>
        {isNewest && (
          <span className="shrink-0 rounded-full bg-[var(--verm)] px-2 py-0.5 text-[11px] font-bold text-white">
            最新
          </span>
        )}
      </div>
      {doc.description && (
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">{doc.description}</p>
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
        {doc.dateLabel && (
          <span className="text-xs font-semibold tracking-wide text-[var(--verm)]">{doc.dateLabel}</span>
        )}
        <CopyPathButton doc={doc} />
      </div>
      <p className="mt-1 font-mono text-[11px] break-all text-[var(--dim)]">{doc.path}</p>
    </li>
  );
}

function WaitingCard({
  doc,
  summary,
  onOpen,
}: {
  doc: Doc | undefined;
  summary: WaitingSummary;
  onOpen: (doc: Doc) => void;
}) {
  return (
    <section aria-label="貴方待ち一覧" className="mt-4">
      <div className="rounded-2xl border border-[var(--accent)] bg-[var(--surface)] px-4 py-3.5">
        <div className="flex items-baseline gap-2">
          {doc ? (
            <button
              type="button"
              onClick={() => onOpen(doc)}
              aria-label="貴方待ち一覧を開く"
              className="font-mincho text-left text-[17px] leading-snug font-semibold text-[var(--text)] underline decoration-[var(--accent)] decoration-1 underline-offset-4"
            >
              貴方待ち一覧
            </button>
          ) : (
            <span className="font-mincho text-[17px] leading-snug font-semibold text-[var(--text)]">
              貴方待ち一覧
            </span>
          )}
          {summary && (
            <span className="shrink-0 rounded-full bg-[var(--verm)] px-2 py-0.5 text-[11px] font-bold text-white">
              全{summary.total}件
            </span>
          )}
        </div>
        {doc ? (
          <>
            {summary && summary.total > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {summary.sections
                  .filter((s) => s.count > 0)
                  .map((s) => (
                    <span
                      key={s.name}
                      className="rounded-full border border-[var(--border)] px-2.5 py-0.5 text-xs text-[var(--dim)]"
                    >
                      {s.name} {s.count}件
                    </span>
                  ))}
              </div>
            )}
            {summary && summary.total === 0 && (
              <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                今は待ちはないわ。身軽なものね。
              </p>
            )}
            {!summary && (
              <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                本文がまだ取り込まれていないから、件数は数えられないわ。「目次を更新」を押してみてちょうだい。
              </p>
            )}
            {doc.description && (
              <p className="mt-1.5 text-sm leading-relaxed text-[var(--dim)]">{doc.description}</p>
            )}
          </>
        ) : (
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            まだ目次に取り込まれていないわ。「目次を更新」を押すか、明朝の自動更新を待ってちょうだい。
          </p>
        )}
      </div>
    </section>
  );
}

function Reader({ doc, onBack }: { doc: Doc; onBack: () => void }) {
  const detail = useQuery({
    queryKey: ["document", doc.id],
    queryFn: () => api.getDocument({ id: doc.id }),
  });
  const content = detail.data?.document?.content ?? "";

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [doc.id]);

  return (
    <div>
      <button
        type="button"
        onClick={onBack}
        className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1 text-sm font-semibold text-[var(--accent)]"
      >
        ← 目次に戻る
      </button>

      <article className="mt-4 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-5 py-5">
        {detail.isPending ? (
          <p className="py-10 text-center text-sm text-[var(--dim)]">本文を開いているわ…</p>
        ) : detail.error ? (
          <p className="py-10 text-center text-sm text-[var(--verm)]">
            本文が読み込めなかったわ。目次に戻って開き直してみてちょうだい。
          </p>
        ) : content ? (
          <Markdown source={content} />
        ) : (
          <div className="py-6 text-center">
            <p className="font-mincho text-lg font-bold">{doc.title}</p>
            <p className="mx-auto mt-3 max-w-md text-sm leading-relaxed text-[var(--dim)]">
              本文はまだ取り込まれていないわ。目次の「目次を更新」を押すか、明朝の自動更新を待ってちょうだい。急ぐなら、ライブラリのドキュメント一覧か、System filesのフォルダ表示から直接開けるわ。
            </p>
          </div>
        )}
      </article>

      <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1.5 px-1">
        {doc.dateLabel && (
          <span className="text-xs font-semibold tracking-wide text-[var(--verm)]">{doc.dateLabel}</span>
        )}
        <span className="text-xs text-[var(--dim)]">{doc.category}</span>
        <CopyPathButton doc={doc} />
      </div>
      <p className="mt-1 px-1 font-mono text-[11px] break-all text-[var(--dim)]">{doc.path}</p>

      <button
        type="button"
        onClick={onBack}
        className="mt-6 w-full rounded-xl bg-[var(--accent)] py-3 text-base font-semibold text-[var(--on-accent)]"
      >
        ← 目次に戻る
      </button>
    </div>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string>("すべて");
  const [notice, setNotice] = useState("");
  const [openDoc, setOpenDoc] = useState<Doc | null>(null);

  const list = useQuery({ queryKey: ["documents"], queryFn: () => api.listDocuments({}) });
  const refresh = useMutation({
    mutationFn: () => api.requestRefresh({}),
    onSuccess: (r) =>
      setNotice(
        r.started
          ? "てんこに目次の更新を頼んだわ。少し待ってから開き直してちょうだい。"
          : "更新の依頼が届かなかったみたい。もう一度試してちょうだい。",
      ),
    onError: () => setNotice("更新の依頼に失敗したわ。時間をおいて試してちょうだい。"),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["documents"] }),
  });

  const documents = useMemo(() => list.data?.documents ?? [], [list.data]);
  // 貴方待ち一覧はトップ固定とし、話題一覧・絞り込み・検索からは外す。
  const waitingDoc = useMemo(
    () => documents.find((d) => d.path === WAITING_LIST_PATH),
    [documents],
  );
  const restDocuments = useMemo(
    () => documents.filter((d) => d.path !== WAITING_LIST_PATH),
    [documents],
  );
  const categories = useMemo(() => {
    const names = [...new Set(restDocuments.map((d) => d.category))];
    return names.sort((a, b) => categoryRank(a) - categoryRank(b) || a.localeCompare(b, "ja"));
  }, [restDocuments]);

  const newestId = useMemo(() => {
    let best: Doc | undefined;
    for (const d of restDocuments) {
      if (d.dateLabel && (!best || d.dateLabel > best.dateLabel)) best = d;
    }
    return best?.id;
  }, [restDocuments]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return restDocuments.filter((d) => {
      if (category !== "すべて" && d.category !== category) return false;
      if (!q) return true;
      return [d.title, d.description, d.category, d.path].some((s) => s.toLowerCase().includes(q));
    });
  }, [restDocuments, query, category]);

  const grouped = useMemo(
    () =>
      categories
        .map((name) => ({ name, docs: filtered.filter((d) => d.category === name) }))
        .filter((g) => g.docs.length > 0),
    [categories, filtered],
  );

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-2xl px-4 pb-10">
        {openDoc ? (
          <div className="pt-5">
            <Reader doc={openDoc} onBack={() => setOpenDoc(null)} />
          </div>
        ) : (
          <>
            <header className="pt-6 pb-4">
              <p className="text-sm leading-relaxed text-[var(--dim)]">
                てんこが作ったドキュメントの一覧よ。話題ごとに分けてあるから、題名をタップすればこの中で読めるわ。新しいものは毎朝取り込むの。
              </p>
              {/* 読み込み中・通信エラー時に未取り込みと誤表示しないよう、
                  一覧が取得できた場合にだけ出す。検索・絞り込み中も引っ込める。 */}
              {list.data && query.trim() === "" && category === "すべて" && (
                <WaitingCard
                  doc={waitingDoc}
                  summary={list.data.waitingSummary}
                  onOpen={setOpenDoc}
                />
              )}
              <div className="mt-4 flex items-center gap-2">
                <input
                  aria-label="ドキュメントを検索"
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="題名や話題で探す…"
                  className="min-w-0 flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 text-base outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  onClick={() => refresh.mutate()}
                  disabled={refresh.isPending}
                  className="shrink-0 rounded-xl bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                >
                  {refresh.isPending ? "依頼中…" : "目次を更新"}
                </button>
              </div>
              {notice && (
                <p role="status" className="mt-2.5 text-sm text-[var(--accent)]">
                  {notice}
                </p>
              )}
              <div className="mt-3.5 flex flex-wrap gap-1.5" role="group" aria-label="話題で絞り込む">
                {["すべて", ...categories].map((name) => (
                  <button
                    key={name}
                    type="button"
                    aria-pressed={category === name}
                    onClick={() => setCategory(name)}
                    className={
                      category === name
                        ? "rounded-full bg-[var(--accent)] px-3 py-1 text-sm font-semibold text-[var(--on-accent)]"
                        : "rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1 text-sm text-[var(--dim)]"
                    }
                  >
                    {name}
                  </button>
                ))}
              </div>
            </header>

            {list.isPending && <p className="py-10 text-center text-sm text-[var(--dim)]">目次を開いているわ…</p>}
            {list.error && (
              <p className="py-10 text-center text-sm text-[var(--verm)]">
                目次が読み込めなかったわ。開き直してみてちょうだい。
              </p>
            )}
            {list.data && documents.length === 0 && (
              <div className="py-10 text-center">
                <p className="text-sm text-[var(--dim)]">まだ目次に何も載っていないわ。</p>
                <button
                  type="button"
                  onClick={() => refresh.mutate()}
                  disabled={refresh.isPending}
                  className="mt-3 rounded-xl bg-[var(--accent)] px-4 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                >
                  ドキュメントを取り込む
                </button>
              </div>
            )}
            {list.data && documents.length > 0 && grouped.length === 0 && (
              <p className="py-10 text-center text-sm text-[var(--dim)]">
                「{query}」に合うものは見つからなかったわ。
              </p>
            )}

            {grouped.map((group) => (
              <section key={group.name} className="mt-7 first:mt-2">
                <h2 className="font-mincho flex items-baseline gap-2.5 text-xl font-bold">
                  {group.name}
                  <span className="text-xs font-normal text-[var(--dim)]">{group.docs.length}件</span>
                </h2>
                <div className="mt-2.5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2">
                  <ul className="divide-y divide-[var(--border)]">
                    {group.docs.map((doc) => (
                      <DocRow key={doc.id} doc={doc} isNewest={doc.id === newestId} onOpen={setOpenDoc} />
                    ))}
                  </ul>
                </div>
              </section>
            ))}

            {(list.data?.lastRefreshedAt || list.data?.lastCheckedAt) && (
              <footer className="mt-8 text-center text-xs leading-relaxed text-[var(--dim)]">
                {list.data.lastRefreshedAt && <>最終更新 {formatRefreshed(list.data.lastRefreshedAt)} ・ </>}
                全{documents.length}件
                {list.data.lastCheckedAt && <> ・ 最終確認 {formatRefreshed(list.data.lastCheckedAt)}</>}
                <br />
                元のファイルはライブラリのドキュメント一覧や、System filesのフォルダ表示からも開けるわ。
              </footer>
            )}
          </>
        )}
      </main>
    </div>
  );
}

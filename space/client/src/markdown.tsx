import type { ReactNode } from "react";

// Small inert Markdown renderer for the user's own documents.
// Everything renders as React text nodes; raw HTML in the source stays text.
// Only http(s) links become anchors — sandbox:// and other schemes render
// as plain text because they do not navigate from inside a space.

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const pattern =
    /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\n]+\*)|(\[[^\]]+\]\([^)\s]+\))/g;
  const nodes: ReactNode[] = [];
  let last = 0;
  let i = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) nodes.push(text.slice(last, start));
    const token = match[0];
    const key = `${keyPrefix}-${i++}`;
    if (token.startsWith("`")) {
      nodes.push(
        <code
          key={key}
          className="rounded bg-[var(--bg)] px-1 py-0.5 font-mono text-[0.85em] break-all"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**")) {
      nodes.push(<strong key={key}>{renderInline(token.slice(2, -2), key)}</strong>);
    } else if (token.startsWith("*")) {
      nodes.push(<em key={key}>{renderInline(token.slice(1, -1), key)}</em>);
    } else {
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
      const label = link?.[1] ?? token;
      const url = link?.[2] ?? "";
      if (/^https?:\/\//.test(url)) {
        nodes.push(
          <a
            key={key}
            href={url}
            target="_blank"
            rel="noreferrer"
            className="text-[var(--accent)] underline underline-offset-2"
          >
            {label}
          </a>,
        );
      } else {
        nodes.push(<span key={key}>{label}</span>);
      }
    }
    last = start + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

export function Markdown({ source }: { source: string }) {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  const nextKey = () => `b${key++}`;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    if (/^```/.test(line.trim())) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test((lines[i] ?? "").trim())) {
        buf.push(lines[i] ?? "");
        i++;
      }
      i++; // closing fence
      blocks.push(
        <pre
          key={nextKey()}
          className="my-3 overflow-x-auto rounded-xl bg-[var(--bg)] p-3 font-mono text-[13px] leading-relaxed whitespace-pre-wrap break-all"
        >
          {buf.join("\n")}
        </pre>,
      );
      continue;
    }

    // Heading
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = (heading[1] ?? "#").length;
      const text = heading[2] ?? "";
      const k = nextKey();
      if (level === 1) {
        blocks.push(
          <h1 key={k} className="font-mincho mt-2 mb-3 text-[22px] leading-snug font-bold">
            {renderInline(text, k)}
          </h1>,
        );
      } else if (level === 2) {
        blocks.push(
          <h2 key={k} className="font-mincho mt-6 mb-2 text-lg font-bold">
            {renderInline(text, k)}
          </h2>,
        );
      } else {
        blocks.push(
          <h3 key={k} className="mt-5 mb-1.5 text-base font-bold">
            {renderInline(text, k)}
          </h3>,
        );
      }
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(<hr key={nextKey()} className="my-5 border-[var(--border)]" />);
      i++;
      continue;
    }

    // Table: header row followed by a separator row
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1] ?? "") &&
      (lines[i + 1] ?? "").includes("-")
    ) {
      const header = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim()) {
        rows.push(splitTableRow(lines[i] ?? ""));
        i++;
      }
      const k = nextKey();
      blocks.push(
        <div key={k} className="my-3 overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr>
                {header.map((cell, ci) => (
                  <th
                    key={ci}
                    className="border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 text-left font-semibold"
                  >
                    {renderInline(cell, `${k}-h${ci}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {header.map((_, ci) => (
                    <td key={ci} className="border border-[var(--border)] px-2.5 py-1.5 align-top">
                      {renderInline(row[ci] ?? "", `${k}-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (/^\s*>/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i] ?? "")) {
        buf.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
        i++;
      }
      const k = nextKey();
      blocks.push(
        <blockquote
          key={k}
          className="my-3 border-l-2 border-[var(--accent)] pl-3 text-[var(--dim)]"
        >
          {buf.map((l, li) => (
            <p key={li} className="my-1 leading-relaxed">
              {renderInline(l, `${k}-${li}`)}
            </p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Lists (flat; indentation becomes a slight inset)
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items: { text: string; depth: number }[] = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i] ?? "")) {
        const raw = lines[i] ?? "";
        const indent = raw.length - raw.trimStart().length;
        items.push({
          text: raw.replace(/^\s*([-*+]|\d+[.)])\s+/, ""),
          depth: Math.min(2, Math.floor(indent / 2)),
        });
        i++;
      }
      const k = nextKey();
      const ListTag = ordered ? "ol" : "ul";
      blocks.push(
        <ListTag
          key={k}
          className={`my-2 space-y-1.5 pl-5 ${ordered ? "list-decimal" : "list-disc"}`}
        >
          {items.map((item, ii) => (
            <li
              key={ii}
              className="leading-relaxed"
              style={item.depth ? { marginLeft: `${item.depth * 1.1}rem` } : undefined}
            >
              {renderInline(item.text, `${k}-${ii}`)}
            </li>
          ))}
        </ListTag>,
      );
      continue;
    }

    // Paragraph: gather until a blank line or another block starts
    const buf: string[] = [line.trim()];
    i++;
    while (i < lines.length) {
      const next = lines[i] ?? "";
      if (
        !next.trim() ||
        /^#{1,6}\s+/.test(next) ||
        /^```/.test(next.trim()) ||
        /^\s*>/.test(next) ||
        /^\s*([-*+]|\d+[.)])\s+/.test(next) ||
        /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(next)
      ) {
        break;
      }
      buf.push(next.trim());
      i++;
    }
    const k = nextKey();
    blocks.push(
      <p key={k} className="my-2.5 leading-[1.85]">
        {buf.map((l, li) => (
          <span key={li}>
            {li > 0 && <br />}
            {renderInline(l, `${k}-${li}`)}
          </span>
        ))}
      </p>,
    );
  }

  return <div className="text-[15.5px]">{blocks}</div>;
}

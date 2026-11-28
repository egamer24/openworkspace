import type { ReactNode } from "react";

/**
 * A changelog section's Markdown, as React elements: headings, bullet lists
 * and paragraphs, with `code`, **bold** and https links inline.
 */
export function ReleaseNotes({ markdown }: { markdown: string }) {
  const blocks: ReactNode[] = [];
  let items: string[] = [];

  const flushList = () => {
    if (!items.length) return;
    blocks.push(
      <ul key={blocks.length} className="list-disc space-y-1 pl-5">
        {items.map((item, index) => (
          <li key={index}>{inline(item)}</li>
        ))}
      </ul>
    );
    items = [];
  };

  for (const line of markdown.split(/\r?\n/u)) {
    const item = /^\s*[-*]\s+(.*)$/u.exec(line);
    const heading = /^#{1,6}\s+(.*)$/u.exec(line);

    if (item) {
      items.push(item[1] ?? "");
    } else if (items.length && /^\s+\S/u.test(line)) {
      // A list item's wrapped line.
      items[items.length - 1] += ` ${line.trim()}`;
    } else {
      flushList();

      if (heading) {
        blocks.push(
          <h4
            key={blocks.length}
            className="text-muted-foreground pt-1 text-xs font-semibold tracking-wide uppercase"
          >
            {inline(heading[1] ?? "")}
          </h4>
        );
      } else if (line.trim()) {
        blocks.push(<p key={blocks.length}>{inline(line.trim())}</p>);
      }
    }
  }

  flushList();

  return <div className="space-y-2 text-sm leading-6">{blocks}</div>;
}

/** `code`, **bold** and [text](https://…) in a line of Markdown. */
function inline(text: string) {
  return text
    .split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)\s]+\))/u)
    .map((part, index) => {
      if (/^`[^`]+`$/u.test(part)) {
        return (
          <code
            key={index}
            className="bg-muted rounded px-1 py-0.5 font-mono text-xs"
          >
            {part.slice(1, -1)}
          </code>
        );
      }

      if (/^\*\*[^*]+\*\*$/u.test(part)) {
        return <strong key={index}>{part.slice(2, -2)}</strong>;
      }

      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/u.exec(part);

      if (link?.[2]?.startsWith("https://")) {
        return (
          <a
            key={index}
            href={link[2]}
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-3"
          >
            {link[1]}
          </a>
        );
      }

      return link ? link[1] : part;
    });
}

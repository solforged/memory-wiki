// How a recall message draws: a quiet folded row, like omp's own tool rows,
// naming the recalled entries; opened, each entry's title (a link to its file
// for the default space, which the Tern plugin opens as an entry block), its
// trust and its description. Nodes are built with `jsx` calls rather than a
// `.tsx` pragma: omp resolves `@oh-my-pi/pi-tui` for explicit imports only.
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";

export type RecallEntry = {
  id: string;
  title: string;
  type: string;
  tier: string;
  status: string;
  stale: boolean | string;
  description: string;
  path: string;
  area: string;
};

type Span = { t: string; s?: string; href?: string };

function marks(entry: RecallEntry): string {
  const parts = [entry.type, entry.tier];
  if (entry.status === "draft") parts.push("draft");
  if (entry.stale) parts.push("stale");
  return parts.join(" · ");
}

function entryText(entry: RecallEntry) {
  const spans: Span[] = [
    entry.area === "default"
      ? { t: entry.title, s: "strong", href: entry.path }
      : { t: entry.title, s: "strong" },
    { t: `  ${marks(entry)}`, s: entry.status === "draft" || entry.stale ? "warning" : "muted" },
  ];
  if (entry.description) spans.push({ t: `\n${entry.description}`, s: "muted" });
  return jsx("text", { spans });
}

export function renderRecall(entries: RecallEntry[], expanded: boolean) {
  return jsx("tool", {
    name: "read",
    title: "Recall",
    target: entries.map((entry) => entry.title).join(", "),
    status: "done",
    frame: "inline",
    collapsible: true,
    collapsed: !expanded,
    children: entries.map(entryText),
  });
}

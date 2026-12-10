// Parser for the text of the Tagged component (components/i18n-tagged.tsx). Pure: no React, never throws.
//
// The text holds two kinds of marker, written by the localization build:
//   {n}      the n-th arg
//   <n>…</n> the n-th tag, around whatever is between the markers (tags may nest)
// n is a plain decimal index (no sign, no leading zero). Anything else, such as {x}, <b> or {01}, is ordinary text.
//
// A translation can break the tags (unclosed, stray, crossed). The build refuses such a translation, but a page must
// never crash on one, so the policy here is all or nothing: if the tag markers do not nest properly, none of them is
// a tag and they all stay as text. Arg markers are always args.

export type TaggedNode =
  | string
  | { type: "arg"; index: number }
  | { type: "tag"; index: number; children: TaggedNode[] };

type Token =
  | { kind: "text"; text: string }
  | { kind: "arg"; index: number }
  | { kind: "open" | "close"; index: number; text: string };

const MARKER = /\{(0|[1-9]\d*)\}|<(\/?)(0|[1-9]\d*)>/g;

export function parseTagged(text: string): TaggedNode[] {
  const tokens = tokenize(text);
  const nest = nests(tokens);
  const root: TaggedNode[] = [];
  const open: { index: number; children: TaggedNode[] }[] = [];
  const into = () => open[open.length - 1]?.children ?? root;

  for (const token of tokens) {
    if (token.kind === "arg") append(into(), { type: "arg", index: token.index });
    else if (token.kind === "text" || !nest) append(into(), token.text);
    else if (token.kind === "open") open.push({ index: token.index, children: [] });
    else {
      const frame = open.pop();
      if (frame) append(into(), { type: "tag", index: frame.index, children: frame.children });
    }
  }
  return root;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let from = 0;
  for (const m of text.matchAll(MARKER)) {
    const index = Number(m[1] ?? m[3]);
    if (!Number.isSafeInteger(index)) continue; // too big to be an index: leave it in the text
    if (m.index > from) tokens.push({ kind: "text", text: text.slice(from, m.index) });
    from = m.index + m[0].length;
    if (m[1] !== undefined) tokens.push({ kind: "arg", index });
    else tokens.push({ kind: m[2] ? "close" : "open", index, text: m[0] });
  }
  if (from < text.length) tokens.push({ kind: "text", text: text.slice(from) });
  return tokens;
}

/** Whether every close marker matches the innermost open one and none is left open. */
function nests(tokens: Token[]): boolean {
  const open: number[] = [];
  for (const token of tokens) {
    if (token.kind === "open") open.push(token.index);
    else if (token.kind === "close" && open.pop() !== token.index) return false;
  }
  return open.length === 0;
}

/** Add a node to a list; text next to text becomes one node, and empty text is dropped. */
function append(list: TaggedNode[], node: TaggedNode) {
  if (typeof node !== "string") {
    list.push(node);
    return;
  }
  if (node === "") return;
  const last = list[list.length - 1];
  if (typeof last === "string") list[list.length - 1] = last + node;
  else list.push(node);
}

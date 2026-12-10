import { Fragment, type ReactElement, type ReactNode } from "react";

import { parseTagged, type TaggedNode } from "@/lib/i18n/parse-tagged";

// Renders one translated sentence that holds args and inline tags. For a Chinese sentence such as `共 <b>{n}</b> 条`
// the localization build writes this component with props like
//
//   text: "<0>{0}</0> items"   args: [n]   tags: [(__c) => <b>{__c}</b>]
//
// `text` has {i} where args[i] goes and <j>…</j> around what tags[j] wraps; the translation may reorder them freely.
// An index with no arg or tag is shown as its marker text instead of crashing the page (see parse-tagged.ts for
// broken tags). The text itself is never HTML. No hooks, no "use client": it renders wherever it is imported, and the
// tag functions are called in that same place, so server components can pass them.

type Tag = (children: ReactNode) => ReactElement;

export function Tagged({ text, args, tags }: { text: string; args: ReactNode[]; tags: Tag[] }) {
  return <>{renderNodes(parseTagged(text), args, tags)}</>;
}

function renderNodes(nodes: TaggedNode[], args: ReactNode[], tags: Tag[]): ReactNode[] {
  // biome-ignore lint/suspicious/noArrayIndexKey: the nodes come from one parse of a string and are never reordered
  return nodes.map((node, i) => <Fragment key={i}>{renderNode(node, args, tags)}</Fragment>);
}

function renderNode(node: TaggedNode, args: ReactNode[], tags: Tag[]): ReactNode {
  if (typeof node === "string") return node;
  if (node.type === "arg") return node.index < args.length ? args[node.index] : `{${node.index}}`;
  const children = renderNodes(node.children, args, tags);
  if (node.index < tags.length) return tags[node.index](children);
  return (
    <>
      {`<${node.index}>`}
      {children}
      {`</${node.index}>`}
    </>
  );
}

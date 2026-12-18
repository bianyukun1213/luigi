import type { DefaultTreeAdapterTypes } from 'parse5';

/** A parsed HTML tree: a parse5 document or document fragment. */
export interface HtmlElementTree {
  readonly childNodes: readonly DefaultTreeAdapterTypes.ChildNode[];
}

/**
 * Visit every real element in a parsed HTML tree in pre-order.
 *
 * The traversal is iterative, so deeply nested markup cannot exhaust the call
 * stack. Returning `false` from `visit` skips that element's subtree. Only
 * `childNodes` are walked, so inert `<template>` contents (which parse5 keeps
 * in a separate fragment) are never visited.
 */
export function walkHtmlElements(
  tree: HtmlElementTree,
  visit: (element: DefaultTreeAdapterTypes.Element) => boolean | void,
): void {
  const pending: DefaultTreeAdapterTypes.ChildNode[] = [];
  pushChildren(pending, tree.childNodes);
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === undefined || !isElement(node)) continue;
    if (visit(node) === false) continue;
    pushChildren(pending, node.childNodes);
  }
}

function pushChildren(
  pending: DefaultTreeAdapterTypes.ChildNode[],
  children: readonly DefaultTreeAdapterTypes.ChildNode[],
): void {
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];
    if (child !== undefined) pending.push(child);
  }
}

function isElement(
  node: DefaultTreeAdapterTypes.ChildNode,
): node is DefaultTreeAdapterTypes.Element {
  return 'tagName' in node;
}

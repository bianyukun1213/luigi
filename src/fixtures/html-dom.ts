import { parse } from 'parse5';

interface TreeNode {
  tagName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: TreeNode[];
}

/**
 * Whether the parsed document has an element carrying this class.
 *
 * Source pages carry their inline stylesheet in the same document, so raw
 * substring checks for a class name would also match a CSS selector. Parsing
 * answers the question about the markup a reader or microformats parser sees.
 */
export function hasElementWithClass(html: string, className: string): boolean {
  let found = false;
  const visit = (node: TreeNode): void => {
    if (found) return;
    const classes =
      node.attrs
        ?.find((attribute) => attribute.name === 'class')
        ?.value.split(/\s+/)
        .filter((name) => name !== '') ?? [];
    if (classes.includes(className)) {
      found = true;
      return;
    }
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(parse(html) as unknown as TreeNode);
  return found;
}

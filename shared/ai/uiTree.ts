import type { InkUiDocument, UiNode } from './uiDocument.js';

/** Pure tree traversal helpers for InkUiDocument (zero Zod/validator runtime cost). */
export function collectUiNodes(doc: InkUiDocument | null | undefined): UiNode[] {
  if (!doc?.root) return [];
  const out: UiNode[] = [];
  const walk = (node: UiNode): void => {
    out.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(doc.root);
  return out;
}

export function findUiNode(doc: InkUiDocument | null | undefined, nodeId: string): UiNode | null {
  return collectUiNodes(doc).find((node) => node.id === nodeId) ?? null;
}

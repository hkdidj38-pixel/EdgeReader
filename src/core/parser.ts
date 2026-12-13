/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Single cheerio/slim parse producing a shared DOM and derived outputs.
 *
 * Resource bounds are enforced with an ITERATIVE (explicit-stack) tree walk
 * immediately after parsing, before any recursive consumer (markdown walker,
 * readability text streaming, cheerio serialization) touches the DOM. Deeply
 * nested markup therefore fails with a structured RESOURCE_LIMIT_EXCEEDED
 * instead of a RangeError from unbounded recursion. The walk itself never
 * recurses, so measuring an over-deep tree is O(elements) with O(1) call
 * stack (the explicit stack is capped by the element bound).
 */
import * as cheerio from "cheerio/slim";

export interface ParsedDom {
  root: cheerio.CheerioAPI;
  elementCount: number;
  /** Maximum element nesting depth measured by the iterative walk. */
  maxDepth: number;
}

export const MAX_ELEMENTS = 20_000;
/**
 * Bound on element nesting depth. Legitimate documents nest far shallower;
 * past a few hundred levels the recursive markdown/readability/serialization
 * consumers approach stack limits,
 * so over-deep input is a resource-limit failure, never a crash.
 */
export const MAX_DEPTH = 256;

interface DomNodeLike {
  type: string;
  children?: DomNodeLike[];
}

/** Iteratively measure element count and max depth; stop early past bounds. */
export function measureDom(
  root: DomNodeLike,
): { elementCount: number; maxDepth: number } | { error: { code: string } } {
  let elementCount = 0;
  let maxDepth = 0;
  const stack: Array<{ node: DomNodeLike; depth: number }> = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) break;
    const { node, depth } = frame;
    if (node.type === "tag" || node.type === "script" || node.type === "style") {
      elementCount++;
      if (elementCount > MAX_ELEMENTS) return { error: { code: "RESOURCE_LIMIT_EXCEEDED" } };
      if (depth > maxDepth) maxDepth = depth;
      if (depth > MAX_DEPTH) return { error: { code: "RESOURCE_LIMIT_EXCEEDED" } };
    }
    const children = node.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children.at(i);
      if (child !== undefined) stack.push({ node: child, depth: depth + 1 });
    }
  }
  return { elementCount, maxDepth };
}

export function parseHtml(html: string): ParsedDom | { error: { code: string } } {
  let $: cheerio.CheerioAPI;
  try {
    $ = cheerio.load(html);
  } catch (err) {
    // Backstop only: the iterative measurement below is the primary bound
    // (parsing itself is implemented iteratively by htmlparser2). A parser
    // stack failure on pathological input is a resource-limit outcome.
    if (err instanceof RangeError) return { error: { code: "RESOURCE_LIMIT_EXCEEDED" } };
    throw err;
  }
  const rootNode = $.root()[0] as unknown as DomNodeLike | undefined;
  if (!rootNode) return { root: $, elementCount: 0, maxDepth: 0 };
  const measured = measureDom(rootNode);
  if ("error" in measured) return measured;
  return { root: $, elementCount: measured.elementCount, maxDepth: measured.maxDepth };
}

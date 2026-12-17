/**
 * SPDX-License-Identifier: Elastic-2.0
 * Copyright (c) 2026 yuvraj Singh (hkdidj38-pixel). All rights reserved.
 * Responsibility: Deterministic HTML → Markdown walker with escaping. Never emits raw
 * HTML, never executes scripts, strips unsafe link schemes, and enforces an output byte
 * cap with explicit truncation reporting. Identical input yields identical output.
 */

import type { CheerioAPI } from "cheerio/slim";

export const MAX_MARKDOWN_BYTES = 500 * 1024;

interface DomNode {
  type: string;
  name?: string;
  data?: string;
  children?: DomNode[];
  attribs?: Record<string, string>;
}

export interface MarkdownResult {
  markdown: string;
  truncated: boolean;
}

const BLOCK_CONTAINERS = new Set([
  "div",
  "section",
  "article",
  "main",
  "header",
  "footer",
  "aside",
  "nav",
  "figure",
  "figcaption",
  "details",
  "summary",
  "address",
  "dl",
  "dt",
  "dd",
  "fieldset",
]);

function asNode(el: unknown): DomNode {
  return el as DomNode;
}

function attr(node: DomNode, name: string): string | undefined {
  return node.attribs?.[name];
}

const ESCAPE_MAP: Record<string, string> = {
  "\\": "\\\\",
  "`": "\\`",
  "*": "\\*",
  _: "\\_",
  "[": "\\[",
  "]": "\\]",
  "<": "\\<",
  ">": "\\>",
  "|": "\\|",
};

function escapeText(s: string): string {
  // Single-pass equivalent of the previous nine chained replaces (each source
  // char mapped once; introduced backslashes are never re-processed).
  return s.replace(/[\\`*_[\]<>|]/g, (ch) => ESCAPE_MAP[ch] as string);
}

function escapeBlockStart(s: string): string {
  // Prevent a paragraph from being parsed as a heading / list / quote.
  if (/^[#>\-*+]/.test(s)) return `\\${s}`;
  if (/^\d+\./.test(s)) return `\\${s}`;
  return s;
}

function safeUrl(raw: string | undefined, base: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  try {
    const u = new URL(trimmed, base);
    if (u.protocol === "http:" || u.protocol === "https:") return u.toString();
    return null;
  } catch {
    return null;
  }
}

function collapse(s: string): string {
  return s.replace(/\s+/g, " ");
}

function renderChildrenInline(node: DomNode, base: string): string {
  let out = "";
  for (const child of node.children ?? []) out += renderInline(child, base);
  return out;
}

// Choose a delimiter longer than any run in untrusted code. Backslashes
// remain literal inside Markdown code spans.
function backtickFence(text: string, minimum: number): string {
  let longest = 0;
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  return "`".repeat(Math.max(minimum, longest + 1));
}

function linkDestination(url: string): string {
  return url.replace(/[()\\<>]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function renderInline(node: DomNode, base: string): string {
  if (node.type === "text") return escapeText(collapse(node.data ?? ""));
  if (node.type !== "tag" && node.type !== "script" && node.type !== "style") {
    // comment / cdata: ignore
    if (node.type === "comment") return "";
    return renderChildrenInline(node, base);
  }
  const name = (node.name ?? "").toLowerCase();
  switch (name) {
    case "script":
    case "style":
    case "noscript":
      return "";
    case "br":
      return "  \n";
    case "strong":
    case "b": {
      const inner = renderChildrenInline(node, base).trim();
      return inner ? `**${inner}**` : "";
    }
    case "em":
    case "i": {
      const inner = renderChildrenInline(node, base).trim();
      return inner ? `*${inner}*` : "";
    }
    case "del":
    case "s":
    case "strike": {
      const inner = renderChildrenInline(node, base).trim();
      return inner ? `~~${inner}~~` : "";
    }
    case "code": {
      const inner = (node.children ?? [])
        .filter((c) => c.type === "text")
        .map((c) => c.data ?? "")
        .join("");
      const fence = backtickFence(inner, 1);
      const pad = /^(`| )|(`| )$/.test(inner) && /[^ ]/.test(inner) ? " " : "";
      return `${fence}${pad}${inner}${pad}${fence}`;
    }
    case "a": {
      const href = safeUrl(attr(node, "href"), base);
      const inner = renderChildrenInline(node, base).trim();
      if (!href) return inner;
      return `[${inner || escapeText(href)}](${linkDestination(href)})`;
    }
    case "img": {
      const src = safeUrl(attr(node, "src"), base);
      const alt = escapeText(collapse(attr(node, "alt") ?? "").trim());
      if (!src) return alt ? `[image: ${alt}]` : "";
      return `![${alt}](${linkDestination(src)})`;
    }
    default:
      return renderChildrenInline(node, base);
  }
}

function rawText(node: DomNode): string {
  if (node.type === "text") return node.data ?? "";
  let out = "";
  for (const child of node.children ?? []) out += rawText(child);
  return out;
}

function renderList(node: DomNode, base: string, depth: number, ordered: boolean): string {
  const lines: string[] = [];
  let index = 1;
  const children = node.children ?? [];
  for (const child of children) {
    if (child.type !== "tag" || (child.name ?? "").toLowerCase() !== "li") continue;
    const indent = "  ".repeat(depth);
    const marker = ordered ? `${index}.` : "-";
    index++;
    // Inline content of the li (excluding nested lists).
    let inline = "";
    const nested: DomNode[] = [];
    for (const sub of child.children ?? []) {
      if (sub.type === "tag" && ["ul", "ol"].includes((sub.name ?? "").toLowerCase())) {
        nested.push(sub);
      } else if (sub.type === "tag" && (sub.name ?? "").toLowerCase() === "p") {
        inline += ` ${renderChildrenInline(sub, base).trim()}`;
      } else {
        inline += ` ${renderInline(sub, base).trim()}`;
      }
    }
    inline = inline.replace(/\s+/g, " ").trim();
    lines.push(`${indent}${marker} ${inline}`.trimEnd());
    for (const n of nested) {
      const nestedOrdered = (n.name ?? "").toLowerCase() === "ol";
      lines.push(renderList(n, base, depth + 1, nestedOrdered));
    }
  }
  return lines.join("\n");
}

function renderTable(node: DomNode, base: string): string {
  const rows: string[][] = [];
  const collect = (n: DomNode): void => {
    for (const child of n.children ?? []) {
      if (child.type !== "tag") continue;
      const name = (child.name ?? "").toLowerCase();
      if (name === "tr") {
        const cells: string[] = [];
        for (const cell of child.children ?? []) {
          if (cell.type !== "tag") continue;
          const cn = (cell.name ?? "").toLowerCase();
          if (cn === "th" || cn === "td") cells.push(renderChildrenInline(cell, base).trim());
        }
        rows.push(cells);
      } else if (["thead", "tbody", "tfoot"].includes(name)) {
        collect(child);
      }
    }
  };
  collect(node);
  if (rows.length === 0) return "";
  const cols = Math.max(...rows.map((r) => r.length));
  const norm = rows.map((r) => [...r, ...Array(cols - r.length).fill("")]);
  const header = norm[0] ?? [];
  const body = norm.slice(1);
  const out: string[] = [];
  out.push(`| ${header.join(" | ")} |`);
  out.push(`| ${header.map(() => "---").join(" | ")} |`);
  for (const r of body) out.push(`| ${r.join(" | ")} |`);
  return out.join("\n");
}

function renderBlock(node: DomNode, base: string): string {
  if (node.type === "text") return escapeBlockStart(escapeText(collapse(node.data ?? "")));
  if (node.type === "comment") return "";
  if (node.type !== "tag") return renderChildrenBlocks(node, base);
  const name = (node.name ?? "").toLowerCase();
  switch (name) {
    case "script":
    case "style":
    case "noscript":
    case "template":
    case "svg":
      return "";
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6": {
      const level = Number(name[1]);
      const text = renderChildrenInline(node, base).trim();
      return text ? `${"#".repeat(level)} ${text}` : "";
    }
    case "p": {
      const text = renderChildrenInline(node, base).trim();
      return text ? escapeBlockStart(text) : "";
    }
    case "ul":
      return renderList(node, base, 0, false);
    case "ol":
      return renderList(node, base, 0, true);
    case "pre": {
      const code = rawText(node).replace(/\n$/, "");
      const cls = attr(node, "class") ?? "";
      const langMatch = /language-([a-z0-9]+)/i.exec(cls);
      const lang = langMatch?.[1] ? langMatch[1] : "";
      const fence = backtickFence(code, 3);
      return `${fence}${lang}\n${code}\n${fence}`;
    }
    case "blockquote": {
      const inner = renderChildrenBlocks(node, base);
      return inner
        .split("\n")
        .map((l) => (l === "" ? ">" : `> ${l}`))
        .join("\n");
    }
    case "table":
      return renderTable(node, base);
    case "hr":
      return "---";
    case "br":
      return "";
    default:
      if (BLOCK_CONTAINERS.has(name)) return renderChildrenBlocks(node, base);
      return renderChildrenBlocks(node, base);
  }
}

function renderChildrenBlocks(node: DomNode, base: string): string {
  const blocks: string[] = [];
  for (const child of node.children ?? []) {
    const rendered = renderBlock(child, base);
    if (rendered !== "") blocks.push(rendered);
  }
  return blocks.join("\n\n");
}

function stripTrailingWhitespace(markdown: string): string {
  // Equivalent to trimming spaces/tabs at each line end, without allocating a
  // line array and rejoined copy of a potentially multi-MB string.
  return markdown.replace(/[ \t]+$/gm, "");
}

/** UTF-8 byte length by code point (lone surrogates count 3, matching TextEncoder). */
function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) as number;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function normalize(markdown: string): string {
  return stripTrailingWhitespace(markdown)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function toMarkdown(_$: CheerioAPI, content: unknown, sourceUrl: string): MarkdownResult {
  const node = asNode(content);
  const full = normalize(renderChildrenBlocks(node, sourceUrl));
  if (utf8ByteLength(full) <= MAX_MARKDOWN_BYTES) return { markdown: full, truncated: false };
  // Truncate on a code-point boundary using arithmetic byte counts (no
  // per-character TextEncoder allocations on multi-MB inputs).
  let out = "";
  let count = 0;
  for (const ch of full) {
    const cp = ch.codePointAt(0) as number;
    const b = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (count + b > MAX_MARKDOWN_BYTES) break;
    count += b;
    out += ch;
  }
  return { markdown: out, truncated: true };
}

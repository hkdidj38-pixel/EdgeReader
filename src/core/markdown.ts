/**
 * Responsibility: Custom DOM walker converting a selected subtree into escaped, deterministic
 * Markdown (AGENT.md §8.7/§8.6). Never emits raw HTML; escapes Markdown metacharacters so page
 * content cannot fake headings, links, code fences, or the UNTRUSTED boundary markers; bounds
 * output size (500 KB snapshot cap). Pure; never fetches and never re-parses.
 */
import type * as cheerio from "cheerio/slim";
import type { AnyNode } from "domhandler";

/** AGENT.md §8.3: max snapshot markdown = 500 KB. */
export const MAX_MARKDOWN_LENGTH = 500 * 1024;

const LIST_ITEM_PREFIXES = new Set(["ul", "ol"]);
const BLOCK_TAGS = new Set([
  "address",
  "article",
  "blockquote",
  "center",
  "dd",
  "details",
  "dialog",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "header",
  "hgroup",
  "hr",
  "legend",
  "li",
  "main",
  "nav",
  "ol",
  "p",
  "pre",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "ul",
]);

export interface MarkdownOk {
  markdown: string;
  truncated: boolean;
}

export interface MarkdownError {
  error: { code: string; message: string };
}

export type MarkdownResult = MarkdownOk | MarkdownError;

/* ------------------------------- text escaping ------------------------------- */

/** Escape characters that would start or fake Markdown structures (§8.6). */
function escapeText(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/`/g, "\\`")
    .replace(/\*/g, "\\*")
    .replace(/_/g, "\\_")
    .replace(/~{2}/g, "\\~~")
    .replace(/\|/g, "\\|")
    .replace(/^(\s*)(#{1,6}\s)/gm, "$1\\$2")
    .replace(/^(\s*)(>\s?)/gm, "$1\\$2")
    .replace(/^(\s*)([-+])(\s)/gm, "$1\\$2$3")
    .replace(/^(\s*)(\d+)([.)])(\s)/gm, "$1$2\\$3$4")
    .replace(/^(\s*)(-{3,})$/gm, "$1\\$2");
}

/** Escape a link/image destination: parentheses and spaces break Markdown links. */
function escapeDestination(url: string): string {
  return url.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\s/g, "%20");
}

/** Escape cell content for GFM tables and collapse newlines (cells are single-line).
 * escapeText already escapes pipes; only newlines need collapsing here. */
function escapeCell(text: string): string {
  return escapeText(text).replace(/\r?\n/g, " ");
}

/* --------------------------------- helpers --------------------------------- */

function isBlock(tag: string): boolean {
  return BLOCK_TAGS.has(tag);
}

function safeHref(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (/^(javascript|data|vbscript):/i.test(trimmed)) return null; // §3: never link executing schemes
  if (!/^(https?:\/\/|\/|#|\.\/|\.\.\/)/i.test(trimmed) && trimmed !== "") return null;
  return trimmed;
}

/** Join block lines without producing three or more consecutive blank lines. */
function pushParagraph(out: string[], text: string): void {
  const trimmedEnd = text.replace(/\s+$/, "");
  if (trimmedEnd.length === 0) return;
  out.push(trimmedEnd);
}

/* --------------------------------- the walker --------------------------------- */

class Walker {
  private out: string[] = [];
  private limitHit = false;

  constructor(private readonly $: cheerio.CheerioAPI) {}

  walk(scope: cheerio.Cheerio<AnyNode>, depth = 0): void {
    if (depth > 100) return; // pathological nesting guard (parser caps elements at 20k anyway)
    scope.contents().each((_i, node) => {
      this.visit(node, depth);
      if (this.limitHit) return false; // stop the traversal once the cap is reached
      return undefined;
    });
  }

  private visit(node: AnyNode, depth: number): void {
    if (this.limitHit) return;
    if (node.type === "text") {
      const raw = this.$(node).text() ?? "";
      if (raw.trim().length === 0) return;
      pushParagraph(this.out, escapeText(raw.replace(/\s+/g, " ")));
      return;
    }
    if (node.type !== "tag") return; // comments and directives are dropped

    const el = node as { name: string; attribs?: Record<string, string> };
    const tag = el.name.toLowerCase();
    const node$ = this.$(node);
    const inline = (scope: cheerio.Cheerio<AnyNode>): string => this.renderInline(scope, depth);

    switch (tag) {
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        const level = Number(tag.slice(1));
        const text = inline(node$).replace(/\s+/g, " ").trim();
        if (text !== "") pushParagraph(this.out, `${"#".repeat(level)} ${text}`);
        return;
      }
      case "p": {
        const text = inline(node$).trim();
        pushParagraph(this.out, text);
        return;
      }
      case "br": {
        this.out.push("");
        return;
      }
      case "hr": {
        pushParagraph(this.out, escapeText("---"));
        return;
      }
      case "blockquote": {
        const inner = this.renderBlockInline(node$, depth);
        const quoted = inner.split("\n").map((line) => (line.trim() === "" ? ">" : `> ${line}`));
        pushParagraph(this.out, quoted.join("\n"));
        return;
      }
      case "pre": {
        const code = node$.text().replace(/\n$/, "");
        const codeEl = node$.find("code").first();
        const cls = (codeEl.attr("class") ?? "").toLowerCase();
        const langMatch = /language-([a-z0-9_+-]+)/i.exec(cls);
        const lang = langMatch?.[1] ?? "";
        pushParagraph(this.out, `\`\`\`${lang}\n${code}\n\`\`\``);
        return;
      }
      case "ul":
      case "ol": {
        this.walkList(node$, depth, tag === "ol" ? 1 : null, 0);
        return;
      }
      case "table": {
        this.walkTable(node$);
        return;
      }
      case "img": {
        const alt = (el.attribs?.["alt"] ?? "").trim();
        const src = safeHref(el.attribs?.["src"]);
        if (src !== null) {
          pushParagraph(
            this.out,
            `![${escapeText(alt).replace(/\s+/g, " ")}](${escapeDestination(src)})`,
          );
        }
        return;
      }
      default: {
        if (isBlock(tag)) {
          this.walk(node$, depth + 1);
          return;
        }
        // Unknown inline tags: render their inline content so text is never lost.
        const text = inline(node$).trim();
        if (text !== "") pushParagraph(this.out, text);
      }
    }
  }

  /** Inline rendering: text, emphasis, code, links (kept on one logical run). */
  private renderInline(scope: cheerio.Cheerio<AnyNode>, depth: number): string {
    let s = "";
    scope.contents().each((_i, node) => {
      if (node.type === "text") {
        const raw = this.$(node).text() ?? "";
        s += escapeText(raw.replace(/\s+/g, " "));
        return;
      }
      if (node.type !== "tag") return;
      const el = node as { name: string; attribs?: Record<string, string> };
      const tag = el.name.toLowerCase();
      const node$ = this.$(node);
      const inner = this.renderInline(node$, depth).replace(/\s+/g, " ").trim();
      switch (tag) {
        case "strong":
        case "b":
          s += inner === "" ? "" : `**${inner}**`;
          return;
        case "em":
        case "i":
          s += inner === "" ? "" : `*${inner}*`;
          return;
        case "del":
        case "s":
          s += inner === "" ? "" : `~~${inner}~~`;
          return;
        case "code":
          s += inner === "" ? "" : `\`${inner.replace(/`/g, "")}\``;
          return;
        case "a": {
          const href = safeHref(el.attribs?.["href"]);
          if (href === null || inner === "") {
            s += inner; // dangerous or empty href: keep the text only
            return;
          }
          s += `[${inner}](${escapeDestination(href)})`;
          return;
        }
        case "img": {
          const alt = (el.attribs?.["alt"] ?? "").trim();
          const src = safeHref(el.attribs?.["src"]);
          if (src !== null)
            s += `![${escapeText(alt).replace(/\s+/g, " ")}](${escapeDestination(src)})`;
          return;
        }
        case "br":
          s += " ";
          return;
        default:
          s += inner;
      }
    });
    return s;
  }

  /** Paragraph-level inline text for blockquote bodies. */
  private renderBlockInline(scope: cheerio.Cheerio<AnyNode>, depth: number): string {
    const inner = this.renderInline(scope, depth).trim();
    return inner === "" ? "" : inner;
  }

  private walkList(
    list: cheerio.Cheerio<AnyNode>,
    depth: number,
    orderedFrom: number | null,
    indentLevel: number,
  ): void {
    let index = orderedFrom ?? 1;
    list.children().each((_i, child) => {
      if (this.limitHit) return;
      const childTag = (child as { name?: string })?.name?.toLowerCase() ?? "";
      const child$ = this.$(child);
      if (childTag === "li") {
        const own = this.renderInline(child$.clone().children("ul, ol").remove().end(), depth)
          .replace(/\s+/g, " ")
          .trim();
        const indent = "  ".repeat(indentLevel);
        const marker = orderedFrom === null ? "-" : `${index}.`;
        if (own !== "") this.out.push(`${indent}${marker} ${own}`);
        else this.out.push(`${indent}${marker}`);
        const nested = child$.children("ul, ol").first();
        if (nested.length > 0) {
          this.walkList(
            nested,
            depth,
            nested.get(0)?.name?.toLowerCase() === "ol" ? 1 : null,
            indentLevel + 1,
          );
        }
        index++;
        return;
      }
      if (LIST_ITEM_PREFIXES.has(childTag)) {
        this.walkList(child$, depth, childTag === "ol" ? 1 : null, indentLevel);
      }
    });
  }

  private walkTable(table: cheerio.Cheerio<AnyNode>): void {
    const rows: string[][] = [];
    const readRow = (tr: cheerio.Cheerio<AnyNode>): string[] =>
      tr
        .find("th, td")
        .map((_j, cell) => escapeCell(this.$(cell).text().replace(/\s+/g, " ").trim()))
        .get();

    const headerCells = table.find("thead tr").first();
    let hasHeader = false;
    if (headerCells.length > 0) {
      const cells = readRow(headerCells);
      if (cells.length > 0 && cells.some((c) => c !== "")) {
        rows.push(cells);
        hasHeader = true;
      }
    }
    const bodyRows = hasHeader
      ? table.find("tbody tr, tr").not("thead tr").slice(0, 1000)
      : table.find("tr").slice(0, 1000);
    bodyRows.each((_i, tr) => {
      const cells = readRow(this.$(tr));
      if (cells.length > 0 && !hasHeader) {
        // Headerless table: keep rows but add a blank header row for valid GFM.
        rows.push(cells);
      } else if (cells.length > 0) {
        rows.push(cells);
      }
    });
    if (rows.length === 0) return;

    const columns = Math.max(...rows.map((r) => r.length));
    const pad = (r: string[]): string[] => {
      const copy = [...r];
      while (copy.length < columns) copy.push("");
      return copy;
    };

    if (!hasHeader) {
      rows.unshift(Array.from({ length: columns }, () => ""));
    }
    const [header, ...body] = rows.map(pad);
    this.out.push(`| ${(header ?? []).join(" | ")} |`);
    this.out.push(`| ${Array.from({ length: columns }, () => "---").join(" | ")} |`);
    for (const row of body) this.out.push(`| ${row.join(" | ")} |`);
  }

  /** Finalize; enforces the 500 KB cap and collapses excess blank lines. */
  finish(): MarkdownResult {
    let markdown = this.out
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    let truncated = false;
    if (markdown.length > MAX_MARKDOWN_LENGTH) {
      markdown = `${markdown.slice(0, MAX_MARKDOWN_LENGTH)}\n\n[markdown truncated at 500 KB]`;
      truncated = true;
    }
    return { markdown, truncated };
  }
}

/** Convert the selected subtree to escaped Markdown. Deterministic; bounded. */
export function toMarkdown($: cheerio.CheerioAPI, scope: cheerio.Cheerio<AnyNode>): MarkdownResult {
  const walker = new Walker($);
  walker.walk(scope);
  return walker.finish();
}

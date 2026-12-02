import { describe, expect, it } from "vitest";
import { buildActionMap } from "../../src/core/action-map";
import { parseHtml } from "../../src/core/parser";

function map(html: string, base = "https://example.com/page") {
  const parsed = parseHtml(html);
  if ("error" in parsed) throw new Error("parse");
  return buildActionMap(parsed.root, base);
}

describe("action map", () => {
  it("builds link refs with snapshot-scoped ids", () => {
    const r = map('<a href="https://example.com/next">Next</a>');
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]?.ref).toMatch(/^act_/);
    expect(r.actions[0]?.method).toBe("GET");
    expect(r.actions[0]?.cross_origin).toBe(false);
  });

  it("marks cross-origin links", () => {
    const r = map('<a href="https://other.example/x">x</a>');
    expect(r.actions[0]?.cross_origin).toBe(true);
  });

  it("rejects javascript: and data: links", () => {
    const r = map('<a href="javascript:alert(1)">a</a><a href="data:text/html,x">b</a>');
    expect(r.actions).toHaveLength(0);
  });

  it("builds GET form actions with fields", () => {
    const r = map(
      '<form method="get" action="/search"><input name="q" required><input type="hidden" name="t" value="1"></form>',
    );
    const form = r.actions[0];
    expect(form?.kind).toBe("get_form");
    expect(form?.fields?.find((f) => f.name === "q")?.required).toBe(true);
    expect(form?.fields?.find((f) => f.name === "t")?.hidden).toBe(true);
  });

  it("marks password forms sensitive_denied", () => {
    const r = map('<form method="post" action="/login"><input type="password" name="p"></form>');
    expect(r.actions[0]?.risk).toBe("sensitive_denied");
  });

  it("caps links at 2000", () => {
    let html = "<body>";
    for (let i = 0; i < 10000; i++) html += `<a href="https://example.com/${i}">L${i}</a>`;
    html += "</body>";
    const r = map(html);
    expect(r.actions.length).toBe(2000);
    expect(r.limitations.some((l) => l.code === "TRUNCATED")).toBe(true);
  });
});

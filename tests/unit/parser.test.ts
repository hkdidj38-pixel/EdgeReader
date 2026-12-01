/**
 * Unit tests for core/parser.ts: single-parse DOM + derived links/forms/base resolution,
 * the 20,000-element cap, and field extraction (types, hidden/required/readonly, options,
 * maxlength, pattern). Offline.
 */
import { describe, expect, it } from "vitest";
import { parseHtml } from "../../src/core/parser";

describe("parser", () => {
  it("parses a document and reports the element count", () => {
    const r = parseHtml("<html><body><p>hi</p></body></html>");
    expect("root" in r).toBe(true);
    if ("error" in r) throw new Error(r.error.code);
    expect(r.elementCount).toBeGreaterThan(0);
  });

  it("extracts links with absolute hrefs resolved against the page URL", () => {
    const r = parseHtml(
      '<body><a href="/about">About</a><a href="https://other.example/x">Ext</a></body>',
      "https://src.example/dir/page",
    );
    if ("error" in r) throw new Error(r.error.code);
    expect(r.links[0]?.href).toBe("https://src.example/about");
    expect(r.links[0]?.isExternal).toBe(false);
    expect(r.links[1]?.href).toBe("https://other.example/x");
    expect(r.links[1]?.isExternal).toBe(true);
    expect(r.links[0]?.text).toBe("About");
  });

  it("resolves relative links against <base href> when present", () => {
    const r = parseHtml(
      '<head><base href="https://base.example/root/"></head><body><a href="x">X</a></body>',
      "https://src.example/page",
    );
    if ("error" in r) throw new Error(r.error.code);
    expect(r.baseHref).toBe("https://base.example/root/");
    expect(r.links[0]?.href).toBe("https://base.example/root/x");
  });

  it("skips anchors without href but keeps href-less text out of the link list", () => {
    const r = parseHtml('<body><a name="x">no href</a><a href="/y">yes</a></body>');
    if ("error" in r) throw new Error(r.error.code);
    expect(r.links).toHaveLength(1);
    expect(r.links[0]?.href).toBe("/y");
  });

  it("extracts forms with resolved actions and method upper-cased", () => {
    const r = parseHtml(
      '<body><form action="/search" method="get"><input name="q"></form></body>',
      "https://src.example/",
    );
    if ("error" in r) throw new Error(r.error.code);
    expect(r.forms).toHaveLength(1);
    expect(r.forms[0]?.action).toBe("https://src.example/search");
    expect(r.forms[0]?.method).toBe("GET");
  });

  it("defaults a missing form action to the document URL (HTML submit semantics)", () => {
    const r = parseHtml('<body><form method="post"></form></body>', "https://src.example/doc");
    if ("error" in r) throw new Error(r.error.code);
    expect(r.forms[0]?.action).toBe("https://src.example/doc");
    expect(r.forms[0]?.method).toBe("POST");
  });

  it("captures field metadata: type, hidden, required, readonly, disabled, maxlength, pattern", () => {
    const r = parseHtml(
      `<body><form action="/f">
        <input name="user" required maxlength="20" pattern="[a-z]+">
        <input name="secret" type="hidden" value="token">
        <input name="locked" readonly value="fixed">
        <input name="off" disabled>
        <input name="pw" type="password">
        <textarea name="msg">default text</textarea>
        <select name="color"><option value="red">Red</option><option value="blue">Blue</option></select>
      </form></body>`,
    );
    if ("error" in r) throw new Error(r.error.code);
    const f = r.forms[0];
    expect(f?.fields).toHaveLength(7);
    const byName = new Map(f?.fields.map((x) => [x.name, x]));
    const user = byName.get("user");
    expect(user?.required).toBe(true);
    expect(user?.maxlength).toBe(20);
    expect(user?.pattern).toBe("[a-z]+");
    expect(byName.get("secret")?.hidden).toBe(true);
    expect(byName.get("secret")?.default_value).toBe("token");
    expect(byName.get("locked")?.readonly).toBe(true);
    expect(byName.get("off")?.disabled).toBe(true);
    expect(byName.get("pw")?.type).toBe("password");
    expect(byName.get("msg")?.type).toBe("textarea");
    expect(byName.get("msg")?.default_value).toBe("default text");
    expect(byName.get("color")?.options).toEqual(["red", "blue"]);
  });

  it("captures the submit control label", () => {
    const r = parseHtml(
      '<body><form action="/go"><button type="submit">Send it</button></form></body>',
    );
    if ("error" in r) throw new Error(r.error.code);
    expect(r.forms[0]?.submitText).toBe("Send it");
  });

  it("reports RESOURCE_LIMIT_EXCEEDED beyond 20,000 elements", () => {
    const items = Array.from({ length: 21000 }, () => "<i></i>").join("");
    const r = parseHtml(`<body>${items}</body>`);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });

  it("never throws on malformed HTML (degraded parse)", () => {
    const r = parseHtml("<p>unclosed <table><tr><td>cell<b>bold");
    expect("root" in r).toBe(true);
  });
});

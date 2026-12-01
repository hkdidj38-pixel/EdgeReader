/**
 * Unit tests for core/action-map.ts: ref kinds and canonical targets, deny-category risk
 * classification, canonicalization skips, deployment caps, and ref uniqueness/unpredictability.
 * All offline; HTML parsed with the real parser so the tests exercise parse -> action-map too.
 */
import { describe, expect, it } from "vitest";
import { buildActionMap } from "../../src/core/action-map";
import { type ParsedPage, parseHtml } from "../../src/core/parser";

const BASE = "https://example.com/page";

function parse(html: string): ParsedPage {
  const parsed = parseHtml(html, BASE);
  if (!("root" in parsed)) throw new Error("fixture unexpectedly failed to parse");
  return parsed;
}

function linkHtml(n: number): string {
  return Array.from({ length: n }, (_, i) => `<a href="/l${i}">link ${i}</a>`).join("");
}

describe("action-map", () => {
  it("3 links -> 3 'link' refs with canonical URLs", async () => {
    const map = await buildActionMap(parse(`<body>${linkHtml(3)}</body>`), BASE);
    expect(map.actions).toHaveLength(3);
    expect(
      map.actions.every((a) => a.kind === "link" && a.method === "GET" && a.risk === "low"),
    ).toBe(true);
    expect(map.actions.map((a) => a.target_url)).toEqual([
      "https://example.com/l0",
      "https://example.com/l1",
      "https://example.com/l2",
    ]);
    expect(map.truncated).toBe(false);
    expect(map.skipped).toBe(0);
  });

  it("2 GET forms -> 2 'get_form' refs", async () => {
    const html = `<body>
      <form action="/search" method="GET"><input name="q" type="text"><input name="lang" type="text"></form>
      <form action="/filter" method="get"><select name="size"><option value="s">S</option></select></form>
    </body>`;
    const map = await buildActionMap(parse(html), BASE);
    const getForms = map.actions.filter((a) => a.kind === "get_form");
    expect(getForms).toHaveLength(2);
    expect(getForms.every((a) => a.method === "GET")).toBe(true);
    expect(getForms[0]?.fields?.map((f) => f.name)).toEqual(["q", "lang"]);
  });

  it("1 POST form -> 1 'post_form' ref with method 'POST'", async () => {
    const html = `<body><form action="/submit" method="POST"><input name="title" type="text"><textarea name="body"></textarea></form></body>`;
    const map = await buildActionMap(parse(html), BASE);
    expect(map.actions).toHaveLength(1);
    expect(map.actions[0]?.kind).toBe("post_form");
    expect(map.actions[0]?.method).toBe("POST");
    expect(map.actions[0]?.target_url).toBe("https://example.com/submit");
  });

  it("password field -> risk 'sensitive_denied'", async () => {
    const html = `<body><form action="/login" method="POST"><input name="user" type="text"><input name="pass" type="password"></form></body>`;
    const map = await buildActionMap(parse(html), BASE);
    expect(map.actions[0]?.risk).toBe("sensitive_denied");
  });

  it("payment field -> risk 'sensitive_denied'", async () => {
    const html = `<body><form action="/pay" method="POST"><input name="card_number" type="text"></form></body>`;
    const map = await buildActionMap(parse(html), BASE);
    expect(map.actions[0]?.risk).toBe("sensitive_denied");
  });

  it("delete button -> risk 'potentially_destructive'", async () => {
    const html = `<body><form action="/account" method="POST"><input name="confirm" type="text"><button type="submit">Delete account</button></form></body>`;
    const map = await buildActionMap(parse(html), BASE);
    expect(map.actions[0]?.risk).toBe("potentially_destructive");
  });

  it("javascript: link -> skipped, not in map", async () => {
    const html = `<body><a href="javascript:alert(1)">bad</a><a href="/good">good</a></body>`;
    const map = await buildActionMap(parse(html), BASE);
    expect(map.actions).toHaveLength(1);
    expect(map.actions[0]?.target_url).toBe("https://example.com/good");
    expect(map.skipped).toBe(1);
  });

  it("2500 links -> exactly 2000 refs, truncated cap", async () => {
    const map = await buildActionMap(parse(`<body>${linkHtml(2500)}</body>`), BASE);
    expect(map.actions).toHaveLength(2000);
    expect(map.truncated).toBe(true);
  });

  it("refs unique within snapshot", async () => {
    const map = await buildActionMap(
      parse(`<body>${linkHtml(5)}<form action="/a" method="POST"><input name="x"></form></body>`),
      BASE,
    );
    const refs = map.actions.map((a) => a.ref);
    expect(new Set(refs).size).toBe(refs.length);
    expect(refs.every((r) => r.startsWith("act_"))).toBe(true);
  });

  it("refs differ across two snapshots of same content", async () => {
    const parsed = parse(`<body><a href="/same">same</a></body>`);
    const first = await buildActionMap(parsed, BASE);
    const second = await buildActionMap(parsed, BASE);
    expect(first.actions[0]?.ref).not.toBe(second.actions[0]?.ref);
    // ...while the content hash of the canonical definition is identical
    expect(first.actions[0]?.hash).toBe(second.actions[0]?.hash);
  });

  it("deployment limits override: form cap, fields-per-form cap, and truncation flag", async () => {
    const html = `<body>${linkHtml(3)}
      <form action="/f1" method="POST"><input name="a"><input name="b"></form>
      <form action="/f2" method="POST"><input name="c"></form>
    </body>`;
    const map = await buildActionMap(parse(html), BASE, {
      maxLinks: 2,
      maxForms: 1,
      maxFieldsPerForm: 1,
    });
    const links = map.actions.filter((a) => a.kind === "link");
    const forms = map.actions.filter((a) => a.kind === "post_form");
    expect(links).toHaveLength(2);
    expect(forms).toHaveLength(1);
    expect(forms[0]?.fields).toHaveLength(1);
    expect(map.truncated).toBe(true);
  });

  it("form whose action fails canonicalization is skipped, not fatal", async () => {
    const html = `<body>
      <a href="/good">good</a>
      <form action="javascript:alert(1)" method="POST"><input name="x"></form>
    </body>`;
    const map = await buildActionMap(parse(html), BASE);
    expect(map.actions).toHaveLength(1);
    expect(map.skipped).toBe(1);
  });

  it("cross_origin is false when the origin cannot be derived (invalid baseUrl)", async () => {
    const map = await buildActionMap(parse(`<body><a href="/x">x</a></body>`), "not-a-url");
    expect(map.actions[0]?.cross_origin).toBe(false);
    expect(map.actions[0]?.target_origin).toBe("https://example.com");
  });

  it("cross_origin flags links and forms leaving the snapshot origin", async () => {
    const html = `<body>
      <a href="https://other.example/path">ext</a>
      <form action="https://other.example/submit" method="POST"><input name="x"></form>
    </body>`;
    const map = await buildActionMap(parse(html), BASE);
    expect(map.actions.every((a) => a.cross_origin)).toBe(true);
    expect(map.actions.every((a) => a.target_origin === "https://other.example")).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { parseHtml } from "../../src/core/parser";

describe("parser", () => {
  it("parses valid HTML", () => {
    const r = parseHtml("<html><body><p>hi</p></body></html>");
    expect("root" in r).toBe(true);
  });

  it("parses malformed HTML without throwing", () => {
    const r = parseHtml("<p>unclosed<table><tr><td>x<div><span>y");
    expect("root" in r).toBe(true);
  });

  it("rejects excessive DOM with RESOURCE_LIMIT_EXCEEDED", () => {
    let html = "<html><body>";
    for (let i = 0; i < 12000; i++) html += `<div><span>${i}</span></div>`;
    html += "</body></html>";
    const r = parseHtml(html);
    expect("error" in r).toBe(true);
    if ("error" in r) expect(r.error.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });
});

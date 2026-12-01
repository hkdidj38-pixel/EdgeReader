/**
 * Unit tests for core/readability.ts (AGENT.md §8.7): noise removal, hidden-node removal,
 * preferred element selection (article/main/[role=main] >= 500 chars), scored div/section
 * selection, boilerplate stripping for the body fallback, and the text cap.
 */

import * as cheerio from "cheerio/slim";
import { describe, expect, it } from "vitest";
import { selectMain } from "../../src/core/readability";

function select(html: string) {
  const $ = cheerio.load(html);
  const result = selectMain($);
  if ("error" in result) throw new Error(result.error.message);
  return { result, $ };
}

describe("readability heuristic", () => {
  const filler = (n: number): string =>
    Array.from(
      { length: n },
      (_v, i) => `<p>Paragraph ${i} with meaningful article content.</p>`,
    ).join("");

  it("prefers a long article over surrounding boilerplate", () => {
    const { result, $ } = select(
      `<body><nav>nav links only</nav><article id="main">${filler(30)}</article><footer>footer</footer></body>`,
    );
    expect(result.strategy).toBe("preferred");
    // The selection is the article element itself (nav/footer are separate subtrees).
    expect($("body").find("#main").length).toBe(1);
  });

  it("falls back to scored div when no article/main exists", () => {
    const content = Array.from(
      { length: 12 },
      (_v, i) => `<p>Real content sentence ${i} that is long enough to score well.</p>`,
    ).join("");
    const { result, $ } = select(
      `<body><div class="ads">ad ad ad</div><div id="content">${content}</div></body>`,
    );
    expect(result.strategy).toBe("scored");
    const text = result.scope.text();
    expect(text).toContain("Real content sentence 0");
    expect(text).not.toContain("ad ad ad");
    void $;
  });

  it("falls back to body with boilerplate stripped when candidates are weak", () => {
    const { result } = select("<body><nav>menu menu</nav><p>Short page.</p></body>");
    expect(result.strategy).toBe("body");
    expect(result.scope.text()).not.toContain("menu menu");
    expect(result.scope.text()).toContain("Short page.");
  });

  it("strips script/style/noscript/template/iframe/form noise", () => {
    const { result } = select(
      `<body><script>evil()</script><style>x{}</style><noscript>no js</noscript><template>t</template><iframe></iframe><form><input name="a"></form><article>${filler(25)}</article></body>`,
    );
    expect(result.scope.text()).not.toContain("evil()");
    expect(result.scope.text()).not.toContain("no js");
  });

  it("removes hidden nodes (hidden attribute, aria-hidden, inline styles)", () => {
    const { result } = select(
      `<body><article>${filler(25)}<div hidden>hidden attr text</div><div aria-hidden="true">aria hidden text</div><div style="display: none">css hidden text</div><div style="visibility:hidden">vis hidden</div></article></body>`,
    );
    expect(result.scope.text()).not.toContain("hidden attr text");
    expect(result.scope.text()).not.toContain("aria hidden text");
    expect(result.scope.text()).not.toContain("css hidden text");
    expect(result.scope.text()).not.toContain("vis hidden");
  });

  it("does not select nav-heavy containers (link density penalty)", () => {
    const links = Array.from({ length: 40 }, (_v, i) => `<a href="/l${i}">item ${i}</a>`).join(" ");
    const content = filler(20);
    const { result } = select(
      `<body><div class="nav">${links}</div><div id="content">${content}</div></body>`,
    );
    expect(result.strategy).toBe("scored");
    // The selected scope is the content div: link-farm text stays out of the readable selection.
    expect(result.scope.text()).not.toContain("item 39");
    expect(result.scope.text()).toContain("Paragraph 0");
  });

  it("reports RESOURCE_LIMIT_EXCEEDED beyond the text cap", () => {
    const $ = cheerio.load(`<body><p>${"y".repeat(2 * 1024 * 1024 + 100)}</p></body>`);
    const result = selectMain($);
    expect("error" in result).toBe(true);
    if (!("error" in result)) throw new Error("expected error");
    expect(result.error.code).toBe("RESOURCE_LIMIT_EXCEEDED");
  });

  it("degrades gracefully for an empty document (no throw, empty selection)", () => {
    const $ = cheerio.load("");
    const result = selectMain($);
    expect("scope" in result).toBe(true);
    if ("scope" in result) {
      expect(result.scope.text().trim()).toBe("");
    }
  });

  it("is deterministic", () => {
    const html = `<body><div><p>${"deterministic content ".repeat(30)}</p></div></body>`;
    const a = select(html);
    const b = select(html);
    expect(a.result.scope.text()).toBe(b.result.scope.text());
    expect(a.result.strategy).toBe(b.result.strategy);
  });
});

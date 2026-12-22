import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PAGES } from "../src/docs/content";
import { LANDING_COPY } from "../src/landing/copy";
import { blockHtml, escapeHtml, inlineHtml, landingHtml } from "../src/seo/html";
import { docsPages, llmsTxt, pageFile, renderPage, sitemapXml, type PublicPage } from "../src/seo/page";

const SHELL = readFileSync(fileURLToPath(new URL("../index.html", import.meta.url)), "utf8");
const PAGE: PublicPage = { path: "/docs/cli", title: "Command <line>", description: 'Say "hi" & go', body: "<main>text</main>" };

describe("crawlable HTML", () => {
  it("escapes text and renders the docs inline markup", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    expect(inlineHtml("Run `a<b` with **care**, see [Quick start](/docs/quick-start#x)."))
      .toBe('Run <code>a&lt;b</code> with <strong>care</strong>, see <a href="/docs/quick-start#x">Quick start</a>.');
  });

  it("never turns a script or data URL into a link", () => {
    expect(inlineHtml("[x](javascript:alert(1))")).not.toContain("href");
    expect(inlineHtml("[x](data:text/html,hi)")).toBe("x");
    expect(inlineHtml("[x](//evil.example)")).toBe("x");
    expect(inlineHtml("[x](https://github.com/leapbase/mockdata)")).toContain('href="https://github.com/leapbase/mockdata"');
  });

  it("renders every block type", () => {
    expect(blockHtml({ code: "a < b" })).toBe("<pre><code>a &lt; b</code></pre>");
    expect(blockHtml({ list: ["one"], ordered: true })).toBe("<ol><li>one</li></ol>");
    expect(blockHtml({ table: { head: ["A"], rows: [["`x`"]] } })).toContain("<td><code>x</code></td>");
    expect(blockHtml({ note: "careful", title: "Note" })).toBe("<aside><strong>Note</strong> careful</aside>");
    expect(blockHtml({ cards: [{ title: "T", href: "/docs/cli", body: "B" }] })).toContain('<a href="/docs/cli">T</a>');
  });

  it("puts the landing page's words in reading order", () => {
    const html = landingHtml(LANDING_COPY.en);
    const order = ["Realistic, related test data", "From schema to dataset", "More than random rows", "Questions, answered", "Stop hand-writing fixtures."];
    const at = order.map((t) => html.indexOf(escapeHtml(t)));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });
});

describe("public pages", () => {
  it("gives every documentation page its own path, title and summary, with every section in the text", () => {
    const pages = docsPages();
    expect(pages).toHaveLength(PAGES.length);
    expect(new Set(pages.map((p) => p.path)).size).toBe(PAGES.length);
    expect(new Set(pages.map((p) => p.title)).size).toBe(PAGES.length);
    for (const [i, page] of pages.entries()) {
      for (const s of PAGES[i]!.sections) expect(page.body, `${page.path}#${s.id}`).toContain(`<h2>${escapeHtml(s.title)}</h2>`);
      expect(page.description).not.toMatch(/\*\*|`|\]\(/);
    }
    expect(pages[0]!.path).toBe("/docs");
  });

  it("maps paths to build files the server looks for", () => {
    expect(pageFile("/")).toBe("_pages/index.html");
    expect(pageFile("/docs")).toBe("_pages/docs.html");
    expect(pageFile("/docs/cli")).toBe("_pages/docs/cli.html");
    expect(pageFile("/schemas/")).toBe("_pages/schemas.html");
  });

  it("writes title, description, Open Graph text and body into the real index.html", () => {
    const html = renderPage(SHELL, PAGE);
    expect(html).toContain("<title>Command &lt;line&gt;</title>");
    expect(html).toContain('<meta name="description" content="Say &quot;hi&quot; &amp; go" />');
    expect(html).toContain('<meta property="og:title" content="Command &lt;line&gt;" />');
    expect(html).toContain('<div id="root"><main>text</main></div>');
    expect(html).not.toContain("canonical");
    expect(html.match(/<title>/g)).toHaveLength(1);
  });

  it("adds a canonical link and its own og:url under a public origin", () => {
    const html = renderPage(SHELL, { ...PAGE, head: '<script type="application/ld+json">{}</script>' }, "https://example.com/");
    expect(html).toContain('<link rel="canonical" href="https://example.com/docs/cli" />');
    expect(html).toContain('<meta property="og:url" content="https://example.com/docs/cli" />');
    expect(html.indexOf("ld+json")).toBeLessThan(html.indexOf("</head>"));
  });

  it("refuses a shell it cannot fill rather than writing a page without text", () => {
    expect(() => renderPage(SHELL.replace('<div id="root"></div>', '<div id="root">x</div>'), PAGE)).toThrow(/#root/);
    expect(() => renderPage(SHELL.replace(/<title>.*<\/title>/, ""), PAGE)).toThrow(/title/);
  });

  it("lists pages in sitemap.xml and llms.txt", () => {
    const pages = [{ ...PAGE, path: "/", title: "Home" }, ...docsPages().slice(0, 2)];
    const xml = sitemapXml("https://example.com", pages);
    expect(xml).toContain("<loc>https://example.com/</loc>");
    expect(xml).toContain("<loc>https://example.com/docs</loc>");
    const txt = llmsTxt("https://example.com", { name: "mockdata", summary: "Test data." }, pages);
    expect(txt.startsWith("# mockdata\n\n> Test data.\n")).toBe(true);
    expect(txt).toContain("## Pages\n\n- [Home](https://example.com/)");
    expect(txt).toContain("## Docs\n\n- [mockdata documentation](https://example.com/docs)");
  });
});

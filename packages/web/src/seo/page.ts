// Public pages written as static HTML at build time (see ../../prerender.ts), so each URL has its own title, description
// and readable text before any script runs. The server answers a page path with its file from `pageFile` when the build
// has one and with index.html otherwise (packages/server/src/static.ts); the app then mounts over it as before.
import { PAGES, type DocPage } from "../docs/content";
import { docPageHtml, escapeHtml } from "./html";

export interface PublicPage {
  /** Site path, such as "/", "/docs" or "/docs/cli". */
  path: string;
  title: string;
  description: string;
  /** Crawlable HTML placed inside #root. */
  body: string;
  /** Extra head markup, such as a JSON-LD block. Trusted build-time text. */
  head?: string;
}

/** Where a page's file lives in the build: "/" is _pages/index.html, "/docs/cli" is _pages/docs/cli.html. Keep in step with static.ts. */
export const pageFile = (path: string) => (path === "/" ? "_pages/index.html" : `_pages${path.replace(/\/$/, "")}.html`);

/** One public page per documentation page, from the given set (the open PAGES, or a hosted extension's version of them). */
export function docsPages(pages: DocPage[] = PAGES): PublicPage[] {
  return pages.map((p) => ({
    path: p.slug ? `/docs/${p.slug}` : "/docs",
    title: p.slug ? `${p.title} · mockdata docs` : "mockdata documentation",
    description: p.summary.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\*\*|`/g, ""),
    body: docPageHtml(p, pages),
  }));
}

function replaceOnce(html: string, pattern: RegExp, value: string, what: string): string {
  if (!pattern.test(html)) throw new Error(`prerender: index.html has no ${what}`);
  return html.replace(pattern, () => value);
}

/**
 * The built index.html with this page's title, description, Open Graph text and body. With `origin` (the public site,
 * such as https://mockdata.com) the page also gets a canonical link and its own og:url.
 */
export function renderPage(shell: string, page: PublicPage, origin?: string): string {
  const title = escapeHtml(page.title);
  const description = escapeHtml(page.description);
  let html = replaceOnce(shell, /<title>[^<]*<\/title>/, `<title>${title}</title>`, "<title>");
  html = replaceOnce(html, /<meta name="description" content="[^"]*"\s*\/?>/, `<meta name="description" content="${description}" />`, "meta description");
  html = html.replace(/<meta property="og:title" content="[^"]*"\s*\/?>/, () => `<meta property="og:title" content="${title}" />`);
  html = html.replace(/<meta property="og:description" content="[^"]*"\s*\/?>/, () => `<meta property="og:description" content="${description}" />`);
  if (origin) {
    const url = escapeHtml(origin.replace(/\/$/, "") + page.path);
    html = html.replace(/<meta property="og:url" content="[^"]*"\s*\/?>/, () => `<meta property="og:url" content="${url}" />`);
    html = replaceOnce(html, /<\/head>/, `<link rel="canonical" href="${url}" />\n  </head>`, "</head>");
  }
  if (page.head) html = replaceOnce(html, /<\/head>/, `${page.head}\n  </head>`, "</head>");
  return replaceOnce(html, /<div id="root"><\/div>/, `<div id="root">${page.body}</div>`, "empty #root");
}

/** sitemap.xml listing every page under the public origin. */
export function sitemapXml(origin: string, pages: PublicPage[]): string {
  const base = origin.replace(/\/$/, "");
  const urls = pages.map((p) => `  <url><loc>${escapeHtml(base + p.path)}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

/** llms.txt (llmstxt.org): a short Markdown map of the site for language models and agents. */
export function llmsTxt(origin: string, site: { name: string; summary: string }, pages: PublicPage[]): string {
  const base = origin.replace(/\/$/, "");
  const line = (p: PublicPage) => `- [${p.title}](${base + p.path}): ${p.description}`;
  const docs = pages.filter((p) => p.path.startsWith("/docs"));
  const other = pages.filter((p) => !p.path.startsWith("/docs"));
  return [`# ${site.name}`, "", `> ${site.summary}`, "", ...(other.length ? ["## Pages", "", ...other.map(line), ""] : []), "## Docs", "", ...docs.map(line), ""].join("\n");
}

// Crawlable HTML for the public pages, built at build time from the same data the React pages render (docs/content.ts). A search engine, an AI crawler or a link preview reads this; the browser replaces it when the app mounts.
// Everything here is plain string building with escaping: no React, no DOM, so it runs in Node during `vite build`.
import type { Block, DocPage } from "../docs/content";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Text or attribute value made safe for HTML. */
export const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

/** Only site paths, fragments and http(s) links become hrefs; anything else (javascript:, data:) stays plain text. */
const safeHref = (href: string) => /^(\/(?!\/)|#|https?:\/\/)/i.test(href);

/** `code`, **bold** and [text](href), the same inline markup Docs.tsx renders. */
export function inlineHtml(text: string): string {
  return text
    .split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)\s]+\))/)
    .map((part) => {
      if (part.length > 1 && part.startsWith("`") && part.endsWith("`")) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      if (part.length > 3 && part.startsWith("**") && part.endsWith("**")) return `<strong>${escapeHtml(part.slice(2, -2))}</strong>`;
      const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part);
      if (link) return safeHref(link[2]!) ? `<a href="${escapeHtml(link[2]!)}">${escapeHtml(link[1]!)}</a>` : escapeHtml(link[1]!);
      return escapeHtml(part);
    })
    .join("");
}

export function blockHtml(block: Block): string {
  if ("p" in block) return `<p>${inlineHtml(block.p)}</p>`;
  if ("code" in block) return `<pre><code>${escapeHtml(block.code)}</code></pre>`;
  if ("table" in block) {
    const head = block.table.head.map((h) => `<th>${inlineHtml(h)}</th>`).join("");
    const rows = block.table.rows.map((r) => `<tr>${r.map((c) => `<td>${inlineHtml(c)}</td>`).join("")}</tr>`).join("");
    return `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
  }
  if ("list" in block) {
    const tag = block.ordered ? "ol" : "ul";
    return `<${tag}>${block.list.map((item) => `<li>${inlineHtml(item)}</li>`).join("")}</${tag}>`;
  }
  if ("note" in block) return `<aside>${block.title ? `<strong>${escapeHtml(block.title)}</strong> ` : ""}${inlineHtml(block.note)}</aside>`;
  return `<ul>${block.cards.map((c) => `<li><a href="${escapeHtml(c.href)}">${escapeHtml(c.title)}</a>: ${escapeHtml(c.body)}</li>`).join("")}</ul>`;
}

/** One documentation page, with links to every other page so a crawler can walk the whole set. */
export function docPageHtml(page: DocPage, all: DocPage[]): string {
  const sections = page.sections
    .map((s) => `<section id="${escapeHtml(s.id)}"><h2>${escapeHtml(s.title)}</h2>${s.blocks.map(blockHtml).join("")}</section>`)
    .join("");
  const nav = all.map((p) => `<li><a href="${p.slug ? `/docs/${p.slug}` : "/docs"}">${escapeHtml(p.title)}</a></li>`).join("");
  return `<main class="prerendered"><article><h1>${escapeHtml(page.title)}</h1><p>${inlineHtml(page.summary)}</p>${sections}</article>` +
    `<nav aria-label="Documentation"><ul>${nav}</ul></nav></main>`;
}

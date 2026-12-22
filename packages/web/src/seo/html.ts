// Crawlable HTML for the public pages, built at build time from the same data the React pages render (docs/content.ts,
// landing/copy.ts). A search engine, an AI crawler or a link preview reads this; the browser replaces it when the app mounts.
// Everything here is plain string building with escaping: no React, no DOM, so it runs in Node during `vite build`.
import type { Block, DocPage } from "../docs/content";
import type { LandingCopy } from "../landing/copy";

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

/** The landing page's words, in reading order: hero, how it works, features, AI, use cases, FAQ, closing. */
export function landingHtml(copy: LandingCopy): string {
  const items = (list: { title: string; body: string }[]) =>
    `<ul>${list.map((i) => `<li><strong>${escapeHtml(i.title)}</strong>: ${inlineHtml(i.body)}</li>`).join("")}</ul>`;
  const section = (title: string, body: string) => `<section><h2>${escapeHtml(title)}</h2>${body}</section>`;
  const { hero, how, features, ai, useCases, faq, closing } = copy;
  return [
    `<main class="prerendered">`,
    `<h1>${escapeHtml(hero.title)} ${escapeHtml(hero.titleAccent)}</h1><p>${inlineHtml(hero.lead)}</p>`,
    `<ul>${hero.facts.map((f) => `<li>${escapeHtml(f)}</li>`).join("")}</ul>`,
    `<p><a href="/app">${escapeHtml(copy.cta.openWorkspace)}</a> · <a href="/docs">${escapeHtml(copy.nav.docs)}</a></p>`,
    section(how.title, `<p>${inlineHtml(how.intro)}</p>${items(how.steps)}`),
    section(features.title, `<p>${inlineHtml(features.intro)}</p>${items(features.items)}`),
    section(ai.llmTitle, `<p>${inlineHtml(ai.llmIntro)}</p><ul>${ai.llmPoints.map((p) => `<li>${inlineHtml(p)}</li>`).join("")}</ul>`),
    section(ai.mcpTitle, `<p>${inlineHtml(ai.mcpIntro)}</p><ul>${ai.mcpPoints.map((p) => `<li>${inlineHtml(p)}</li>`).join("")}</ul>`),
    section(useCases.title, items(useCases.items)),
    section(faq.title, faq.items.map((i) => `<h3>${escapeHtml(i.q)}</h3><p>${inlineHtml(i.a)}</p>`).join("")),
    section(closing.title, `<p>${inlineHtml(closing.body)}</p>`),
    `</main>`,
  ].join("");
}

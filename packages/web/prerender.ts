// Vite plugin: after `vite build`, write each public page as its own HTML file (see src/seo/page.ts). The entry module is
// loaded through Vite's SSR loader with the same config, so it can import TypeScript sources and workspace packages as the
// app does. Used by this package's vite.config.ts (documentation only) and by an embedding app with its own entry.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type Plugin, type ResolvedConfig } from "vite";
import type { PublicPage } from "./src/seo/page";

/** Loaded through Vite with the entry, so the config itself imports nothing from src/ (the native config loader cannot). */
const SEO_MODULE = fileURLToPath(new URL("./src/seo/page.ts", import.meta.url));

/** What the entry module exports as default. */
export interface PrerenderEntry {
  /** Public origin, such as https://example.com: each page gets a canonical link and its own og:url. */
  origin?: string;
  pages(): PublicPage[] | Promise<PublicPage[]>;
  /** Extra files for the build root, by plain file name (such as a sitemap or a sample download), made from the pages just written. */
  files?(pages: PublicPage[]): Record<string, string | Uint8Array> | Promise<Record<string, string | Uint8Array>>;
}

export function prerender({ entry }: { entry: string }): Plugin {
  let config: ResolvedConfig;
  return {
    name: "mockdata-prerender",
    apply: "build",
    configResolved(resolved) {
      config = resolved;
    },
    async closeBundle() {
      if (config.build.ssr) return;
      const outDir = path.resolve(config.root, config.build.outDir);
      // The same config file in serve mode, where this plugin (build only) is not loaded again.
      const server = await createServer({
        root: config.root,
        configFile: config.configFile ?? false,
        mode: config.mode,
        logLevel: "error",
        appType: "custom",
        server: { middlewareMode: true, hmr: false, ws: false },
        optimizeDeps: { noDiscovery: true, include: [] },
      });
      try {
        const { pageFile, renderPage } = (await server.ssrLoadModule(SEO_MODULE)) as typeof import("./src/seo/page");
        const mod = (await server.ssrLoadModule(path.resolve(config.root, entry))) as { default: PrerenderEntry };
        const { origin, pages: list, files } = mod.default;
        const pages = await list();
        const seen = new Set<string>();
        for (const p of pages) {
          if (seen.has(p.path)) throw new Error(`prerender: ${p.path} is listed twice`);
          seen.add(p.path);
        }
        const shell = await readFile(path.join(outDir, "index.html"), "utf8");
        for (const page of pages) {
          const file = path.join(outDir, pageFile(page.path));
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, renderPage(shell, page, origin));
        }
        for (const [name, text] of Object.entries((await files?.(pages)) ?? {})) {
          if (!/^[\w.-]+$/.test(name) || name.startsWith(".") || name === "index.html") throw new Error(`prerender: refusing extra file ${JSON.stringify(name)}`);
          await writeFile(path.join(outDir, name), text);
        }
        config.logger.info(`prerendered ${pages.length} public pages${origin ? ` for ${origin}` : ""}`);
      } finally {
        await server.close();
      }
    },
  };
}

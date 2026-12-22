// Prerender entry for the open build: the documentation pages. "/" is the workspace here, so it stays the plain app page,
// and there is no public origin (a local install has no canonical address, sitemap or llms.txt).
import type { PrerenderEntry } from "../../prerender";
import { docsPages } from "./page";

const entry: PrerenderEntry = { pages: () => docsPages() };
export default entry;

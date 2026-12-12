#!/usr/bin/env node
// CLI: generate cases -> run model -> score -> write scorecard.
// Usage: node src/run.mjs [--model baseline|http] [--count 200] [--seed 42] [--out out]
import { mkdir, writeFile } from 'node:fs/promises';
import { generateCases } from './cases.mjs';
import { baselineModel, httpModel, caseInput } from './models.mjs';
import { scoreRun } from './scorer.mjs';
import { renderMarkdown, renderHtml } from './report.mjs';

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map((s) => { const [k, ...v] = s.trim().split(/\s+/); return [k, v.join(' ') || true]; }));
const count = Number(args.count ?? 200);
const seed = Number(args.seed ?? 42);
const outDir = String(args.out ?? 'out');
const model = args.model === 'http' ? httpModel() : baselineModel();

const cases = generateCases({ count, seed });
const results = [];
for (const c of cases) {
  const r = await model.triage(caseInput(c));
  results.push({ caseId: c.id, ...r });
}
const scores = scoreRun(cases, results);
const meta = { modelName: model.name, seed, generatedAt: new Date().toISOString(), scores };
await mkdir(outDir, { recursive: true });
await writeFile(`${outDir}/cases.json`, JSON.stringify(cases, null, 2));
await writeFile(`${outDir}/results.json`, JSON.stringify(results, null, 2));
await writeFile(`${outDir}/scorecard.md`, renderMarkdown(meta));
await writeFile(`${outDir}/scorecard.html`, renderHtml(meta));
const { rows, ...summary } = scores;
console.log(JSON.stringify({ model: model.name, ...summary, worstFailures: summary.worstFailures.length }, null, 2));
console.log(`Wrote ${outDir}/scorecard.html, scorecard.md, cases.json, results.json`);

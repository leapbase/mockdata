#!/usr/bin/env node
/**
 * Phase 0 grader for the mockdata RSI loop (see docs/rsi-loop-design.md).
 *
 * Deterministic, no LLM judge. Scores @mockdata/core generation quality on:
 *   - public dev schemas: examples/*.yaml in this repo
 *   - held-out schemas:   loaded from --heldout <dir> or $MOCKDATA_RSI_HELDOUT_DIR
 *                         (never committed to this repo; see design §2)
 *   - built-in edge schemas (robustness), defined below
 *   - a synthetic scale benchmark (performance)
 *
 * Hard gates per schema (fail = schema score 0, reason reported):
 *   generate succeeds, validate() passes, determinism (same seed twice =
 *   identical JSON), row counts match the schema.
 *
 * Category weights (design §3): invariants 20, distribution 25, realism 15,
 * diversity 10, performance 15, robustness 15. Total is 0-100.
 *
 * Usage:
 *   node scripts/rsi/grader.mjs [--json] [--strict] [--seeds N]
 *                               [--seed-base N] [--heldout <dir>]
 *                               [--perf-rows N] [--no-perf]
 * Requires packages/core to be built (npm run build, or tsc -p packages/core).
 * Exit code is non-zero on gate failure only with --strict.
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, basename, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// `yaml` is a dependency of packages/inputs (and cli/server), hoisted by npm
// workspaces. Resolve it through packages/inputs so this script does not rely
// on hoisting layout and needs no new dependency.
const requireFromInputs = createRequire(join(ROOT, "packages", "inputs", "package.json"));
let parseYaml;
try {
  ({ parse: parseYaml } = requireFromInputs("yaml"));
} catch {
  console.error("Cannot resolve `yaml` via packages/inputs. Run `npm install` first.");
  process.exit(2);
}

let core;
try {
  core = await import(join(ROOT, "packages", "core", "dist", "index.js"));
} catch (e) {
  console.error(`Cannot load packages/core/dist (${e.message}). Build first: npx tsc -p packages/core`);
  process.exit(2);
}
const { generate, parseSchema, validate, llmColumns } = core;

// ---------------------------------------------------------------- args
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt;
};
const JSON_OUT = flag("--json");
const STRICT = flag("--strict");
const N_SEEDS = Math.max(1, parseInt(opt("--seeds", "3"), 10) || 3);
const SEED_BASE = parseInt(opt("--seed-base", "1000"), 10) || 1000;
const SEEDS = Array.from({ length: N_SEEDS }, (_, i) => SEED_BASE + i * 7919);
const HELDOUT_DIR = opt("--heldout", process.env.MOCKDATA_RSI_HELDOUT_DIR || null);
const PERF_ROWS = Math.max(1000, parseInt(opt("--perf-rows", "100000"), 10) || 100000);
const DO_PERF = !flag("--no-perf");

const WEIGHTS = { invariants: 20, distribution: 25, realism: 15, diversity: 10, performance: 15, robustness: 15 };
const NEUTRAL = 75; // category score when a schema declares nothing to score

// ---------------------------------------------------------------- helpers
const clamp = (x, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, x));
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
/** Weighted average of {score, weight}; null when no checks. */
function wavg(checks) {
  const cs = checks.filter((c) => c && Number.isFinite(c.score) && c.weight > 0);
  if (!cs.length) return null;
  return cs.reduce((a, c) => a + c.score * c.weight, 0) / cs.reduce((a, c) => a + c.weight, 0);
}
/** Sample-size weight: small tables give noisy distribution evidence. */
const nWeight = (n) => Math.min(10, Math.sqrt(Math.max(1, n)) / 3);

function gini(counts) {
  const xs = [...counts].sort((a, b) => a - b);
  const n = xs.length, sum = xs.reduce((a, b) => a + b, 0);
  if (!n || sum === 0) return 0;
  let cum = 0;
  xs.forEach((x, i) => { cum += (i + 1) * x; });
  return (2 * cum) / (n * sum) - (n + 1) / n;
}
/** Spearman rank correlation. */
function spearman(xs, ys) {
  const rank = (arr) => {
    const order = arr.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
    const r = new Array(arr.length);
    order.forEach(([, i], pos) => { r[i] = pos; });
    return r;
  };
  const rx = rank(xs), ry = rank(ys), n = xs.length;
  const mx = mean(rx), my = mean(ry);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { num += (rx[i] - mx) * (ry[i] - my); dx += (rx[i] - mx) ** 2; dy += (ry[i] - my) ** 2; }
  return dx && dy ? num / Math.sqrt(dx * dy) : 0;
}
const parseDateMs = (v) => (typeof v === "string" ? Date.parse(v) : NaN);

// ------------------------------------------------- per-schema category checks
// Each returns {score, weight, detail} checks; score is 0-100.

function invariantChecks(schema, data) {
  // Extra checks beyond validate(): types/formats validate does not cover,
  // plus minPerParent (validate records it without counting it as a violation).
  let cells = 0, bad = 0;
  const badExamples = [];
  const note = (msg) => { bad++; if (badExamples.length < 5) badExamples.push(msg); };
  for (const [tname, table] of Object.entries(schema.tables)) {
    const rows = data[tname] ?? [];
    for (const [cname, col] of Object.entries(table.columns)) {
      if (col.llm) continue; // deferred; not generated in this grader
      const children = new Map();
      for (const row of rows) {
        const v = row[cname];
        if (v === null || v === undefined) continue;
        cells++;
        switch (col.type) {
          case "integer": if (!Number.isInteger(v)) note(`${tname}.${cname}: non-integer ${v}`); break;
          case "float": if (typeof v !== "number" || !Number.isFinite(v)) note(`${tname}.${cname}: non-finite float`); break;
          case "boolean": if (typeof v !== "boolean") note(`${tname}.${cname}: non-boolean`); break;
          case "string": if (typeof v !== "string" || v.length === 0) note(`${tname}.${cname}: empty/non-string`); break;
          case "date": if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v)) || Number.isNaN(parseDateMs(v))) note(`${tname}.${cname}: bad date ${v}`); break;
          case "datetime": if (Number.isNaN(parseDateMs(v))) note(`${tname}.${cname}: bad datetime ${v}`); break;
          case "uuid": if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v))) note(`${tname}.${cname}: bad uuid`); break;
          case "email": if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(v))) note(`${tname}.${cname}: bad email ${v}`); break;
        }
        if (col.ref) children.set(v, (children.get(v) ?? 0) + 1);
      }
      if (col.minPerParent !== undefined && col.ref) {
        const [pt, pc] = col.ref.split(".");
        for (const prow of data[pt] ?? []) {
          if ((children.get(prow[pc]) ?? 0) < col.minPerParent) {
            note(`${tname}.${cname}: parent ${prow[pc]} has < ${col.minPerParent} children`);
          }
        }
      }
    }
  }
  const rate = cells ? bad / cells : 0;
  return [{ score: clamp(100 - rate * 10000), weight: 10, detail: bad ? `${bad} extra-check violations, e.g. ${badExamples[0]}` : "extra type/format/minPerParent checks clean" }];
}

function distributionChecks(schema, data) {
  const checks = [];
  for (const [tname, table] of Object.entries(schema.tables)) {
    const rows = data[tname] ?? [];
    const n = rows.length;
    if (n < 5) continue;
    for (const [cname, col] of Object.entries(table.columns)) {
      if (col.llm) continue;
      const vals = rows.map((r) => r[cname]);
      const nonNull = vals.filter((v) => v !== null && v !== undefined);

      // nullRate accuracy
      if (col.nullable) {
        const p = col.nullRate ?? 0.1;
        const obs = 1 - nonNull.length / n;
        const sd = Math.sqrt(Math.max(1e-9, p * (1 - p)) / n);
        const excess = Math.max(0, Math.abs(obs - p) - 2 * sd);
        checks.push({ score: clamp(100 - excess * 500), weight: nWeight(n), detail: `${tname}.${cname} nullRate obs ${obs.toFixed(3)} vs ${p}` });
      }

      // enum / enumWeights balance (total variation, noise-adjusted)
      if (col.enum?.length && nonNull.length >= 5) {
        const weights = col.enumWeights?.length === col.enum.length
          ? col.enumWeights.map((w) => w / col.enumWeights.reduce((a, b) => a + b, 0))
          : col.enum.map(() => 1 / col.enum.length);
        const counts = new Map(col.enum.map((e) => [e, 0]));
        for (const v of nonNull) if (counts.has(v)) counts.set(v, counts.get(v) + 1);
        let tv = 0, expectedTv = 0;
        col.enum.forEach((e, i) => {
          const obs = counts.get(e) / nonNull.length;
          tv += Math.abs(obs - weights[i]);
          expectedTv += Math.sqrt((weights[i] * (1 - weights[i])) / nonNull.length) * Math.sqrt(2 / Math.PI);
        });
        tv /= 2; expectedTv /= 2;
        const excess = Math.max(0, tv - expectedTv);
        checks.push({ score: clamp(100 - excess * 250), weight: nWeight(nonNull.length), detail: `${tname}.${cname} enum TV ${tv.toFixed(3)} (noise ~${expectedTv.toFixed(3)})` });
      }

      // FK parent distribution
      if (col.ref && nonNull.length >= 10) {
        const [pt, pc] = col.ref.split(".");
        const parents = (data[pt] ?? []).map((r) => r[pc]);
        if (parents.length >= 3) {
          const idx = new Map(parents.map((p, i) => [p, i]));
          const counts = new Array(parents.length).fill(0);
          for (const v of nonNull) if (idx.has(v)) counts[idx.get(v)]++;
          if (col.distribution === "zipf") {
            // Declared semantics: "a few parents dominate", earlier parents
            // heavier. Score skew (Gini in a plausible band) + monotone decay
            // (Spearman of parent order vs children). Not tied to the exact
            // current zipf formula, so a better zipf can still win.
            const g = gini(counts);
            const giniScore = g < 0.25 ? (g / 0.25) * 100 : g > 0.9 ? clamp(100 - (g - 0.9) * 500) : 100;
            const rho = spearman(counts.map((_, i) => i), counts);
            const monoScore = clamp(-rho * 130);
            checks.push({
              score: clamp(0.5 * giniScore + 0.5 * monoScore),
              weight: nWeight(nonNull.length) * Math.min(1, parents.length / 10),
              detail: `${tname}.${cname} zipf gini ${g.toFixed(2)} spearman ${rho.toFixed(2)} (${parents.length} parents)`,
            });
          } else if (!col.unique && col.maxPerParent === undefined) {
            const exp = nonNull.length / parents.length;
            const tv = counts.reduce((a, c) => a + Math.abs(c / nonNull.length - 1 / parents.length), 0) / 2;
            const expectedTv = (parents.length / 2) * Math.sqrt(((1 / parents.length) * (1 - 1 / parents.length)) / nonNull.length) * Math.sqrt(2 / Math.PI);
            const excess = Math.max(0, tv - expectedTv);
            checks.push({ score: clamp(100 - excess * 250), weight: nWeight(nonNull.length) * 0.7, detail: `${tname}.${cname} uniform FK TV ${tv.toFixed(3)} (exp children/parent ${exp.toFixed(1)})` });
          }
        }
      }

      // numeric min/max coverage + mean (uniform is the declared default)
      if ((col.type === "integer" || col.type === "float") && col.min !== undefined && col.max !== undefined
          && Number(col.max) > Number(col.min) && nonNull.length >= 10 && !col.enum) {
        const lo = Number(col.min), hi = Number(col.max);
        const obsLo = Math.min(...nonNull), obsHi = Math.max(...nonNull);
        const coverage = (obsHi - obsLo) / (hi - lo);
        const expectedCoverage = (nonNull.length - 1) / (nonNull.length + 1);
        const covScore = clamp(Math.min(1, coverage / expectedCoverage) * 100);
        const m = mean(nonNull), mid = (lo + hi) / 2;
        const sdMean = (hi - lo) / Math.sqrt(12 * nonNull.length);
        const meanExcess = Math.max(0, Math.abs(m - mid) - 2 * sdMean) / (hi - lo);
        checks.push({ score: clamp(0.5 * covScore + 0.5 * (100 - meanExcess * 500)), weight: nWeight(nonNull.length) * 0.8, detail: `${tname}.${cname} range coverage ${coverage.toFixed(2)} mean ${m.toFixed(1)} vs mid ${mid}` });
      }
    }
  }
  return checks;
}

function realismChecks(schema, data) {
  // Only what the schema declares: after/within date-lag behaviour.
  // Fairness (design §3): bounds are the promise; shape is scored only for
  // non-degeneracy (not all-zero, not all-identical lags).
  const checks = [];
  for (const [tname, table] of Object.entries(schema.tables)) {
    const rows = data[tname] ?? [];
    for (const [cname, col] of Object.entries(table.columns)) {
      if (!col.after) continue;
      const lags = [];
      for (const row of rows) {
        const v = row[cname];
        if (v === null || v === undefined) continue;
        let src;
        if (col.after.includes(".")) {
          const [fk, srcCol] = col.after.split(".");
          const refCol = table.columns[fk];
          if (!refCol?.ref) continue;
          const [pt, pc] = refCol.ref.split(".");
          const parent = (data[pt] ?? []).find((r) => r[pc] === row[fk]);
          src = parent?.[srcCol];
        } else {
          src = row[col.after];
        }
        const lag = (parseDateMs(v) - parseDateMs(src)) / 86400000;
        if (Number.isFinite(lag)) lags.push(lag);
      }
      if (lags.length < 5) continue;
      const distinct = new Set(lags.map((l) => Math.round(l))).size;
      const distinctRatio = distinct / lags.length;
      const zeroFrac = lags.filter((l) => l === 0).length / lags.length;
      let score = clamp(distinctRatio * 160) * 0.6 + clamp(100 - Math.max(0, zeroFrac - 0.3) * 200) * 0.4;
      let detail = `${tname}.${cname} lag median ${median(lags).toFixed(0)}d distinct ${(distinctRatio * 100).toFixed(0)}% zero ${(zeroFrac * 100).toFixed(0)}%`;
      if (col.within !== undefined) {
        const meanFrac = mean(lags) / col.within;
        // Mean pinned at either bound looks degenerate; centre is not required.
        const centreScore = meanFrac < 0.05 || meanFrac > 0.95 ? 40 : 100;
        score = 0.7 * score + 0.3 * centreScore;
        detail += ` mean/within ${meanFrac.toFixed(2)}`;
      }
      checks.push({ score: clamp(score), weight: nWeight(lags.length), detail });
    }
  }
  return checks;
}

function diversityChecks(schema, data) {
  const checks = [];
  for (const [tname, table] of Object.entries(schema.tables)) {
    const rows = data[tname] ?? [];
    if (rows.length < 10) continue;
    const cols = Object.entries(table.columns).filter(([, c]) => !c.primaryKey && !c.llm).map(([n]) => n);
    if (cols.length) {
      const seen = new Set(rows.map((r) => JSON.stringify(cols.map((c) => r[c]))));
      const dupRate = 1 - seen.size / rows.length;
      checks.push({ score: clamp(100 - dupRate * 200), weight: nWeight(rows.length), detail: `${tname} duplicate-row rate ${(dupRate * 100).toFixed(1)}%` });
    }
    for (const [cname, col] of Object.entries(table.columns)) {
      if (col.type !== "string" || col.enum || col.pattern || col.unique || col.primaryKey || col.llm) continue;
      const vals = rows.map((r) => r[cname]).filter((v) => v !== null && v !== undefined);
      if (vals.length < 10) continue;
      const ratio = new Set(vals).size / vals.length;
      checks.push({ score: clamp(ratio * 115), weight: nWeight(vals.length) * 0.6, detail: `${tname}.${cname} distinct ratio ${ratio.toFixed(2)}` });
    }
  }
  return checks;
}

// ------------------------------------------------------------- edge schemas
const EDGE_SCHEMAS = {
  "edge-empty-and-single": { tables: {
    empty_t: { rows: 0, columns: { id: { type: "integer", primaryKey: true } } },
    single: { rows: 1, columns: { id: { type: "integer", primaryKey: true }, label: { type: "string" } } },
  } },
  "edge-deep-fk-chain": { tables: Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => [`level_${i}`, {
      rows: 20,
      columns: i === 0
        ? { id: { type: "integer", primaryKey: true } }
        : { id: { type: "integer", primaryKey: true }, parent_id: { type: "integer", ref: `level_${i - 1}.id` } },
    }])) },
  "edge-tight-unique-pattern": { tables: { codes: { rows: 90, columns: {
    id: { type: "integer", primaryKey: true },
    code: { type: "string", pattern: "[0-9]{2}", unique: true },
  } } } },
  "edge-min-max-per-parent": { tables: {
    parents: { rows: 10, columns: { id: { type: "integer", primaryKey: true } } },
    children: { rows: 50, columns: {
      id: { type: "integer", primaryKey: true },
      parent_id: { type: "integer", ref: "parents.id", minPerParent: 2, maxPerParent: 8 },
    } },
  } },
  "edge-nullable-extremes": { tables: { t: { rows: 200, columns: {
    id: { type: "integer", primaryKey: true },
    always_null: { type: "string", nullable: true, nullRate: 1 },
    never_null: { type: "string", nullable: true, nullRate: 0 },
    half_null: { type: "integer", min: 0, max: 100, nullable: true, nullRate: 0.5 },
  } } } },
  "edge-self-ref": { tables: { employees: { rows: 100, columns: {
    id: { type: "integer", primaryKey: true },
    manager_id: { type: "integer", ref: "employees.id", nullable: true, nullRate: 0.1 },
  } } } },
  "edge-enum-weights-skew": { tables: { t: { rows: 1000, columns: {
    id: { type: "integer", primaryKey: true },
    tier: { type: "string", enum: ["common", "rare", "very_rare"], enumWeights: [90, 9, 1] },
  } } } },
  "edge-after-within-tight": { tables: { stays: { rows: 200, columns: {
    id: { type: "integer", primaryKey: true },
    admitted: { type: "date", min: "2024-01-01", max: "2024-12-31" },
    discharged: { type: "date", after: "admitted", within: 1 },
  } } } },
  "edge-large-enum": { tables: { t: { rows: 500, columns: {
    id: { type: "integer", primaryKey: true },
    category: { type: "string", enum: Array.from({ length: 100 }, (_, i) => `cat_${i}`) },
  } } } },
  "edge-degenerate-range": { tables: { t: { rows: 50, columns: {
    id: { type: "integer", primaryKey: true },
    fixed_int: { type: "integer", min: 7, max: 7 },
    fixed_float: { type: "float", min: 1.5, max: 1.5 },
  } } } },
};

function gradeEdgeSchemas() {
  const results = [];
  for (const [name, raw] of Object.entries(EDGE_SCHEMAS)) {
    try {
      const schema = parseSchema(raw);
      const a = generate(raw, { seed: SEEDS[0], parsed: schema });
      const b = generate(raw, { seed: SEEDS[0], parsed: schema });
      if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error("non-deterministic");
      validate(schema, a);
      // Independent minPerParent check (validate does not count it).
      const inv = invariantChecks(schema, a);
      const invScore = wavg(inv) ?? 100;
      if (invScore < 100) throw new Error(inv[0].detail);
      for (const [t, table] of Object.entries(schema.tables)) {
        if ((a[t] ?? []).length !== table.rows) throw new Error(`${t}: row count ${(a[t] ?? []).length} != ${table.rows}`);
      }
      results.push({ name, pass: true, score: 100 });
    } catch (e) {
      results.push({ name, pass: false, score: 0, error: String(e.message || e).split("\n")[0] });
    }
  }
  return results;
}

// ------------------------------------------------------------- performance
function perfBenchmark() {
  // Synthetic scale schema: same for every candidate, so scores are
  // comparable. (Scaling example schemas naively is invalid: unique-pattern
  // spaces and maxPerParent caps break at 100k rows.)
  const schema = { seed: 1, tables: {
    parents: { rows: 1000, columns: {
      id: { type: "integer", primaryKey: true },
      name: { type: "string", faker: "company.name" },
    } },
    events: { rows: PERF_ROWS, columns: {
      id: { type: "integer", primaryKey: true },
      parent_id: { type: "integer", ref: "parents.id", distribution: "zipf" },
      kind: { type: "string", enum: ["alpha", "beta", "gamma", "delta"] },
      amount: { type: "float", min: 0, max: 1000 },
      occurred_on: { type: "date", min: "2023-01-01", max: "2024-12-31" },
      code: { type: "string", pattern: "[A-Z]{3}-[0-9]{4}" },
      note: { type: "string", nullable: true, nullRate: 0.3 },
    } },
  } };
  const parsed = parseSchema(schema);
  const rssBefore = process.memoryUsage().rss;
  const runs = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    const data = generate(schema, { seed: 42 + i, parsed });
    runs.push(performance.now() - t0);
    if (data.events.length !== PERF_ROWS) throw new Error("perf row count mismatch");
  }
  const ms = median(runs);
  const rssDeltaMb = Math.max(0, (process.memoryUsage().rss - rssBefore) / 1048576);
  const rps = PERF_ROWS / (ms / 1000);
  // Anchor: 20k rows/s = 50, 200k rows/s = 90 (log scale, headroom to improve).
  let score = clamp(50 + 40 * Math.log10(rps / 20000));
  if (rssDeltaMb > 512) score = clamp(score - (rssDeltaMb - 512) / 50);
  return { rows: PERF_ROWS, ms: Math.round(ms), runsMs: runs.map(Math.round), rowsPerSec: Math.round(rps), rssDeltaMb: Math.round(rssDeltaMb), score };
}

// ------------------------------------------------------------- schema grading
function loadSchemas(dir, source) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => [".yaml", ".yml", ".json"].includes(extname(f).toLowerCase()))
    .sort()
    .map((f) => ({ name: basename(f, extname(f)), source, path: join(dir, f) }));
}

function gradeSchema(entry) {
  const text = readFileSync(entry.path, "utf8");
  const raw = extname(entry.path).toLowerCase() === ".json" ? JSON.parse(text) : parseYaml(text);
  if (!raw || typeof raw !== "object" || !raw.tables) {
    return { ...entry, skipped: true, reason: "not a mockdata schema (no tables key)" };
  }
  let schema;
  try {
    schema = parseSchema(raw);
  } catch (e) {
    return { ...entry, gateFailures: [`parseSchema: ${String(e.message).split("\n")[0]}`], score: 0 };
  }
  const llm = llmColumns(schema);
  const notes = llm.length ? [`${llm.length} llm column(s) deferred (null), excluded from checks`] : [];
  const gateFailures = [];
  const perSeed = { invariants: [], distribution: [], realism: [], diversity: [] };
  const worstChecks = {};
  const realismDeclared = [];
  let genMsTotal = 0, totalRows = 0;

  for (const seed of SEEDS) {
    let data;
    try {
      const t0 = performance.now();
      data = generate(raw, { seed, parsed: schema, deferLlm: llm.length > 0 });
      genMsTotal += performance.now() - t0;
    } catch (e) {
      gateFailures.push(`seed ${seed} generate: ${String(e.message).split("\n")[0]}`);
      continue;
    }
    totalRows = Object.values(schema.tables).reduce((a, t) => a + t.rows, 0);
    try {
      validate(schema, data, { skipLlm: llm.length > 0 });
    } catch (e) {
      gateFailures.push(`seed ${seed} validate: ${String(e.message).split("\n").slice(0, 2).join(" ")}`);
    }
    // Determinism gate.
    const again = generate(raw, { seed, parsed: schema, deferLlm: llm.length > 0 });
    if (JSON.stringify(data) !== JSON.stringify(again)) gateFailures.push(`seed ${seed} determinism: same seed, different output`);
    // Row-count gate.
    for (const [t, table] of Object.entries(schema.tables)) {
      if ((data[t] ?? []).length !== table.rows) gateFailures.push(`seed ${seed} ${t}: ${(data[t] ?? []).length} rows != ${table.rows}`);
    }
    const seedChecks = {
      invariants: invariantChecks(schema, data),
      distribution: distributionChecks(schema, data),
      realism: realismChecks(schema, data),
      diversity: diversityChecks(schema, data),
    };
    realismDeclared.push(seedChecks.realism.length > 0);
    for (const [k, checks] of Object.entries(seedChecks)) {
      perSeed[k].push(wavg(checks) ?? NEUTRAL);
      if (!worstChecks[k]) {
        worstChecks[k] = [...checks].sort((a, b) => a.score - b.score).slice(0, 5)
          .map((c) => ({ score: Math.round(c.score * 10) / 10, detail: c.detail }));
      }
    }
  }

  const categories = {};
  for (const k of Object.keys(perSeed)) categories[k] = perSeed[k].length ? median(perSeed[k]) : 0;
  const result = {
    name: entry.name, source: entry.source, notes,
    realismDeclared: realismDeclared.some(Boolean),
    gateFailures, categories, worstChecks,
    genMsPerSeed: Math.round((genMsTotal / SEEDS.length) * 10) / 10,
    totalRows,
  };
  if (gateFailures.length) result.score = 0;
  return result;
}

// ---------------------------------------------------------------- main
const entries = [
  ...loadSchemas(join(ROOT, "examples"), "public"),
  ...(HELDOUT_DIR ? loadSchemas(HELDOUT_DIR, "heldout") : []),
];
if (HELDOUT_DIR && !existsSync(HELDOUT_DIR)) {
  console.error(`Held-out dir not found: ${HELDOUT_DIR}`);
  process.exit(2);
}
const graded = entries.map(gradeSchema);
const scored = graded.filter((g) => !g.skipped);
const edge = gradeEdgeSchemas();
const perf = DO_PERF ? perfBenchmark() : null;

// Global categories: mean across scored schemas (median is over seeds, per
// design; mean across schemas keeps weak schemas visible). Gate-failed
// schemas count as 0. Realism averages only schemas that declare it.
const catScore = (key, filter = () => true) => {
  const xs = scored.filter(filter).map((g) => (g.gateFailures?.length ? 0 : g.categories[key]));
  return xs.length ? mean(xs) : NEUTRAL;
};
const categories = {
  invariants: catScore("invariants"),
  distribution: catScore("distribution"),
  realism: scored.some((g) => g.realismDeclared) ? catScore("realism", (g) => g.realismDeclared) : NEUTRAL,
  diversity: catScore("diversity"),
  performance: perf ? perf.score : NEUTRAL,
  robustness: mean(edge.map((e) => e.score)),
};
const total = Object.entries(WEIGHTS).reduce((a, [k, w]) => a + categories[k] * w, 0) / 100;
const gateFailureCount = scored.reduce((a, g) => a + (g.gateFailures?.length ?? 0), 0) + edge.filter((e) => !e.pass).length;

const report = {
  grader: "mockdata-rsi phase0",
  seeds: SEEDS,
  heldout: HELDOUT_DIR ? { dir: HELDOUT_DIR, schemas: scored.filter((g) => g.source === "heldout").length } : null,
  weights: WEIGHTS,
  categories: Object.fromEntries(Object.entries(categories).map(([k, v]) => [k, Math.round(v * 10) / 10])),
  total: Math.round(total * 10) / 10,
  gateFailures: gateFailureCount,
  schemas: graded.map((g) => g.skipped
    ? { name: g.name, source: g.source, skipped: true, reason: g.reason }
    : {
        name: g.name, source: g.source, notes: g.notes, realismDeclared: g.realismDeclared,
        gateFailures: g.gateFailures,
        categories: Object.fromEntries(Object.entries(g.categories).map(([k, v]) => [k, Math.round(v * 10) / 10])),
        genMsPerSeed: g.genMsPerSeed, totalRows: g.totalRows, worstChecks: g.worstChecks,
        ...(g.score !== undefined ? { score: g.score } : {}),
      }),
  edge,
  perf,
};

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const fmt = (x) => (x === undefined ? "  -  " : x.toFixed(1).padStart(5));
  console.log(`mockdata RSI grader (Phase 0) — seeds ${SEEDS.join(", ")}${HELDOUT_DIR ? `, held-out: ${HELDOUT_DIR}` : ", no held-out dir"}`);
  console.log("");
  console.log("schema                        src      inv   dist  real  div   ms/seed  gates");
  for (const g of report.schemas) {
    if (g.skipped) { console.log(`${g.name.padEnd(28)} ${g.source.padEnd(8)} skipped: ${g.reason}`); continue; }
    console.log(
      `${g.name.padEnd(28)} ${g.source.padEnd(8)} ${fmt(g.categories.invariants)} ${fmt(g.categories.distribution)} ${fmt(g.categories.realism)}${g.realismDeclared ? " " : "*"} ${fmt(g.categories.diversity)} ${String(g.genMsPerSeed).padStart(7)}  ${g.gateFailures.length || "-"}`,
    );
    for (const note of g.notes) console.log(`  note: ${note}`);
    for (const f of g.gateFailures) console.log(`  GATE FAIL: ${f}`);
  }
  console.log("  (* realism neutral: schema declares no after/within lag)");
  console.log("");
  console.log(`edge/robustness: ${edge.filter((e) => e.pass).length}/${edge.length} pass`);
  for (const e of edge.filter((e) => !e.pass)) console.log(`  EDGE FAIL ${e.name}: ${e.error}`);
  if (perf) console.log(`perf: ${perf.rows} rows in ${perf.ms} ms median (${perf.rowsPerSec} rows/s, runs ${perf.runsMs.join("/")}), RSS delta ~${perf.rssDeltaMb} MB`);
  console.log("");
  for (const [k, w] of Object.entries(WEIGHTS)) {
    console.log(`  ${k.padEnd(14)} ${categories[k].toFixed(1).padStart(5)}  (weight ${w})`);
  }
  console.log(`  ${"TOTAL".padEnd(14)} ${total.toFixed(1).padStart(5)}  / 100   gate failures: ${gateFailureCount}`);
}

if (STRICT && gateFailureCount > 0) process.exit(1);

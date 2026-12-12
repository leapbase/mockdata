#!/usr/bin/env node
/**
 * Infer-accuracy grader for the mockdata RSI loop (docs/rsi/infer-loop-design.md).
 *
 * Deterministic, no LLM judge. Round-trip fidelity: original schema ->
 * generate seeded sample data (core) -> inferFromSamples (@mockdata/inputs)
 * -> score inferred schema against the original. Plus built-in direct-input
 * cases for the other infer surfaces (JSON Schema/OpenAPI, CSV textual
 * samples, DB catalog) under "robustness".
 *
 * Sample size: example schemas are scaled by a common factor (<=10x) so the
 * smallest non-empty table reaches ~60 rows; inference from 5 rows cannot
 * fairly be scored on enums/null rates/date rules. If scaled generation
 * fails (unique-pattern space, maxPerParent caps), the factor is reduced.
 *
 * Hard gates per schema (fail = schema categories 0, reason reported):
 *   original generates, infer succeeds, infer is deterministic (same sample
 *   twice = identical schema JSON), inferred schema parseSchema()s.
 * Regeneration (inferred schema generates + validate() passes) is scored in
 * its own category, not gated: the baseline fails it on some schemas
 * (spurious unique), and gating would abort the loop instead of giving a
 * gradient to climb. See design doc.
 *
 * Categories (weights): structure 15, types 20, constraints 20,
 * relationships 20, regeneration 15, robustness 10. Total 0-100.
 * Fairness: only semantics the original schema declares are scored; llm
 * columns (deferred/null in samples) and always-null columns are excluded.
 *
 * Usage:
 *   node scripts/rsi/infer-grader.mjs [--json] [--strict] [--seeds N]
 *                                     [--seed-base N] [--heldout <dir>]
 * Requires packages/core and packages/inputs built.
 * Exit code is non-zero on gate failure only with --strict.
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, basename, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const requireFromInputs = createRequire(join(ROOT, "packages", "inputs", "package.json"));
let parseYaml;
try {
  ({ parse: parseYaml } = requireFromInputs("yaml"));
} catch {
  console.error("Cannot resolve `yaml` via packages/inputs. Run `npm install` first.");
  process.exit(2);
}
let core, inputs;
try {
  core = await import(join(ROOT, "packages", "core", "dist", "index.js"));
  inputs = await import(join(ROOT, "packages", "inputs", "dist", "index.js"));
} catch (e) {
  console.error(`Cannot load dist (${e.message}). Build first: npx tsc -p packages/core && npx tsc -p packages/inputs`);
  process.exit(2);
}
const { generate, parseSchema, validate, llmColumns } = core;
const { inferFromSamples, fromJsonSchema, catalogToSchema, parseSample } = inputs;

// ---------------------------------------------------------------- args
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => {
  const i = args.indexOf(n);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d;
};
const JSON_OUT = flag("--json");
const STRICT = flag("--strict");
const N_SEEDS = Math.max(1, parseInt(opt("--seeds", "3"), 10) || 3);
const SEED_BASE = parseInt(opt("--seed-base", "1000"), 10) || 1000;
const SEEDS = Array.from({ length: N_SEEDS }, (_, i) => SEED_BASE + i * 7919);
const HELDOUT_DIR = opt("--heldout", process.env.MOCKDATA_RSI_HELDOUT_DIR || null);

const WEIGHTS = { structure: 15, types: 20, constraints: 20, relationships: 20, regeneration: 15, robustness: 10 };
const NEUTRAL = 75;

// ---------------------------------------------------------------- helpers
const clamp = (x, lo = 0, hi = 100) => Math.min(hi, Math.max(lo, x));
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
function wavg(checks) {
  const cs = checks.filter((c) => c && Number.isFinite(c.score) && c.weight > 0);
  if (!cs.length) return null;
  return cs.reduce((a, c) => a + c.score * c.weight, 0) / cs.reduce((a, c) => a + c.weight, 0);
}
const f1 = (tp, fp, fn) => (tp === 0 ? (fp + fn === 0 ? 100 : 0) : (200 * tp) / (2 * tp + fp + fn));
const key = (v) => `${typeof v}:${String(v)}`;

// ---------------------------------------------------------- column scoring
function typeScore(orig, inf) {
  if (orig === inf) return 100;
  const partial = {
    "integer>float": 50, "float>integer": 40, "date>datetime": 60, "datetime>date": 50,
    "email>string": 40, "uuid>string": 40, "string>email": 30, "string>uuid": 20,
    "boolean>string": 30, "integer>string": 20, "float>string": 20, "date>string": 20, "datetime>string": 20,
  };
  return partial[`${orig}>${inf}`] ?? 0;
}

function boundScore(origLo, origHi, infLo, infHi, isDate) {
  // Inferred bounds are sample extremes, so they sit inside the true range;
  // score closeness relative to range, missing bound = partial credit.
  const num = (v) => (isDate ? Date.parse(String(v)) : Number(v));
  const lo = num(origLo), hi = num(origHi);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return null;
  const err = (inf, orig) => (inf === undefined ? 0.35 : Math.min(1, Math.abs(num(inf) - orig) / (hi - lo)));
  return clamp(100 - ((err(infLo, lo) + err(infHi, hi)) / 2) * 220);
}

function scoreSchemaPair(orig, inf, sample) {
  const checks = { structure: [], types: [], constraints: [], relationships: [] };
  const push = (cat, score, weight, detail) => checks[cat].push({ score: clamp(score), weight, detail });

  // structure: table/column recovery F1 + row counts
  const origTables = Object.keys(orig.tables).filter((t) => orig.tables[t].rows > 0);
  const infTables = Object.keys(inf.tables ?? {});
  const tpT = origTables.filter((t) => infTables.includes(t)).length;
  push("structure", f1(tpT, infTables.length - tpT, origTables.length - tpT), 3,
    `tables recovered ${tpT}/${origTables.length}${infTables.length > tpT ? ` (+${infTables.length - tpT} extra)` : ""}`);
  let tpC = 0, origCols = 0, infCols = 0;
  for (const t of origTables) {
    const oc = Object.keys(orig.tables[t].columns).filter((c) => !orig.tables[t].columns[c].llm && (orig.tables[t].columns[c].nullRate ?? 0) < 0.99);
    const ic = Object.keys(inf.tables[t]?.columns ?? {});
    origCols += oc.length; infCols += ic.length;
    tpC += oc.filter((c) => ic.includes(c)).length;
    const sampleRows = sample[t]?.length ?? 0;
    const infRows = inf.tables[t]?.rows;
    if (infRows !== undefined && sampleRows > 0) {
      push("structure", infRows === sampleRows ? 100 : clamp(100 - Math.abs(Math.log2(infRows / sampleRows)) * 60), 0.5,
        `${t} rows inferred ${infRows} vs sample ${sampleRows}`);
    }
  }
  push("structure", f1(tpC, infCols - tpC, origCols - tpC), 3, `columns recovered ${tpC}/${origCols}`);

  for (const t of origTables) {
    for (const [c, col] of Object.entries(orig.tables[t].columns)) {
      if (col.llm || (col.nullRate ?? 0) >= 0.99) continue;
      const ic = inf.tables[t]?.columns?.[c];
      const where = `${t}.${c}`;
      if (!ic) {
        push("types", 0, 1, `${where} missing (type ${col.type})`);
        continue;
      }
      push("types", typeScore(col.type, ic.type), 1,
        ic.type === col.type ? `${where} type ${col.type}` : `${where} type ${col.type} -> ${ic.type}`);
      // primary key / unique
      if (col.primaryKey) {
        push("types", ic.primaryKey ? 100 : ic.unique ? 60 : 0, 1,
          `${where} primaryKey ${ic.primaryKey ? "recovered" : ic.unique ? "as unique only" : "lost"}`);
      } else if (ic.primaryKey) {
        push("types", 0, 1, `${where} spurious primaryKey`);
      } else if (col.unique || ic.unique) {
        push("types", col.unique && ic.unique ? 100 : col.unique ? 50 : 40, 0.8,
          `${where} unique ${!!col.unique} -> ${!!ic.unique}`);
      }
      // enum (+ weights)
      if (col.enum?.length || ic.enum?.length) {
        const o = new Set((col.enum ?? []).map(key));
        const i = new Set((ic.enum ?? []).map(key));
        const tp = [...o].filter((v) => i.has(v)).length;
        push("constraints", f1(tp, i.size - tp, o.size - tp), 1.2,
          `${where} enum ${col.enum ? `[${col.enum.join(",")}]` : "none"} -> ${ic.enum ? `[${ic.enum.join(",")}]` : "none"}`);
        if (col.enumWeights?.length) {
          if (ic.enumWeights?.length === col.enum.length && ic.enum?.length === col.enum.length) {
            const norm = (ws) => ws.map((w) => w / ws.reduce((a, b) => a + b, 0));
            const ow = norm(col.enumWeights);
            const iwByVal = new Map(ic.enum.map((v, idx) => [key(v), norm(ic.enumWeights)[idx]]));
            const tv = col.enum.reduce((a, v, idx) => a + Math.abs((iwByVal.get(key(v)) ?? 0) - ow[idx]), 0) / 2;
            push("constraints", clamp(100 - tv * 200), 0.8, `${where} enumWeights TV ${tv.toFixed(2)}`);
          } else {
            push("constraints", 25, 0.8, `${where} enumWeights lost`);
          }
        }
      }
      // nullable / nullRate
      if (col.nullable || ic.nullable) {
        const oRate = col.nullable ? (col.nullRate ?? 0.1) : 0;
        const iRate = ic.nullable ? (ic.nullRate ?? 0.1) : 0;
        const score = col.nullable && ic.nullable
          ? clamp(100 - Math.abs(oRate - iRate) * 400)
          : col.nullable ? 30 : 50;
        push("constraints", score, 0.8, `${where} nullable ${!!col.nullable}(${oRate}) -> ${!!ic.nullable}(${iRate})`);
      }
      // bounds (skip where another mechanism owns the range)
      const isDate = col.type === "date" || col.type === "datetime";
      if ((col.min !== undefined || col.max !== undefined) && !col.ref && !col.primaryKey && !col.enum) {
        const s = boundScore(col.min, col.max, ic.min, col.after ? col.max : ic.max, isDate);
        if (s !== null) push("constraints", s, 0.8, `${where} bounds [${col.min},${col.max}] -> [${ic.min},${ic.max}]`);
      }
      // pattern
      if (col.pattern || ic.pattern) {
        let score, detail;
        if (col.pattern && ic.pattern === col.pattern) { score = 100; detail = `${where} pattern exact`; }
        else if (col.pattern && ic.pattern) { score = 70; detail = `${where} pattern ${col.pattern} -> ${ic.pattern} (approx)`; }
        else if (col.pattern) { score = ic.unique ? 20 : 0; detail = `${where} pattern ${col.pattern} lost`; }
        else { score = 40; detail = `${where} spurious pattern ${ic.pattern}`; }
        push("constraints", score, 1, detail);
      }
      // faker hint: only name-guessable hints are fair to expect; score exact
      // match when original declares one, small weight (values cannot prove it).
      if (col.faker) {
        push("constraints", ic.faker === col.faker ? 100 : ic.faker ? 40 : 30, 0.3,
          `${where} faker ${col.faker} -> ${ic.faker ?? "none"}`);
      }
      // relationships
      if (col.ref || ic.ref) {
        let score, detail;
        if (col.ref && ic.ref === col.ref) { score = 100; detail = `${where} ref ${col.ref}`; }
        else if (col.ref && ic.ref && ic.ref.split(".")[0] === col.ref.split(".")[0]) { score = 50; detail = `${where} ref ${col.ref} -> ${ic.ref} (same table)`; }
        else if (col.ref) { score = 0; detail = `${where} ref ${col.ref} -> ${ic.ref ?? "none"}`; }
        else { score = 0; detail = `${where} spurious ref ${ic.ref}`; }
        push("relationships", score, 1.5, detail);
        if (col.ref && ic.ref === col.ref) {
          const oDist = col.distribution ?? "uniform";
          const iDist = ic.distribution ?? "uniform";
          push("relationships", oDist === iDist ? 100 : 40, 0.7, `${where} distribution ${oDist} -> ${iDist}`);
        }
      }
      for (const cap of ["maxPerParent", "minPerParent"]) {
        if (col[cap] !== undefined || ic[cap] !== undefined) {
          const score = col[cap] !== undefined && ic[cap] !== undefined
            ? clamp(100 - Math.abs(Math.log2(ic[cap] / col[cap])) * 70)
            : col[cap] !== undefined ? 30 : 50;
          push("relationships", score, 0.6, `${where} ${cap} ${col[cap] ?? "none"} -> ${ic[cap] ?? "none"}`);
        }
      }
      if (col.after || ic.after) {
        const score = col.after && ic.after === col.after ? 100 : col.after && ic.after ? 40 : col.after ? 0 : 30;
        push("relationships", score, 1, `${where} after ${col.after ?? "none"} -> ${ic.after ?? "none"}`);
      }
      if (col.within !== undefined || ic.within !== undefined) {
        const score = col.within !== undefined && ic.within !== undefined
          ? clamp(100 - Math.abs(Math.log2(ic.within / col.within)) * 60)
          : col.within !== undefined ? 30 : 50;
        push("relationships", score, 0.6, `${where} within ${col.within ?? "none"} -> ${ic.within ?? "none"}`);
      }
    }
  }
  return checks;
}

// ------------------------------------------------------------- regeneration
function regenerationChecks(orig, inf, sample, seed) {
  const checks = [];
  let parsed;
  try {
    parsed = parseSchema(inf);
  } catch (e) {
    return [{ score: 0, weight: 3, detail: `inferred schema does not parse: ${String(e.message).split("\n")[0]}` }];
  }
  let data;
  try {
    data = generate(inf, { seed: seed + 4242, parsed, deferLlm: llmColumns(parsed).length > 0 });
    validate(parsed, data, { skipLlm: llmColumns(parsed).length > 0 });
    checks.push({ score: 100, weight: 3, detail: "inferred schema generates + validate() passes" });
  } catch (e) {
    checks.push({ score: 0, weight: 3, detail: `regeneration failed: ${String(e.message).split("\n").slice(0, 2).join(" ")}` });
    return checks;
  }
  // Fidelity of regenerated data vs the sample it was inferred from.
  for (const [t, table] of Object.entries(orig.tables)) {
    const sRows = sample[t] ?? [];
    const rRows = data[t] ?? [];
    if (!sRows.length || !rRows.length) continue;
    for (const [c, col] of Object.entries(table.columns)) {
      if (col.llm || col.primaryKey) continue;
      const sVals = sRows.map((r) => r[c]);
      const rVals = rRows.map((r) => r[c]);
      const sNull = sVals.filter((v) => v === null || v === undefined).length / sVals.length;
      const rNull = rVals.filter((v) => v === null || v === undefined).length / rVals.length;
      if (sNull > 0 || rNull > 0) {
        checks.push({ score: clamp(100 - Math.abs(sNull - rNull) * 400), weight: 0.4, detail: `${t}.${c} regen nullRate ${rNull.toFixed(2)} vs sample ${sNull.toFixed(2)}` });
      }
      if (col.enum?.length) {
        const dist = (vals) => {
          const m = new Map(col.enum.map((e) => [key(e), 0]));
          let n = 0;
          for (const v of vals) if (v !== null && v !== undefined && m.has(key(v))) { m.set(key(v), m.get(key(v)) + 1); n++; }
          return col.enum.map((e) => (n ? m.get(key(e)) / n : 0));
        };
        const sd = dist(sVals), rd = dist(rVals);
        const tv = sd.reduce((a, p, i) => a + Math.abs(p - rd[i]), 0) / 2;
        checks.push({ score: clamp(100 - tv * 200), weight: 0.6, detail: `${t}.${c} regen enum TV ${tv.toFixed(2)}` });
      }
      if ((col.type === "integer" || col.type === "float") && col.min !== undefined && col.max !== undefined && Number(col.max) > Number(col.min)) {
        const nums = (vals) => vals.filter((v) => typeof v === "number");
        const sn = nums(sVals), rn = nums(rVals);
        if (sn.length >= 10 && rn.length >= 10) {
          const range = Number(col.max) - Number(col.min);
          const meanErr = Math.abs(mean(sn) - mean(rn)) / range;
          checks.push({ score: clamp(100 - meanErr * 300), weight: 0.4, detail: `${t}.${c} regen mean err ${(meanErr * 100).toFixed(1)}% of range` });
        }
      }
    }
  }
  return checks;
}

// ------------------------------------------------------- direct-input cases
function directCases() {
  const cases = [];
  const run = (name, fn) => {
    try {
      const { score, detail } = fn();
      cases.push({ name, pass: score >= 100, score: clamp(score), detail });
    } catch (e) {
      cases.push({ name, pass: false, score: 0, detail: `threw: ${String(e.message).split("\n")[0]}` });
    }
  };
  const expect = (cond, detail) => ({ score: cond ? 100 : 0, detail });

  run("direct-empty-input", () => {
    try { inferFromSamples({}); return expect(false, "empty input did not throw"); }
    catch { return expect(true, "empty input throws InferError"); }
  });
  run("direct-single-row", () => {
    const { schema } = inferFromSamples({ t: [{ id: 1, label: "x" }] });
    return expect(schema.tables.t?.columns.id?.type === "integer", "single row infers integer id");
  });
  run("direct-all-null-column", () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, ghost: null, v: i % 3 }));
    const { schema, warnings } = inferFromSamples({ t: rows });
    return expect(!schema.tables.t.columns.ghost && warnings.some((w) => w.includes("ghost")), "all-null column skipped with warning");
  });
  run("direct-nested-values", () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, payload: { a: i } }));
    const { schema } = inferFromSamples({ t: rows });
    return expect(!schema.tables.t.columns.payload, "nested object column skipped");
  });
  run("direct-csv-textual", () => {
    const csv = "id,amount,active,joined\n" + Array.from({ length: 40 }, (_, i) =>
      `${i + 1},${(i * 1.5).toFixed(2)},${i % 2 === 0},2024-01-${String((i % 28) + 1).padStart(2, "0")}`).join("\n");
    const tables = parseSample(csv, "t.csv");
    const { schema } = inferFromSamples(tables, { textual: true });
    const c = schema.tables.t.columns;
    const ok = c.id.type === "integer" && c.amount.type === "float" && c.active.type === "boolean" && c.joined.type === "date";
    return { score: ok ? 100 : 40, detail: `csv types id=${c.id.type} amount=${c.amount.type} active=${c.active.type} joined=${c.joined.type}` };
  });
  run("direct-jsonschema", () => {
    const doc = { $defs: {
      Author: { type: "object", required: ["id", "name"], properties: {
        id: { type: "integer" }, name: { type: "string" },
        email: { type: "string", format: "email" },
        bio: { anyOf: [{ type: "string" }, { type: "null" }] } } },
      Book: { type: "object", required: ["id", "author_id", "genre"], properties: {
        id: { type: "integer" }, author_id: { type: "integer" },
        genre: { type: "string", enum: ["fiction", "poetry"] },
        isbn: { type: "string", pattern: "^[0-9]{3}-[0-9]{10}$" },
        price: { type: "number", minimum: 1, maximum: 99 } } },
    } };
    const { schema } = fromJsonSchema(doc);
    const book = schema.tables.Book?.columns ?? {};
    const author = schema.tables.Author?.columns ?? {};
    const parts = [
      book.author_id?.ref === "Author.id", JSON.stringify(book.genre?.enum) === JSON.stringify(["fiction", "poetry"]),
      book.isbn?.pattern === "[0-9]{3}-[0-9]{10}", book.price?.min === 1 && book.price?.max === 99,
      author.email?.type === "email", author.bio?.nullable === true, author.id?.primaryKey === true,
    ];
    return { score: (parts.filter(Boolean).length / parts.length) * 100, detail: `jsonschema ${parts.filter(Boolean).length}/${parts.length} expectations` };
  });
  run("direct-openapi-petstore", () => {
    const path = join(ROOT, "examples", "petstore-openapi.yaml");
    if (!existsSync(path)) return expect(false, "petstore example missing");
    const { schema } = fromJsonSchema(parseYaml(readFileSync(path, "utf8")));
    const parts = [
      schema.tables.Pet?.columns.owner_id?.ref === "Owner.id",
      schema.tables.Visit?.columns.pet_id?.ref === "Pet.id",
      schema.tables.Pet?.columns.species?.enum?.length === 4,
      schema.tables.Owner?.columns.email?.type === "email",
      schema.tables.Visit?.rows === 200,
    ];
    return { score: (parts.filter(Boolean).length / parts.length) * 100, detail: `petstore ${parts.filter(Boolean).length}/${parts.length} expectations` };
  });
  run("direct-db-catalog", () => {
    const { schema } = catalogToSchema([
      { name: "users", primaryKey: ["id"], uniques: [["email"]], foreignKeys: [], columns: [
        { name: "id", dataType: "bigint", nullable: false },
        { name: "email", dataType: "character varying", nullable: false },
        { name: "status", dataType: "USER-DEFINED", nullable: true, enumValues: ["active", "banned"] },
        { name: "created_at", dataType: "timestamp with time zone", nullable: false } ] },
      { name: "posts", primaryKey: ["id"], uniques: [], foreignKeys: [{ columns: ["author_id"], refTable: "users", refColumns: ["id"] }], columns: [
        { name: "id", dataType: "integer", nullable: false },
        { name: "author_id", dataType: "bigint", nullable: false },
        { name: "score", dataType: "numeric", nullable: true } ] },
    ]);
    const u = schema.tables.users?.columns ?? {};
    const p = schema.tables.posts?.columns ?? {};
    const parts = [
      u.id?.primaryKey === true, u.email?.unique === true, u.email?.type === "email",
      JSON.stringify(u.status?.enum) === JSON.stringify(["active", "banned"]),
      u.created_at?.type === "datetime", p.author_id?.ref === "users.id", p.score?.type === "float",
    ];
    return { score: (parts.filter(Boolean).length / parts.length) * 100, detail: `catalog ${parts.filter(Boolean).length}/${parts.length} expectations` };
  });
  run("direct-large-sample", () => {
    const rows = Array.from({ length: 20000 }, (_, i) => ({ id: i + 1, grp: ["a", "b", "c"][i % 3], v: i % 97 }));
    const t0 = performance.now();
    const { schema } = inferFromSamples({ t: rows });
    const ms = Math.round(performance.now() - t0);
    return { score: schema.tables.t.columns.grp.enum ? 100 : 50, detail: `20k rows inferred in ${ms} ms` };
  });
  return cases;
}

// ------------------------------------------------------------- schema grading
function loadSchemas(dir, source) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => [".yaml", ".yml", ".json"].includes(extname(f).toLowerCase()))
    .sort()
    .map((f) => ({ name: basename(f, extname(f)), source, path: join(dir, f) }));
}

function scaledGenerate(raw, orig, seed) {
  const rows = Object.values(orig.tables).map((t) => t.rows).filter((r) => r > 0);
  const target = Math.min(10, Math.max(1, Math.ceil(60 / Math.min(...rows))));
  const factors = [...new Set([target, Math.ceil(target / 2), 1])];
  let lastErr;
  for (const factor of factors) {
    const scaled = structuredClone(raw);
    for (const t of Object.values(scaled.tables)) t.rows *= factor;
    try {
      const data = generate(scaled, { seed, deferLlm: llmColumns(orig).length > 0 });
      return { data, factor };
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

function gradeSchema(entry) {
  const text = readFileSync(entry.path, "utf8");
  const raw = extname(entry.path).toLowerCase() === ".json" ? JSON.parse(text) : parseYaml(text);
  if (!raw || typeof raw !== "object" || !raw.tables) {
    return { ...entry, skipped: true, reason: "not a mockdata schema (no tables key)" };
  }
  let orig;
  try {
    orig = parseSchema(raw);
  } catch (e) {
    return { ...entry, gateFailures: [`parseSchema: ${String(e.message).split("\n")[0]}`], categories: {}, worstChecks: {} };
  }
  const gateFailures = [];
  const perSeed = { structure: [], types: [], constraints: [], relationships: [], regeneration: [] };
  const worstChecks = {};
  let scaleFactor = null;

  for (const seed of SEEDS) {
    let sample;
    try {
      ({ data: sample, factor: scaleFactor } = scaledGenerate(raw, orig, seed));
    } catch (e) {
      gateFailures.push(`seed ${seed} sample generate: ${String(e.message).split("\n")[0]}`);
      continue;
    }
    let result;
    try {
      result = inferFromSamples(sample);
    } catch (e) {
      gateFailures.push(`seed ${seed} infer: ${String(e.message).split("\n")[0]}`);
      continue;
    }
    const again = inferFromSamples(sample);
    if (JSON.stringify(result.schema) !== JSON.stringify(again.schema)) {
      gateFailures.push(`seed ${seed} determinism: same sample, different inferred schema`);
    }
    try {
      parseSchema(result.schema);
    } catch (e) {
      gateFailures.push(`seed ${seed} inferred parseSchema: ${String(e.message).split("\n")[0]}`);
    }
    const checks = scoreSchemaPair(orig, result.schema, sample);
    checks.regeneration = regenerationChecks(orig, result.schema, sample, seed);
    for (const [k, cs] of Object.entries(checks)) {
      perSeed[k].push(wavg(cs) ?? NEUTRAL);
      if (!worstChecks[k]) {
        worstChecks[k] = [...cs].sort((a, b) => a.score - b.score).slice(0, 6)
          .map((c) => ({ score: Math.round(c.score * 10) / 10, detail: c.detail }));
      }
    }
  }
  const categories = {};
  for (const k of Object.keys(perSeed)) categories[k] = perSeed[k].length ? median(perSeed[k]) : 0;
  return { name: entry.name, source: entry.source, gateFailures, categories, worstChecks, scaleFactor };
}

// ---------------------------------------------------------------- main
if (HELDOUT_DIR && !existsSync(HELDOUT_DIR)) {
  console.error(`Held-out dir not found: ${HELDOUT_DIR}`);
  process.exit(2);
}
const entries = [
  ...loadSchemas(join(ROOT, "examples"), "public"),
  ...(HELDOUT_DIR ? loadSchemas(HELDOUT_DIR, "heldout") : []),
];
const graded = entries.map(gradeSchema);
const scored = graded.filter((g) => !g.skipped);
const direct = directCases();

const catScore = (keyName) => {
  const xs = scored.map((g) => (g.gateFailures?.length ? 0 : g.categories[keyName] ?? NEUTRAL));
  return xs.length ? mean(xs) : NEUTRAL;
};
const categories = {
  structure: catScore("structure"),
  types: catScore("types"),
  constraints: catScore("constraints"),
  relationships: catScore("relationships"),
  regeneration: catScore("regeneration"),
  robustness: mean(direct.map((d) => d.score)),
};
const total = Object.entries(WEIGHTS).reduce((a, [k, w]) => a + categories[k] * w, 0) / 100;
const gateFailureCount = scored.reduce((a, g) => a + (g.gateFailures?.length ?? 0), 0);

const report = {
  grader: "mockdata-rsi infer",
  seeds: SEEDS,
  heldout: HELDOUT_DIR ? { dir: HELDOUT_DIR, schemas: scored.filter((g) => g.source === "heldout").length } : null,
  weights: WEIGHTS,
  categories: Object.fromEntries(Object.entries(categories).map(([k, v]) => [k, Math.round(v * 10) / 10])),
  total: Math.round(total * 10) / 10,
  gateFailures: gateFailureCount,
  schemas: graded.map((g) => g.skipped
    ? { name: g.name, source: g.source, skipped: true, reason: g.reason }
    : {
        name: g.name, source: g.source, scaleFactor: g.scaleFactor, gateFailures: g.gateFailures,
        categories: Object.fromEntries(Object.entries(g.categories).map(([k, v]) => [k, Math.round(v * 10) / 10])),
        worstChecks: g.worstChecks,
      }),
  direct,
  // Orchestrator compatibility: same field names as grader.mjs.
  edge: direct.map((d) => ({ name: d.name, pass: d.pass, score: d.score })),
  perf: null,
};

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const fmt = (x) => (x === undefined ? "  -  " : x.toFixed(1).padStart(5));
  console.log(`mockdata RSI infer grader — seeds ${SEEDS.join(", ")}${HELDOUT_DIR ? `, held-out: ${HELDOUT_DIR}` : ", no held-out dir"}`);
  console.log("");
  console.log("schema                        src      struct types constr relat regen scale gates");
  for (const g of report.schemas) {
    if (g.skipped) { console.log(`${g.name.padEnd(28)} ${g.source.padEnd(8)} skipped: ${g.reason}`); continue; }
    const c = g.categories;
    console.log(`${g.name.padEnd(28)} ${g.source.padEnd(8)} ${fmt(c.structure)} ${fmt(c.types)} ${fmt(c.constraints)} ${fmt(c.relationships)} ${fmt(c.regeneration)}  x${g.scaleFactor ?? "-"}   ${g.gateFailures.length || "-"}`);
    for (const f of g.gateFailures) console.log(`  GATE FAIL: ${f}`);
  }
  console.log("");
  console.log(`direct-input cases: ${direct.filter((d) => d.pass).length}/${direct.length} full pass`);
  for (const d of direct) console.log(`  ${d.name}: ${d.score.toFixed(0)} — ${d.detail}`);
  console.log("");
  for (const [k, w] of Object.entries(WEIGHTS)) {
    console.log(`  ${k.padEnd(14)} ${categories[k].toFixed(1).padStart(5)}  (weight ${w})`);
  }
  console.log(`  ${"TOTAL".padEnd(14)} ${total.toFixed(1).padStart(5)}  / 100   gate failures: ${gateFailureCount}`);
}

if (STRICT && gateFailureCount > 0) process.exit(1);

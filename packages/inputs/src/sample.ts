import { MAX_COLUMNS, MAX_TABLES } from "@mockdata/core";
import {
  breakRefCycles,
  DEFAULT_ROWS,
  fakerHint,
  finalize,
  foreignKeyBase,
  HIERARCHY_ROLES,
  InferError,
  isPersonTable,
  nameTokens,
  parentCandidates,
  PERSON_ROLES,
  safeColumnName,
  safeTableName,
  SELF_REF_BASES,
  singular,
  singularTokens,
  uniqueName,
  type ColumnDoc,
  type InferOptions,
  type InferResult,
  type KeyInfo,
  type SchemaDoc,
} from "./common.js";
import { inferPattern } from "./infer-pattern.js";

export type SampleRow = Record<string, unknown>;
export type SampleFormat = "csv" | "json" | "ndjson";

/** Minimal RFC 4180 CSV parser: quoted fields, "" escapes, CRLF, newlines inside quotes. */
export function parseCsv(input: string): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  const n = text.length;
  let i = 0;
  // Slice-based (no per-character +=): fields are cut out with indexOf/slice.
  // Quoted fields still start only at a field start, "" is an escaped quote,
  // and anything after a closing quote up to the next delimiter is literal,
  // exactly as the previous char-by-char parser behaved.
  const consumeNewline = () => {
    if (text[i] === "\r" && text[i + 1] === "\n") i += 2;
    else i++;
  };
  // Each delimiter's next position is remembered and only searched again once the cursor has passed it. Searching
  // from every field made a file with no "\r" at all (any Unix CSV) quadratic: 80,000 rows took 16 s.
  const DELIMITERS = [",", "\n", "\r"] as const;
  const cached = [-2, -2, -2]; // -2 = not searched yet, -1 = does not occur again
  const nextDelimiter = (from: number): number => {
    let end = n;
    for (let k = 0; k < 3; k++) {
      let at = cached[k]!;
      if (at !== -1 && at < from) at = cached[k] = text.indexOf(DELIMITERS[k]!, from);
      if (at !== -1 && at < end) end = at;
    }
    return end;
  };

  while (i < n) {
    // A bare line ending is an empty line, not an empty row.
    if (text[i] === "\n" || text[i] === "\r") {
      consumeNewline();
      continue;
    }
    const row: string[] = [];
    for (;;) {
      let field: string;
      if (text[i] === '"') {
        const parts: string[] = [];
        let j = i + 1;
        let closed = -1;
        for (;;) {
          const q = text.indexOf('"', j);
          if (q === -1) throw new InferError("CSV has an unterminated quoted field");
          if (text[q + 1] === '"') {
            parts.push(text.slice(j, q), '"');
            j = q + 2;
          } else {
            parts.push(text.slice(j, q));
            closed = q;
            break;
          }
        }
        i = closed + 1;
        const end = nextDelimiter(i);
        if (end > i) parts.push(text.slice(i, end));
        i = end;
        field = parts.join("");
      } else {
        const end = nextDelimiter(i);
        field = text.slice(i, end);
        i = end;
      }
      row.push(field);
      if (i >= n) {
        rows.push(row);
        return rows;
      }
      if (text[i] === ",") {
        i++;
        if (i >= n) {
          row.push("");
          rows.push(row);
          return rows;
        }
        if (text[i] === "\n" || text[i] === "\r") {
          row.push("");
          consumeNewline();
          rows.push(row);
          break;
        }
        continue;
      }
      // A line ending ends the row.
      consumeNewline();
      rows.push(row);
      break;
    }
  }
  return rows;
}

/** Guess the format from a file name (or content when there is no useful extension). */
export function guessSampleFormat(name: string, text: string): SampleFormat {
  const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase();
  if (ext === "csv") return "csv";
  if (ext === "ndjson" || ext === "jsonl") return "ndjson";
  if (ext === "json") return "json";
  const t = text.trimStart();
  if (t.startsWith("[") || t.startsWith("{")) return t.includes("\n{") && !t.startsWith("[") && t.split("\n").filter(Boolean).length > 1 ? "ndjson" : "json";
  return "csv";
}

/**
 * Parse sample text into tables. CSV and NDJSON are one table named `name`;
 * JSON may be an array of objects (one table) or an object mapping table
 * names to arrays of objects (many).
 */
export function parseSample(text: string, name: string, format?: SampleFormat): Record<string, SampleRow[]> {
  const fmt = format ?? guessSampleFormat(name, text);
  const table = safeTableName(name.replace(/\.[A-Za-z0-9]+$/, ""));
  const asRows = (v: unknown, where: string): SampleRow[] => {
    if (!Array.isArray(v) || !v.every((r) => r && typeof r === "object" && !Array.isArray(r))) {
      throw new InferError(`${where}: expected an array of objects`);
    }
    return v as SampleRow[];
  };
  if (fmt === "csv") {
    const [header, ...body] = parseCsv(text);
    if (!header) throw new InferError(`${name}: empty CSV`);
    if (header.length > MAX_COLUMNS) throw new InferError(`${name}: ${header.length} columns; the limit is ${MAX_COLUMNS}`);
    const names = new Set<string>();
    const cols = header.map((h) => uniqueName(safeColumnName(h), names));
    return { [table]: body.map((cells) => Object.fromEntries(cols.map((c, i) => [c, cells[i] ?? ""]))) };
  }
  if (fmt === "ndjson") {
    const rows = text.split(/\r?\n/).filter((l) => l.trim() !== "").map((l, i) => {
      try {
        return JSON.parse(l);
      } catch {
        throw new InferError(`${name}: line ${i + 1} is not valid JSON`);
      }
    });
    return { [table]: asRows(rows, name) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new InferError(`${name}: invalid JSON (${(e as Error).message})`);
  }
  if (Array.isArray(parsed)) return { [table]: asRows(parsed, name) };
  if (parsed && typeof parsed === "object") {
    if (Object.keys(parsed).length > MAX_TABLES) throw new InferError(`${name}: ${Object.keys(parsed).length} tables; the limit is ${MAX_TABLES}`);
    return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [safeTableName(k), asRows(v, `${name}: "${k}"`)]));
  }
  throw new InferError(`${name}: expected a JSON array or an object of arrays`);
}

// --- value classification ---------------------------------------------------

type Kind = "integer" | "float" | "boolean" | "date" | "datetime" | "uuid" | "email" | "string";

const RE = {
  int: /^-?(0|[1-9]\d{0,14})$/,
  float: /^-?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?$/,
  bool: /^(true|false)$/i,
  date: /^\d{4}-\d{2}-\d{2}$/,
  datetime: /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
};

/** Longest text that can still be a number, date, uuid or email (an address is at most 320 characters). */
const MAX_TYPED_LENGTH = 320;

/** Classify a value. CSV cells are all strings, so `textual` lets "42" count as an integer. */
function classify(v: unknown, textual: boolean): Kind {
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "float";
  if (typeof v === "boolean") return "boolean";
  const s = String(v);
  // Nothing below is longer than this, and the email pattern is quadratic on a long run of dots.
  if (s.length > MAX_TYPED_LENGTH) return "string";
  if (textual) {
    if (RE.int.test(s)) return "integer";
    if (RE.float.test(s) && s !== "") return "float";
    if (RE.bool.test(s)) return "boolean";
  }
  if (RE.date.test(s) && !Number.isNaN(Date.parse(s))) return "date";
  if (RE.datetime.test(s) && !Number.isNaN(Date.parse(s))) return "datetime";
  if (RE.uuid.test(s)) return "uuid";
  if (RE.email.test(s)) return "email";
  return "string";
}

function unify(kinds: Set<Kind>): Kind {
  if (kinds.size === 1) return [...kinds][0]!;
  if (kinds.size === 2 && kinds.has("integer") && kinds.has("float")) return "float";
  if (kinds.size === 2 && kinds.has("date") && kinds.has("datetime")) return "datetime";
  return "string";
}

const isNull = (v: unknown) => v === null || v === undefined || v === "";
const num = (v: unknown) => (typeof v === "number" ? v : Number(v));
const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

interface Analysis {
  column: ColumnDoc;
  kind: Kind;
  values: unknown[]; // non-null
  distinct: number;
  nullCount: number;
  warnings: string[];
}

export interface SampleOptions extends InferOptions {
  /**
   * Emit `enum` (and `enumWeights` when clearly non-uniform) for
   * low-cardinality columns: strings, numeric code sets, and constant or
   * heavily skewed booleans. Copies observed values into the schema.
   * Default true.
   */
  enums?: boolean;
}

const MIN_ROWS_FOR_UNIQUE = 20;
const MIN_ROWS_FOR_RULES = 20;

/**
 * Chi-square critical value via the Wilson–Hilferty approximation:
 * `z` is the standard-normal quantile of the tail (2.576 ≈ p 0.005,
 * 3.09 ≈ p 0.001, 0.842 ≈ p 0.20). Accurate enough for a threshold.
 */
function chi2Crit(df: number, z: number): number {
  const t = 1 - 2 / (9 * df) + z * Math.sqrt(2 / (9 * df));
  return df * t ** 3;
}

/**
 * Chi-square of `counts` against uniform over `cells` cells, where cells
 * beyond the observed values count as zero. Closed form: with expected
 * n/cells per cell, Σ(c−e)²/e over all cells = cells·Σc²/n − n.
 */
function chi2Uniform(counts: number[], cells: number): number {
  const n = counts.reduce((a, c) => a + c, 0);
  const sumSq = counts.reduce((a, c) => a + c * c, 0);
  return (cells * sumSq) / n - n;
}

/**
 * `enumWeights` from observed frequencies, or undefined when the split is
 * compatible with uniform sampling noise (chi-square p ≥ 0.20 against
 * uniform — a lenient bar, because a missed weighting loses more fidelity
 * than an occasional noisy one). Weights are Laplace-smoothed proportions
 * ((count+1)/(n+k), the posterior mean under a uniform Dirichlet prior),
 * which shrinks small-sample noise toward uniform.
 */
function inferredWeights(counts: number[]): number[] | undefined {
  const k = counts.length;
  if (k < 2) return undefined;
  if (chi2Uniform(counts, k) <= chi2Crit(k - 1, 0.842)) return undefined;
  const n = counts.reduce((a, c) => a + c, 0);
  return counts.map((c) => Math.max(0.0001, round((c + 1) / (n + k), 4)));
}

/** Set `enum` (+ weights when non-uniform) from [value, count] entries, most frequent first. */
function applyEnum(column: ColumnDoc, entries: [unknown, number][], tieBreak: (a: unknown, b: unknown) => number): void {
  const sorted = [...entries].sort((a, b) => b[1] - a[1] || tieBreak(a[0], b[0]));
  column.enum = sorted.map(([v]) => v);
  const weights = inferredWeights(sorted.map(([, c]) => c));
  if (weights) column.enumWeights = weights;
}

/**
 * Decide whether a low-cardinality numeric column is a code set (enum)
 * rather than a uniform integer/float range (min/max). The range
 * hypothesis is uniform over every grid cell in [lo, hi] — quantum 1 for
 * integers, the finest observed decimal place for floats — so gaps in the
 * observed set are zero-count cells and a sparse set (concept ids
 * [8507, 8532], planned months [6, 12, 24, 36]) rejects it decisively,
 * while a contiguous uniform set (rating 1–5, delta −3..3, quantity 0–3)
 * does not. A contiguous set with strongly skewed frequencies also
 * rejects it: a uniform range cannot produce that split, a weighted enum
 * can. Two structural rescues cover cases the test cannot see:
 * an exact arithmetic progression with step ≥ 2 quanta ([0, 3, 6, …, 24]
 * is a schedule, not a range that never landed in between), and a
 * near-contiguous set of large-magnitude codes ([9201, 9202, 9203],
 * [38003563, 38003564] — no quantity ranges over two adjacent
 * eight-digit values, unlike a year [2023, 2024]).
 */
function numericEnumEntries(
  name: string,
  kind: Kind,
  values: unknown[],
): [number, number][] | undefined {
  const n = values.length;
  if (n < 10) return undefined;
  const freq = new Map<number, number>();
  for (const v of values) {
    const x = num(v) + 0; // normalize -0
    freq.set(x, (freq.get(x) ?? 0) + 1);
    if (freq.size > 24) return undefined; // too many codes to call it an enum
  }
  const k = freq.size;
  if (k > n / 2) return undefined;
  const sorted = [...freq.keys()].sort((a, b) => a - b);
  const lo = sorted[0]!;
  const hi = sorted[k - 1]!;
  // A `<thing>_id` column of small non-negative values is a foreign key
  // until proven otherwise, even when no parent table was found: zipf
  // fan-out makes its frequencies skewed and its value set gappy, which
  // otherwise looks exactly like a weighted sparse enum. Large or sparse
  // code sets (concept ids) are exempt — keys are generated 1..rows.
  const idLike = /(?:_id|Id|ID)$/.test(name);
  if (k === 1) {
    // A constant over ≥10 rows: a range that narrow would still vary
    // unless it is a single point, so name the point. (A constant small
    // id is more likely every child pointing at the same parent.)
    if (idLike && lo >= 0 && lo < 5000) return undefined;
    return [[lo, n]];
  }
  let quantum = 1;
  if (kind === "float") {
    let decimals = 0;
    for (const v of values) {
      const s = String(v);
      const dot = s.indexOf(".");
      if (dot !== -1 && !/[eE]/.test(s)) decimals = Math.max(decimals, s.length - dot - 1);
    }
    quantum = 10 ** -Math.min(decimals, 6);
  }
  const span = hi - lo;
  const cells = Math.round(span / quantum) + 1; // grid cells in [lo, hi]
  const gaps = sorted.slice(1).map((v, i) => v - sorted[i]!);
  const step = gaps[0]!;
  const arithmetic = k >= 3 && gaps.every((g) => Math.abs(g - step) <= quantum / 2) && step >= 1.5 * quantum;
  const minAbs = Math.min(...sorted.map(Math.abs));
  const largeCodes = minAbs >= 5000 && span <= minAbs / 100;
  const rejectsRange = chi2Uniform([...freq.values()], cells) > chi2Crit(cells - 1, 2.576); // p ≈ 0.005
  if (!rejectsRange && !arithmetic && !largeCodes) return undefined;
  if (idLike && lo >= 0 && hi < 5000 && k / cells > 0.25 && !(arithmetic && step >= 5 * quantum)) return undefined;
  return [...freq.entries()];
}

/** Column-name tokens that say "identifier" rather than free text. */
const IDENTIFIER_TOKENS = new Set([
  "id", "code", "no", "num", "number", "key", "badge", "tag", "serial", "sku", "isbn", "issn",
  "gtin", "gln", "npi", "mrn", "uuid", "guid", "ref", "slug", "handle", "username", "vin", "imei",
  "passport", "license", "licence", "seq", "sequence",
]);
/** Column-name tokens that say "natural language / faker-shaped": all-distinct is expected by chance. */
const FREE_TEXT_TOKENS = new Set([
  "name", "title", "description", "summary", "comment", "notes", "note", "bio", "address", "city",
  "country", "state", "company", "organization", "organisation", "phone", "mobile", "telephone",
  "street", "product", "job", "color", "colour",
]);

// nameTokens is imported from common.js (node A's copy; identical tokenisation).
const isIdentifierName = (name: string) => nameTokens(name).some((t) => IDENTIFIER_TOKENS.has(t));

/**
 * Is an all-distinct string column plausibly a declared-unique identifier?
 * Codes/badges/serials are single tokens, usually digit-bearing or in an
 * identifier-named column. Names, company names, phone numbers and other
 * faker-shaped free text are all-distinct in any decent sample purely
 * because their domain is enormous (birthday bound: collisions need a
 * domain not much larger than n^2), so distinctness proves nothing there —
 * and a spurious `unique` can make the inferred schema ungeneratable.
 */
function identifierLikeString(table: string, name: string, values: unknown[]): boolean {
  const tokens = nameTokens(name);
  const idName = tokens.some((t) => IDENTIFIER_TOKENS.has(t));
  if (!idName && tokens.some((t) => FREE_TEXT_TOKENS.has(t))) return false;
  const hint = fakerHint(table, name);
  // Faker-shaped columns are distinct by chance; usernames/handles are the
  // exception, being identifiers in their own right.
  if (hint && hint !== "internet.username") return false;
  let digitBearing = 0;
  for (const v of values) {
    const s = String(v);
    if (s.length > 40 || /\s/.test(s)) return false; // sentences, names, formatted phones
    if (/\d/.test(s)) digitBearing++;
  }
  if (digitBearing >= values.length * 0.8) return true; // PAY12345, MRN-1234567, digit strings, serials
  if (idName) return true; // alpha codes in a code/id/slug column
  // Bare alpha tokens (first names, cities, colours) are distinct by chance.
  return false;
}

function analyzeColumn(rows: SampleRow[], table: string, name: string, textual: boolean, opts: SampleOptions): Analysis | undefined {
  const raw = rows.map((r) => r[name]);
  const values = raw.filter((v) => !isNull(v));
  if (values.length === 0) return undefined;
  if (values.some((v) => typeof v === "object")) return undefined; // nested data is out of scope
  const kinds = new Set(values.map((v) => classify(v, textual)));
  // CSV codes with a leading zero ("01234567890123" GTINs) are not numbers:
  // reading them as floats would lose the zero and the shape. Neither are
  // digit strings in a faker-hinted column ("90210" zips, phone numbers).
  // Id-named columns are exempt; a zero-padded id is still an id.
  const digitCode =
    textual &&
    !/^(id|.+(_id|Id|ID))$/.test(name) &&
    values.every((v) => typeof v === "string" && (/^0\d{3,}$/.test(v) || (fakerHint("", name) !== undefined && /^\d+$/.test(v))));
  const kind = digitCode ? "string" : unify(kinds);
  const distinctSet = new Set(values.map(String));
  const column: ColumnDoc = { type: kind };

  if (kind === "integer" || kind === "float") {
    // A loop, not Math.min(...nums): spreading a whole column throws
    // RangeError once it exceeds the engine's argument limit (~10^5).
    const nums = values.map(num);
    let lo = nums[0]!;
    let hi = nums[0]!;
    for (const v of nums) {
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    column.min = round(lo, 4);
    column.max = round(hi, 4);
  } else if (kind === "date" || kind === "datetime") {
    const sorted = values.map(String).sort();
    column.min = sorted[0];
    column.max = sorted[sorted.length - 1];
  }

  const nullCount = raw.length - values.length;
  if (nullCount > 0) {
    column.nullable = true;
    column.nullRate = Math.max(0.01, round(nullCount / raw.length));
  }

  const allDistinct = distinctSet.size === values.length;
  if (allDistinct && (kind === "uuid" || kind === "email")) {
    column.unique = true;
  } else if (allDistinct && values.length >= MIN_ROWS_FOR_UNIQUE && kind === "string") {
    if (identifierLikeString(table, name, values)) column.unique = true;
  } else if (allDistinct && values.length >= MIN_ROWS_FOR_UNIQUE && kind === "integer") {
    // Birthday reasoning over the observed span: uniform draws from a span
    // much wider than n^2 are all-distinct by chance, so that proves
    // nothing; a span where several collisions were expected and none
    // occurred is evidence of a sequence / unique constraint. An
    // identifier-named column (badge number, national id) is evidence on
    // its own.
    const n = values.length;
    const span = Number(column.max) - Number(column.min) + 1;
    const expectedCollisions = (n * (n - 1)) / (2 * Math.max(1, span));
    if (isIdentifierName(name) || expectedCollisions >= 3) {
      column.unique = true;
      // A unique integer regenerated by random draws from a span barely
      // wider than the row count is a coupon-collector trap: filling the
      // last slots needs far more than the generator's retry budget, so a
      // contiguous 1..n sequence would fail to regenerate at all. The
      // sample extremes sit inside the true range anyway; widen the top
      // to at least twice the row count so unique draws stay feasible.
      const rowsWanted = Math.max(n, opts.rows ?? 0);
      if (span < 2 * rowsWanted) column.max = Number(column.min) + 2 * rowsWanted - 1;
    }
  }

  if (opts.enums !== false && kind === "string" && values.length >= 10 && distinctSet.size <= 12 && distinctSet.size <= values.length / 2) {
    const freq = new Map<string, number>();
    for (const v of values) freq.set(String(v), (freq.get(String(v)) ?? 0) + 1);
    applyEnum(column, [...freq.entries()], (a, b) => String(a).localeCompare(String(b)));
  } else if (opts.enums !== false && (kind === "integer" || kind === "float")) {
    // min/max stay alongside the enum: they are the observed range either
    // way, and keep the column sensible if the enum is later edited away.
    const entries = numericEnumEntries(name, kind, values);
    if (entries) applyEnum(column, entries, (a, b) => Number(a) - Number(b));
  } else if (opts.enums !== false && kind === "boolean" && values.length >= 10) {
    // Type boolean already names the domain, so [true, false] alone says
    // nothing. Only a constant, or a split a fair coin essentially never
    // produces (p ≈ 0.001), earns an enum — the latter carries weights,
    // which is the only way to express a skewed boolean.
    let trues = 0;
    for (const v of values) if (v === true || String(v).toLowerCase() === "true") trues++;
    const falses = values.length - trues;
    if (trues === 0 || falses === 0) {
      column.enum = [trues > 0];
    } else if (chi2Uniform([trues, falses], 2) > chi2Crit(1, 3.09)) {
      applyEnum(column, [[true, trues], [false, falses]], (a) => (a === true ? -1 : 1));
    }
  }

  const warnings: string[] = [];
  // A code-like string column gets a pattern, unless an enum already
  // describes it. Faker hints and foreign keys are applied later and win
  // over the pattern there (a name like `zip`/`phone`, or a ref, describes
  // the column better than its observed shape).
  if (kind === "string" && !column.enum && values.every((v) => typeof v === "string")) {
    const inferred = inferPattern(values as string[], distinctSet.size);
    if (inferred) {
      column.pattern = inferred.pattern;
      if (column.unique) {
        // Unique generation draws iid and retries, so it needs the pattern
        // space to comfortably exceed the rows it must fill. The pattern is
        // the observed shape; `unique` extrapolated past its space is not
        // generatable, so unique is the claim that goes.
        const needed = Math.ceil(((opts.rows ?? raw.length) * values.length) / raw.length);
        if (needed > 0.9 * inferred.space) {
          delete column.unique;
          warnings.push(
            `${name}: pattern "${inferred.pattern}" has only ~${Math.round(inferred.space)} values for ${needed} rows; dropped "unique" so the schema can generate`,
          );
        }
      }
    }
  }
  return { column, kind, values, distinct: distinctSet.size, nullCount, warnings };
}

/** Rank how strongly the children of a foreign key cluster on few parents (0..1). */
function topShare(childValues: unknown[]): { share: number; parents: number } {
  const counts = new Map<string, number>();
  for (const v of childValues) counts.set(String(v), (counts.get(String(v)) ?? 0) + 1);
  const sorted = [...counts.values()].sort((a, b) => b - a);
  const top = Math.max(1, Math.ceil(sorted.length * 0.2));
  return { share: sorted.slice(0, top).reduce((a, b) => a + b, 0) / childValues.length, parents: sorted.length };
}

/**
 * One-to-one uniqueness and per-parent caps from the observed fan-out
 * (children per parent, zero-child parents included).
 *
 * All-distinct FK values are weak evidence on their own: whenever children
 * <= parents, even an uncapped uniform assignment can easily (and a
 * balanced one always does) give every child a different parent. A wrong
 * `unique` then breaks generation as soon as child rows scale past the
 * parent count, so claim it only when coverage is high — most parents
 * actually have their one child.
 *
 * `maxPerParent`: claim only on pile-up evidence — many parents sitting
 * exactly at the observed maximum, with that maximum far below what iid
 * uniform/zipf assignment would produce (a tight fan-out, or a truncated
 * spread). The observed max is a lower bound for a cap; in a tight
 * (balanced-looking) fan-out the cap, if any, is not binding, so estimate
 * above the observed max rather than at it. Capacity is checked so the
 * inferred schema can always place its child rows.
 *
 * `minPerParent`: claim only when every parent has >= k >= 2 children with
 * pile-up at k *and* spread above it. A tight fan-out (every parent at k
 * or k+1) is explained by balanced assignment alone, so it is not claimed.
 */
function inferFanout(col: ColumnDoc, childValues: unknown[], parentRows: number): void {
  const children = childValues.length;
  if (parentRows <= 0 || children === 0) return;
  const counts = new Map<string, number>();
  for (const v of childValues) counts.set(String(v), (counts.get(String(v)) ?? 0) + 1);
  const covered = counts.size;
  const zeros = Math.max(0, parentRows - covered);
  let maxFan = 0;
  let minCovered = Infinity;
  let atMax = 0;
  let atMinCovered = 0;
  for (const c of counts.values()) {
    if (c > maxFan) maxFan = c;
    if (c < minCovered) minCovered = c;
  }
  for (const c of counts.values()) {
    if (c === maxFan) atMax++;
    if (c === minCovered) atMinCovered++;
  }
  const minFan = zeros > 0 ? 0 : minCovered;
  const atMin = zeros > 0 ? zeros : atMinCovered;
  const mean = children / parentRows;

  if (covered === children && children >= 5 && covered / parentRows >= 0.8) {
    col.unique = true; // one-to-one, with most parents covered
    return;
  }

  if (parentRows >= 20 && children >= 40 && maxFan >= 2 && maxFan <= 8) {
    const tight = minFan >= maxFan - 1 && atMax >= Math.max(3, parentRows * 0.05); // fan-out in {max-1, max}: balanced / capped, far below iid spread
    const pileUp = atMax >= Math.max(5, parentRows * 0.1) && maxFan <= mean + 2.5 * Math.sqrt(Math.max(mean, 1));
    if (tight || pileUp) {
      // Tight fan-out: a cap here is not binding, so it sits above the
      // observed max. Spread fan-out piled at the max: the cap is binding
      // and the observed max is the cap.
      const estimate = tight ? Math.max(maxFan + 1, Math.round(maxFan * 1.75)) : maxFan;
      if (estimate * parentRows >= children) col.maxPerParent = estimate;
    }
  }

  if (parentRows >= 20 && children >= 40 && minFan >= 2 && mean <= minFan * 1.8 && maxFan >= minFan + 2 && atMin >= Math.max(5, parentRows * 0.15)) {
    if (minFan * parentRows <= children) col.minPerParent = minFan;
  }
}

/**
 * Infer a schema from example rows. Only shape is copied: types, ranges,
 * null rates, small enums, name-based faker hints, relationships and date
 * ordering. Individual rows and free-text values are not.
 *
 * `tables` maps table name -> rows. `textual` says values came from CSV, so
 * numeric-looking strings are numbers.
 */
export function inferFromSamples(
  tables: Record<string, SampleRow[]>,
  opts: SampleOptions & { textual?: boolean | Record<string, boolean> } = {},
): InferResult {
  const warnings: string[] = [];
  if (Object.keys(tables).length > MAX_TABLES) throw new InferError(`${Object.keys(tables).length} tables; the limit is ${MAX_TABLES}`);
  const schema: SchemaDoc = { tables: {} };
  const analyses = new Map<string, Map<string, Analysis>>();
  const textualFor = (t: string) => (typeof opts.textual === "object" ? (opts.textual[t] ?? false) : (opts.textual ?? false));

  for (const [tname, rows] of Object.entries(tables)) {
    if (rows.length === 0) {
      warnings.push(`${tname}: no rows, skipped`);
      continue;
    }
    // Each column is analysed over every row, so rows that each bring their own key would be quadratic.
    const names = new Set<string>();
    for (const r of rows) {
      for (const k of Object.keys(r)) names.add(k);
      if (names.size > MAX_COLUMNS) throw new InferError(`${tname}: more than ${MAX_COLUMNS} different columns in the sample rows`);
    }
    const colNames = [...names];
    const cols = new Map<string, Analysis>();
    for (const c of colNames) {
      const a = analyzeColumn(rows, tname, c, textualFor(tname), opts);
      if (a) {
        cols.set(c, a);
        warnings.push(...a.warnings.map((w) => `${tname}.${w}`));
      } else warnings.push(`${tname}.${c}: skipped (empty or nested values)`);
    }
    if (cols.size === 0) continue;
    analyses.set(tname, cols);
    schema.tables[tname] = { rows: opts.rows ?? rows.length ?? DEFAULT_ROWS, columns: Object.fromEntries([...cols].map(([c, a]) => [c, a.column])) };
  }
  if (Object.keys(schema.tables).length === 0) throw new InferError("No usable sample rows found");

  inferKeysAndRefs(schema, analyses, warnings);

  inferDateRules(schema, analyses, tables, warnings);
  return finalize(schema, warnings);
}

// --- primary / foreign key inference ----------------------------------------
//
// Name evidence alone misses lot_id -> raw_material_lots, study_id ->
// stability_studies, USUBJID -> DM.USUBJID and manager_id -> employees.id, and
// value containment alone is treacherous for integer ids (1..N is contained in
// every larger table's key). So candidates are scored on both: name tiers from
// parentCandidates(), plus containment, coverage (distinct children / distinct
// parents), how close the child maximum comes to the parent maximum, and how
// well the observed distinct count fits uniform draws from that many parents.
// A candidate must clear a gate that depends on its name strength, and when
// two candidates score within the ambiguity margin neither is claimed — a
// spurious ref is scored worse than a missing one.

interface KeyCandidate {
  table: string;
  column: string;
  kind: Kind;
  isPrimaryKey: boolean;
  /** Earliest table holding this shared key name with a superset of values: the source, not a copy. */
  isSource: boolean;
  distinct: number;
  values: Set<string>;
  min?: number;
  max?: number;
}

const ID_LIKE_SUFFIX = /(_id|_uuid|_key|_ref|_fk|_code|_no|_number|_sku|Id|ID|Uuid|UUID|Key|Ref)$/;
const GENERIC_KEY_NAMES = new Set(["id", "pk", "key", "uid", "guid", "uuid", "row_id", "record_id"]);
const SHARED_NAME_STOPLIST = new Set(["name", "status", "type", "description", "title", "kind", "category", "state", "country", "city"]);

function isIdLike(column: string): boolean {
  return GENERIC_KEY_NAMES.has(column.toLowerCase()) || ID_LIKE_SUFFIX.test(column) || /^(sku|code)$/i.test(column);
}

function numericRange(a: Analysis): { min: number; max: number } | undefined {
  if (a.kind !== "integer") return undefined;
  let min = Infinity;
  let max = -Infinity;
  for (const v of a.values) {
    const n = num(v);
    if (n < min) min = n;
    if (n > max) max = n;
  }
  return { min, max };
}

/** Contiguous integers (1..N, 1000..1099): the shape of a generated/serial primary key. */
function isContiguous(a: Analysis): boolean {
  const r = numericRange(a);
  return !!r && a.distinct === a.values.length && r.max - r.min + 1 === a.distinct;
}

function inferKeysAndRefs(
  schema: SchemaDoc,
  analyses: Map<string, Map<string, Analysis>>,
  warnings: string[],
): void {
  const tableOrder = new Map([...analyses.keys()].map((t, i) => [t, i] as const));
  const distinctValues = new Map<string, Set<string>>();
  const valueSet = (table: string, column: string): Set<string> => {
    const id = `${table}\u0000${column}`;
    let set = distinctValues.get(id);
    if (!set) {
      set = new Set(analyses.get(table)!.get(column)!.values.map(String));
      distinctValues.set(id, set);
    }
    return set;
  };

  // -- primary keys ---------------------------------------------------------
  // Exact names first (id, person_id on person), then a base that appears in
  // the table name (measurement_id on measurement_hba1c, lot_id on
  // raw_material_lots), then generic key names, then any other all-distinct
  // contiguous *_id with no better home. A column another table name-matches
  // exactly and whose values that table contains is a foreign key, not a PK
  // (user_id on user_profiles, order_id on order_items).
  const primaryKeys = new Map<string, string>();
  for (const [tname, cols] of analyses) {
    const tableTokens = singularTokens(tname);
    let best: { column: string; score: number } | undefined;
    let position = 0;
    for (const [cname, a] of cols) {
      position++;
      if (a.nullCount > 0 || a.distinct !== a.values.length) continue;
      if (a.kind !== "integer" && a.kind !== "uuid" && a.kind !== "string") continue;
      const lower = cname.toLowerCase();
      const base = foreignKeyBase(cname);
      const baseTokens = base ? nameTokens(base) : [];
      let score = 0;
      if (lower === "id") score = 100;
      else if (base && baseTokens.join("_") === tableTokens.join("_")) score = 95;
      else if (base && baseTokens.length > 0 && isTokenSubsequence(baseTokens, tableTokens)) score = 60;
      else if (GENERIC_KEY_NAMES.has(lower)) score = 55;
      else if (base && a.kind !== "string") score = position === 1 ? 40 : 35;
      if (score === 0) continue;
      if (a.kind === "string" && score < 95) continue; // a unique string is not thereby a PK (USUBJID, badge)
      if (score < 95 && a.kind === "integer" && !isContiguous(a)) continue;
      if (score < 95 && base) {
        // Another table exactly named for this base, containing these values,
        // claims the column as a foreign key.
        const claimed = [...analyses].some(([other, otherCols]) => {
          if (other === tname || singular(other) !== baseTokens.join("_")) return false;
          return [...otherCols].some(
            ([otherColumn, oa]) =>
              oa.kind === a.kind &&
              oa.distinct === oa.values.length &&
              oa.nullCount === 0 &&
              [...valueSet(tname, cname)].every((v) => valueSet(other, otherColumn).has(v)),
          );
        });
        if (claimed) continue;
      }
      if (!best || score > best.score) best = { column: cname, score };
    }
    if (best) {
      primaryKeys.set(tname, best.column);
      const col = schema.tables[tname]!.columns[best.column]!;
      col.primaryKey = true;
      delete col.unique;
      delete col.enum;
      delete col.enumWeights;
      if (col.type === "integer") {
        delete col.min; // integer keys are generated 1..rows
        delete col.max;
      }
    }
  }

  // -- referencable key columns ---------------------------------------------
  // The PK, plus all-distinct no-null identifier columns (a unique string key
  // like DM.USUBJID is a perfectly good ref target without being a PK).
  // Free-text columns that merely happen to be all-distinct are excluded:
  // they must look like identifiers, be shared with another table, or be the
  // suffix of another column's name (code in customers, for customer_code).
  const columnNamesByTable = new Map([...analyses].map(([t, cols]) => [t, new Set(cols.keys())] as const));
  const keyCandidates: KeyCandidate[] = [];
  for (const [tname, cols] of analyses) {
    for (const [cname, a] of cols) {
      if (a.nullCount > 0 || a.distinct !== a.values.length) continue;
      if (a.kind !== "integer" && a.kind !== "uuid" && a.kind !== "string" && a.kind !== "email") continue;
      const isPk = primaryKeys.get(tname) === cname;
      if (!isPk) {
        const shared = [...columnNamesByTable].some(([other, names]) => other !== tname && names.has(cname));
        const suffixOfOther = [...analyses].some(([other, otherCols]) =>
          other !== tname && [...otherCols.keys()].some((c) => c !== cname && nameTokens(c).at(-1) === nameTokens(cname).at(-1) && nameTokens(c).length > nameTokens(cname).length));
        const identifierLike =
          isIdLike(cname) || a.kind === "uuid" || a.kind === "email" ||
          (a.kind === "string" && a.values.every((v) => !/\s/.test(String(v))) && a.distinct >= 5);
        if (!identifierLike && !shared && !suffixOfOther) continue;
        if (SHARED_NAME_STOPLIST.has(cname.toLowerCase()) && !isIdLike(cname)) continue;
      }
      const range = numericRange(a);
      keyCandidates.push({
        table: tname,
        column: cname,
        kind: a.kind,
        isPrimaryKey: isPk,
        isSource: true,
        distinct: a.distinct,
        values: valueSet(tname, cname),
        min: range?.min,
        max: range?.max,
      });
    }
  }
  // Among tables sharing a key name and value set, one is the source
  // (DM.USUBJID) and the rest are copies (DS.USUBJID, ADSL.USUBJID) that are
  // foreign keys themselves and should not attract refs meant for the source.
  // The source holds a superset of the values and, schemas listing parents
  // before children, normally comes first.
  for (const candidate of keyCandidates) {
    candidate.isSource = !keyCandidates.some(
      (other) =>
        other !== candidate &&
        other.column === candidate.column &&
        other.kind === candidate.kind &&
        tableOrder.get(other.table)! < tableOrder.get(candidate.table)! &&
        [...candidate.values].every((v) => other.values.has(v)),
    );
  }

  const keyInfo = new Map<string, KeyInfo>();
  for (const tname of analyses.keys()) {
    const mine = keyCandidates.filter((k) => k.table === tname);
    const pk = mine.find((k) => k.isPrimaryKey);
    keyInfo.set(tname, {
      key: pk ? { column: pk.column, type: pk.kind } : undefined,
      keys: mine.map((k) => ({ column: k.column, type: k.kind })),
    });
  }

  // A pattern column whose values all appear in another table's unique
  // string column is a copy of that column (a foreign key by value, whatever
  // it is named), not a pattern of its own: the pattern belongs to the
  // defining table. Independent pattern columns (a `gln` in three tables)
  // have disjoint values and keep theirs. Identical value sets keep the
  // pattern on the earliest table.
  const parentSets = new Map<string, Set<string>>();
  for (const [tname, cols] of analyses) {
    for (const [cname, a] of cols) {
      if (!a.column.pattern || a.column.primaryKey) continue; // a string PK keeps its pattern; it is not a copy
      const childValues = new Set(a.values.map(String));
      for (const [ptname, pcols] of analyses) {
        if (ptname === tname || !a.column.pattern) continue;
        for (const [pcname, pa] of pcols) {
          if (pa.kind !== "string" || pa.distinct !== pa.values.length || pa.distinct < a.distinct) continue;
          if (pa.distinct === a.distinct && tableOrder.get(ptname)! > tableOrder.get(tname)!) continue;
          const key = `${ptname}\u0000${pcname}`;
          let parentSet = parentSets.get(key);
          if (!parentSet) parentSets.set(key, (parentSet = new Set(pa.values.map(String))));
          if ([...childValues].every((v) => parentSet.has(v))) {
            delete a.column.pattern;
            warnings.push(`${tname}.${cname}: every value appears in ${ptname}.${pcname}; treated as a copy of that column, pattern kept there`);
          }
        }
      }
    }
  }

  // -- foreign keys -----------------------------------------------------------
  interface Scored {
    candidate: KeyCandidate;
    nameScore: number;
    score: number;
    containment: number;
    coverage: number;
  }
  const assignments = new Map<string, { nameScore: number; nullCount: number }>();

  for (const [tname, cols] of analyses) {
    const t = schema.tables[tname]!;
    for (const [cname, a] of cols) {
      const col = t.columns[cname]!;
      if (col.primaryKey) continue;
      if (a.kind !== "integer" && a.kind !== "uuid" && a.kind !== "string" && a.kind !== "email") continue;
      const base = foreignKeyBase(cname);
      const sharedKeyName = keyCandidates.some((k) => k.table !== tname && k.column === cname && k.kind === a.kind);
      const roleBase = base ? nameTokens(base).at(-1) : undefined;
      const isRole = !!roleBase && (PERSON_ROLES.has(roleBase) || SELF_REF_BASES.has(nameTokens(base!).join("_")));
      // Plain measure/enum/name columns (age, dose_mg, planned_months, status)
      // are never foreign keys, however well their values fit some id range.
      if (!isIdLike(cname) && !sharedKeyName && !isRole && !nameEndsWithKeyColumn(cname, keyCandidates, tname)) {
        if (col.type === "string" && !col.enum) {
          const hint = fakerHint(tname, cname);
          if (hint) {
            col.faker = hint;
            delete col.pattern; // a confident name hint beats the observed shape
          }
        }
        continue;
      }
      if (col.type === "string" && !col.enum && !isIdLike(cname) && !sharedKeyName) {
        const hint = fakerHint(tname, cname);
        if (hint) {
          col.faker = hint;
          delete col.pattern; // a confident name hint beats the observed shape
          continue;
        }
      }

      const nameGuesses = parentCandidates(cname, a.kind, tname, keyInfo);
      // The source of a shared key (DM.USUBJID) is a key, not a foreign key
      // to one of its copies — unless a name-matched table claims the column
      // outright (batch_id in a QC table still points at batches, however
      // distinct its values happen to be).
      const isSharedSource =
        keyCandidates.some((k) => k.table === tname && k.column === cname && k.isSource) &&
        keyCandidates.some((k) => k.table !== tname && k.column === cname && k.kind === a.kind) &&
        !nameGuesses.some((g) => g.tier <= 2 && g.column !== cname);
      if (isSharedSource) continue;
      const nameScoreOf = (k: KeyCandidate): number => {
        const guess = nameGuesses.find((g) => g.table === k.table && g.column === k.column);
        if (guess) {
          // A hierarchy link on its own table outranks a role link to some
          // other person table at the same name tier.
          if (k.table === tname && guess.tier === 4) return 38;
          return [50, 45, 40, 32, 30][guess.tier]! + (guess.tier === 4 && guess.preference === 0 ? 3 : 0);
        }
        // Weaker name evidence the name-only ranker does not claim:
        const baseTokens = base ? nameTokens(base) : [];
        const tableTokens = singularTokens(k.table);
        if (k.table === tname && base && SELF_REF_BASES.has(nameTokens(base).join("_"))) return 38;
        if (k.table === tname && baseTokens.length === 1 && roleBase && HIERARCHY_ROLES.has(roleBase) && isPersonTable(tname)) return 36;
        if (baseTokens.length > 0 && isTokenPrefix(baseTokens, tableTokens)) return 18;
        if (baseTokens.length > 0 && isTokenPrefix(tableTokens, baseTokens)) return 18;
        if (k.column === cname && !SHARED_NAME_STOPLIST.has(cname.toLowerCase())) return isIdLike(cname) ? 35 : 15;
        // author_email -> users.email, prescriber_code -> providers.code
        const columnTokens = nameTokens(cname);
        const keyTokens = nameTokens(k.column);
        if (
          keyTokens.length < columnTokens.length &&
          keyTokens.every((tok, i) => columnTokens[columnTokens.length - keyTokens.length + i] === tok)
        ) {
          const prefix = columnTokens.slice(0, columnTokens.length - keyTokens.length);
          const prefixRole = prefix.at(-1);
          if (prefixRole && PERSON_ROLES.has(prefixRole) && isPersonTable(k.table)) return 34;
          if (prefix.join("_") === tableTokens.join("_")) return 42;
        }
        return 0;
      };

      const childValues = valueSet(tname, cname);
      const scored: Scored[] = [];
      for (const k of keyCandidates) {
        if (k.kind !== a.kind) continue;
        if (k.table === tname && k.column === cname) continue;
        // A table's own non-PK unique column is not a ref target for its
        // sibling columns; self-references go to the PK (or shared source key).
        if (k.table === tname && !k.isPrimaryKey) continue;
        const nameScore = nameScoreOf(k);
        let contained = 0;
        for (const v of childValues) if (k.values.has(v)) contained++;
        const containment = childValues.size === 0 ? 0 : contained / childValues.size;
        const coverage = k.distinct === 0 ? 0 : a.distinct / k.distinct;
        if (!passesGate(nameScore, a, k, containment, coverage, cname)) continue;
        scored.push({ candidate: k, nameScore, containment, coverage, score: scoreCandidate(nameScore, a, k, containment, coverage, tableOrder) });
      }
      scored.sort((x, y) => y.score - x.score);
      const best = scored[0];
      const runnerUp = scored[1];
      // Ambiguous: two parents explain the column about equally well (owner_id
      // with similar-sized users and customers). Claim neither.
      const ambiguous = !!best && !!runnerUp && best.score - runnerUp.score < 2.5 && runnerUp.nameScore >= best.nameScore - 5;
      if (best && !ambiguous) {
        const k = best.candidate;
        col.ref = `${k.table}.${k.column}`;
        delete col.min;
        delete col.max;
        delete col.enum;
        delete col.faker;
        delete col.unique;
        delete col.enumWeights; // the ref owns the value domain
        delete col.pattern; // the ref determines the values
        assignments.set(`${tname}\u0000${cname}`, { nameScore: best.nameScore, nullCount: a.nullCount });
        if (best.containment < 1) {
          warnings.push(`${tname}.${cname}: some values are not present in ${k.table}.${k.column} (the sample of ${k.table} may be partial)`);
        }
        // One-to-one unique and per-parent caps from the fan-out (node D's
        // conservative coverage rule supersedes node A's collisions rule:
        // balanced assignment makes all-distinct unsurprising at low coverage).
        inferFanout(col, a.values, k.distinct);
        const { share, parents } = topShare(a.values);
        if (parents >= 10 && share > 0.6) col.distribution = "zipf";
        if (k.table === tname && !col.nullable) {
          col.nullable = true;
          col.nullRate = Math.max(0.01, round(1 / Math.max(1, a.values.length + a.nullCount)));
          warnings.push(`${tname}.${cname}: self-referencing foreign key made nullable (the first row has no parent)`);
        }
      } else if (col.type === "string" && !col.enum) {
        const hint = fakerHint(tname, cname);
        if (hint) {
          col.faker = hint;
          delete col.pattern; // a confident name hint beats the observed shape
        }
      }
    }
  }

  // A non-nullable cycle (departments.head_id -> employees -> departments)
  // cannot generate; the edge that closes it must have been nullable.
  breakRefCycles(schema, warnings, (table, column) => {
    const meta = assignments.get(`${table}\u0000${column}`);
    return (meta && meta.nullCount > 0 ? 5 : 0) + (meta && meta.nameScore < 40 ? 2 : 0);
  });
}

function isTokenSubsequence(needle: string[], haystack: string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  return haystack.some((_, i) => needle.every((tok, j) => haystack[i + j] === tok));
}

function isTokenPrefix(prefix: string[], of: string[]): boolean {
  return prefix.length > 0 && prefix.length < of.length && prefix.every((tok, i) => of[i] === tok);
}

function nameEndsWithKeyColumn(column: string, candidates: KeyCandidate[], ownTable: string): boolean {
  const columnTokens = nameTokens(column);
  return candidates.some((k) => {
    if (k.table === ownTable) return false;
    const keyTokens = nameTokens(k.column);
    return (
      keyTokens.length < columnTokens.length &&
      keyTokens.every((tok, i) => columnTokens[columnTokens.length - keyTokens.length + i] === tok) &&
      ["code", "email", "sku", "key", "no", "number"].includes(keyTokens.at(-1)!)
    );
  });
}

/**
 * Whether a candidate parent is plausible at all, given its name strength.
 * Strong names survive a partial parent sample; weak/no names need perfect
 * containment plus coverage that a coincidental integer range cannot fake.
 */
function passesGate(
  nameScore: number,
  a: Analysis,
  k: KeyCandidate,
  containment: number,
  coverage: number,
  column: string,
): boolean {
  const distinctive = a.kind === "string" || a.kind === "uuid" || a.kind === "email";
  if (nameScore >= 45) {
    // Exact table / shared key name. Values that flatly contradict the parent
    // (concept ids in the thousands against a 400-row concept table) veto it;
    // a partial parent sample does not. Shared string keys need real overlap:
    // gln is unique in three tables and references none of them.
    if (distinctive && k.column === column) return containment >= 0.8 && a.distinct >= 3;
    if (containment >= 0.2) return true;
    const range = numericRange(a);
    return !(range && k.max !== undefined && range.min > k.max) && containment > 0;
  }
  if (nameScore >= 40) return containment >= 0.5; // suffix match: lot_id, study_id, customer_code
  if (nameScore >= 30) return containment >= 0.9 && a.distinct >= 3; // synonym / role / self hierarchy
  if (nameScore >= 15) {
    // Prefix or shared non-id name: need near-perfect containment and, for
    // integers, coverage a coincidental 1..N range would not produce.
    return containment >= 0.95 && a.distinct >= 5 && (distinctive || coverage >= 0.35);
  }
  // No name evidence: only an id-like column whose values are perfectly
  // contained in, and cover most of, one parent (prescriber_id -> providers),
  // or distinctive strings/uuids that match a unique key exactly.
  if (!isIdLike(column)) return false;
  if (containment < 1 || a.distinct < 5) return false;
  if (distinctive) return a.distinct >= 5;
  return a.distinct >= 8 && coverage >= 0.6 && (a.distinct < a.values.length || coverage >= 0.9);
}

function scoreCandidate(
  nameScore: number,
  a: Analysis,
  k: KeyCandidate,
  containment: number,
  coverage: number,
  tableOrder: Map<string, number>,
): number {
  let score = nameScore + containment * 12;
  score += k.isPrimaryKey ? 3 : k.isSource ? 3 : -3;
  score -= (tableOrder.get(k.table) ?? 0) * 0.05;
  if (a.kind === "integer") {
    score += Math.min(coverage, 1) * 6;
    const range = numericRange(a);
    if (range && k.max !== undefined && k.max > 0) score += Math.min(range.max / k.max, 1) * 4;
    // Distinct-count fit: n uniform draws from P parents yield about
    // P(1-e^(-n/P)) distinct values. This separates raw_material_lots (150)
    // from finished_lots (200) for a lot_id covering ~150 lots, and a true
    // small parent from a large table that merely contains the range.
    // Skipped for all-distinct children (unique FKs draw without replacement)
    // and capped, since zipf children legitimately cover fewer parents.
    if (a.distinct < a.values.length && k.distinct > 0) {
      const expected = k.distinct * (1 - Math.exp(-a.values.length / k.distinct));
      if (expected > 0) score -= Math.min(6, Math.abs(Math.log(Math.max(a.distinct, 1) / expected)) * 5);
    }
  } else {
    // Matching distinctive strings is conclusive in itself; more distinct
    // matches, more conclusive.
    score += Math.min(a.distinct, 20) / 4;
  }
  return score;
}


const ms = (v: unknown) => Date.parse(String(v));

/** Median of an array of numbers (sorted in place; callers pass a fresh copy). */
function median(values: number[]): number {
  values.sort((p, q) => p - q);
  return values[Math.floor(values.length / 2)]!;
}

const DAY_MS = 86_400_000;
/** Lag bounds people actually declare, in days. */
const PLAUSIBLE_WITHIN = [3, 5, 7, 10, 14, 21, 30, 45, 60, 90, 120, 150, 180, 270, 365, 540, 730, 1095, 1460, 1825, 2555, 3650, 5475, 7300];

/**
 * Estimate a `within` lag bound (days) from observed lags, or undefined.
 *
 * A declared bound makes lags fill [0, within] roughly uniformly: minimum
 * near 0, median near half the max, upper quantiles near the max. An
 * unbounded `after` (child drawn up to some fixed calendar max) instead
 * gives lags skewed toward small values relative to their max, or a large
 * minimum lag (admission decades after birth). Only the uniform shape is
 * claimed. The observed max is a lower bound for the true bound, so the
 * estimate adds headroom and snaps up to a plausible declared value when
 * one sits just above the observed max; it never goes below the observed
 * max, so regenerated lags always fit the window the sample fit.
 */
function estimateWithin(lagsDays: number[]): number | undefined {
  const n = lagsDays.length;
  if (n < MIN_ROWS_FOR_RULES) return undefined;
  const sorted = [...lagsDays].sort((p, q) => p - q);
  const max = sorted[n - 1]!;
  if (max < 2 || max > 7300) return undefined;
  const min = sorted[0]!;
  const med = sorted[Math.floor(n / 2)]!;
  const p90 = sorted[Math.floor(n * 0.9)]!;
  if (min > Math.max(2, max * 0.1)) return undefined; // lags do not start near the source
  if (med < max * 0.36 || med > max * 0.64) return undefined; // not uniform on [0, max]
  if (p90 < max * 0.72) return undefined; // upper tail does not reach the supposed bound
  const headroom = Math.max(max * 1.03, max + 1);
  const snapped = PLAUSIBLE_WITHIN.find((w) => w >= max && w <= Math.max(headroom, max * 1.12));
  return snapped ?? Math.ceil(headroom);
}

/** Propose `after` rules that hold in every observed row (and only with enough rows to mean something). */
function inferDateRules(
  schema: SchemaDoc,
  analyses: Map<string, Map<string, Analysis>>,
  samples: Record<string, SampleRow[]>,
  warnings: string[],
): void {
  const isDate = (a?: Analysis) => a?.kind === "date" || a?.kind === "datetime";

  for (const [tname, cols] of analyses) {
    const rows = samples[tname]!;
    const t = schema.tables[tname]!;
    const dateCols = [...cols].filter(([, a]) => isDate(a)).map(([c]) => c);
    // Parent lookups are per (foreign key, parent date column), not per child
    // date column: build each one once and reuse it for every child column.
    const byKeyCache = new Map<string, Map<string, unknown>>();
    const byKeyFor = (fkName: string, pt: string, pc: string, pd: string): Map<string, unknown> => {
      const key = `${fkName}\u0000${pd}`;
      let m = byKeyCache.get(key);
      if (!m) {
        m = new Map(samples[pt]!.map((r) => [String(r[pc]), r[pd]] as const));
        byKeyCache.set(key, m);
      }
      return m;
    };

    for (const a of dateCols) {
      if (t.columns[a]!.after) continue;
      const candidates: { source: string; typical: number; lags: number[]; sourceMin: number }[] = [];

      // Same-row: a >= b in every row where both are present.
      for (const b of dateCols) {
        if (a === b) continue;
        const pairs = rows.filter((r) => !isNull(r[a]) && !isNull(r[b])).map((r) => [ms(r[a]), ms(r[b])] as const);
        if (pairs.length < MIN_ROWS_FOR_RULES) continue;
        const holds = pairs.every(([x, y]) => x >= y);
        const strict = pairs.filter(([x, y]) => x > y).length;
        if (holds && strict >= pairs.length / 2) candidates.push({ source: b, typical: median(pairs.map(([, y]) => y)), lags: pairs.map(([x, y]) => (x - y) / DAY_MS), sourceMin: pairs.reduce((m, [, y]) => Math.min(m, y), Infinity) });
      }

      // Through a foreign key: child date >= parent date in every joined row.
      for (const [fkName, fkCol] of Object.entries(t.columns)) {
        if (typeof fkCol.ref !== "string") continue;
        const [pt, pc] = fkCol.ref.split(".") as [string, string];
        const parentRows = samples[pt];
        const parentCols = analyses.get(pt);
        if (!parentRows || !parentCols) continue;
        for (const [pd, pa] of parentCols) {
          if (!isDate(pa)) continue;
          const byKey = byKeyFor(fkName, pt, pc, pd);
          const pairs = rows
            .filter((r) => !isNull(r[a]) && !isNull(r[fkName]) && !isNull(byKey.get(String(r[fkName]))))
            .map((r) => [ms(r[a]), ms(byKey.get(String(r[fkName])))] as const);
          if (pairs.length < MIN_ROWS_FOR_RULES) continue;
          const strict = pairs.filter(([x, y]) => x > y).length;
          if (pairs.every(([x, y]) => x >= y) && strict >= pairs.length / 2) {
            candidates.push({ source: `${fkName}.${pd}`, typical: median(pairs.map(([, y]) => y)), lags: pairs.map(([x, y]) => (x - y) / DAY_MS), sourceMin: pairs.reduce((m, [, y]) => Math.min(m, y), Infinity) });
          }
        }
      }

      if (candidates.length === 0) continue;
      // The latest typical lower bound is the tightest constraint.
      candidates.sort((p, q) => q.typical - p.typical);
      const chosen = candidates[0]!;
      t.columns[a]!.after = chosen.source;
      // A fixed upper bound could leave no valid range once the lower bound moves; the generator extends it.
      delete t.columns[a]!.max;
      const within = estimateWithin(chosen.lags);
      if (within !== undefined) {
        t.columns[a]!.within = within;
        // Keep the inferred minimum only if it can coexist with the lag
        // window for the earliest source date; otherwise the window
        // [source, source + within] could sit entirely below the minimum
        // and generation would have no valid date.
        const childMin = t.columns[a]!.min;
        if (typeof childMin === "string" && ms(childMin) > chosen.sourceMin + within * DAY_MS) delete t.columns[a]!.min;
      }
      warnings.push(`${tname}.${a}: inferred "after ${chosen.source}" (held in every sample row)`);
    }
  }
}

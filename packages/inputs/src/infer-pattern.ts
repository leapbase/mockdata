import { compilePattern } from "@mockdata/core";

/**
 * Infer a `pattern` (the core pattern dialect: literals, classes such as
 * `[A-Z]{3}-[0-9]{4}`, simple quantifiers — see packages/core/src/pattern.ts)
 * from the observed values of a string column, or return undefined when the
 * values do not look like draws from such a pattern.
 *
 * Two shapes are recognised:
 *  - fixed length: vote per position (literal when a position never varies,
 *    otherwise the character class its values fall in), merging adjacent
 *    positions of the same class into a run;
 *  - variable length: split every value into runs of digits / upper / lower /
 *    separator and require the same run structure in every value, with each
 *    run either a constant literal or a class with a `{min,max}` length.
 *
 * A candidate is only kept when it is specific and the values look like
 * independent draws from it:
 *  - enough evidence (>= 8 values, >= 8 distinct; low-cardinality columns are
 *    enums, which take precedence in the caller and here);
 *  - no whitespace or punctuation beyond a small separator set, so free text
 *    (names, cities, sentences) never becomes a pattern;
 *  - the distinct count is compatible with the pattern's space: values drawn
 *    from a small subset (a wide enum, state codes, a foreign key repeating
 *    parent values) repeat far more than uniform pattern draws would;
 *  - full-alphabet letter runs are not word-like (vowel share / letter
 *    frequency), so same-length words do not become `[a-z]{5}`.
 *
 * Classes are narrowed below the canonical `[0-9]` / `[A-Z]` / `[a-z]` only
 * on strong evidence: every observed character falls in a contiguous range
 * (or a small explicit set, or hex) that uniform draws from the canonical
 * class would essentially never stay inside for this many observations.
 * That recovers `[A-C][0-9]{2}` without turning a digit run that merely
 * never showed a 9 into `[0-8]`.
 */

export interface InferredPattern {
  pattern: string;
  /** Number of distinct values the pattern can produce (capped, may be Infinity). */
  space: number;
}

const MIN_VALUES = 8;
const MIN_DISTINCT = 8;
const MAX_VALUE_LENGTH = 80;
const MAX_PATTERN_LENGTH = 100;
const MAX_RUNS = 10;
/** Widest length spread a variable run may have (`{2,6}` yes, `{1,12}` no). */
const MAX_SPREAD = 4;
/** Log-likelihood evidence needed before narrowing a class below canonical. */
const NARROW_EVIDENCE = 20;

const SEPARATORS = new Set(["-", "_", ".", "/", ":", "#", "+"]);
const TYPED_SHAPES = [
  /^\d{4}-\d{2}-\d{2}$/, // date
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/, // datetime
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // uuid
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/, // email
];

type Cat = "D" | "U" | "L";

function catOf(ch: string): Cat | undefined {
  if (ch >= "0" && ch <= "9") return "D";
  if (ch >= "A" && ch <= "Z") return "U";
  if (ch >= "a" && ch <= "z") return "L";
  return undefined;
}

interface ClassInfo {
  body: string;
  size: number;
  /** Pooled letter counts when the class spans a full alphabet (for the word-likeness check). */
  fullLetters?: Map<string, number>;
}

interface Token {
  kind: "literal" | "class";
  /** Literal text (unescaped) for kind "literal". */
  text?: string;
  cls?: ClassInfo;
  min: number;
  max: number;
  /** Character categories present, for class tokens. */
  cats?: Set<Cat>;
  /** Pooled observed characters, for class tokens before classFor runs. */
  pooled?: Map<string, number>;
}

const literal = (text: string): Token => ({ kind: "literal", text, min: text.length, max: text.length });

/** Decide the class for a run from its pooled observed characters. */
function classFor(pooled: Map<string, number>): ClassInfo | undefined {
  const cats = new Set<Cat>();
  let total = 0;
  for (const [ch, n] of pooled) {
    const c = catOf(ch);
    if (!c) return undefined;
    cats.add(c);
    total += n;
  }
  const letters = new Map<string, number>();
  for (const [ch, n] of pooled) if (catOf(ch) !== "D") letters.set(ch.toUpperCase(), (letters.get(ch.toUpperCase()) ?? 0) + n);

  if (cats.size === 1) {
    const cat = [...cats][0]!;
    const canonical = cat === "D" ? "0-9" : cat === "U" ? "A-Z" : "a-z";
    const canonicalSize = cat === "D" ? 10 : 26;
    const chars = [...pooled.keys()].sort();
    const lo = chars[0]!;
    const hi = chars[chars.length - 1]!;
    const rangeSize = hi.charCodeAt(0) - lo.charCodeAt(0) + 1;
    const minCount = Math.min(...pooled.values());
    // Explicit small set, e.g. [FM] or [02468]: only when every member was
    // seen repeatedly and uniform canonical draws would not stay inside it.
    const explicit =
      chars.length <= 6 && chars.length < rangeSize && total >= 16 && minCount >= 2 && total * Math.log(canonicalSize / chars.length) > NARROW_EVIDENCE
        ? { body: chars.join(""), size: chars.length }
        : undefined;
    // Contiguous range, e.g. [A-C] or [0-5].
    const range =
      rangeSize >= 2 && rangeSize < canonicalSize && rangeSize <= Math.ceil(canonicalSize * 0.6) && total * Math.log(canonicalSize / rangeSize) > NARROW_EVIDENCE
        ? { body: `${lo}-${hi}`, size: rangeSize }
        : undefined;
    const narrowed = explicit && range ? (explicit.size <= range.size ? explicit : range) : (explicit ?? range);
    if (narrowed) return narrowed;
    return { body: canonical, size: canonicalSize, fullLetters: cat === "D" ? undefined : letters };
  }

  const has = (c: Cat) => cats.has(c);
  if (has("D") && cats.size === 2 && (has("U") || has("L"))) {
    const upper = has("U");
    const letterChars = [...pooled.keys()].filter((ch) => catOf(ch) !== "D").sort();
    const lo = letterChars[0]!;
    const hi = letterChars[letterChars.length - 1]!;
    const letterCount = [...letters.values()].reduce((a, b) => a + b, 0);
    const digitCount = total - letterCount;
    // Hex: letters never leave A-F / a-f. Uniform [A-Z0-9] draws would show
    // a G-Z letter within a handful of observations.
    if (hi <= (upper ? "F" : "f") && total >= 24 && letterCount >= 4 && digitCount >= 4) {
      return { body: upper ? "0-9A-F" : "0-9a-f", size: 16 };
    }
    // Narrow letter range plus digits, e.g. [A-C0-9].
    const rangeSize = hi.charCodeAt(0) - lo.charCodeAt(0) + 1;
    if (rangeSize <= 13 && letterCount >= 8 && total * Math.log(36 / (rangeSize + 10)) > NARROW_EVIDENCE) {
      return { body: `${lo}-${hi}0-9`, size: rangeSize + 10 };
    }
    return { body: upper ? "A-Z0-9" : "a-z0-9", size: 36, fullLetters: letters };
  }
  if (has("U") && has("L") && !has("D")) return { body: "A-Za-z", size: 52, fullLetters: letters };
  return { body: "A-Za-z0-9", size: 62, fullLetters: letters };
}

/** Escape a literal for the pattern dialect: "." and "+" are only literal inside a class. */
function escapeLiteral(text: string): string {
  return [...text].map((ch) => (ch === "." ? "[.]" : ch === "+" ? "[+]" : ch)).join("");
}

function render(tokens: Token[]): string {
  return tokens
    .map((t) => {
      if (t.kind === "literal") return escapeLiteral(t.text!);
      const quant = t.min === t.max ? (t.min === 1 ? "" : `{${t.min}}`) : `{${t.min},${t.max}}`;
      return `[${t.cls!.body}]${quant}`;
    })
    .join("");
}

function spaceOf(tokens: Token[]): number {
  let log = 0;
  for (const t of tokens) {
    if (t.kind !== "class") continue;
    // Sum_{len=min}^{max} size^len, in log space.
    let sum = 0;
    for (let len = t.min; len <= t.max; len++) sum += t.cls!.size ** (len - t.max);
    log += t.max * Math.log(t.cls!.size) + Math.log(sum);
    if (log > 40) return Infinity;
  }
  return Math.exp(log);
}

/**
 * Full-alphabet letter runs drawn uniformly (a real pattern) have ~19%
 * vowels and near-uniform letter frequencies; words have ~38% vowels and
 * very skewed frequencies. Reject the word-like case.
 */
function wordLike(tokens: Token[]): boolean {
  const letters = new Map<string, number>();
  let total = 0;
  for (const t of tokens) {
    if (!t.cls?.fullLetters) continue;
    for (const [ch, n] of t.cls.fullLetters) {
      letters.set(ch, (letters.get(ch) ?? 0) + n);
      total += n;
    }
  }
  if (total < 40) return false;
  let vowels = 0;
  for (const v of "AEIOU") vowels += letters.get(v) ?? 0;
  const vowelShare = vowels / total;
  const uniformShare = 5 / 26;
  if (vowelShare > 0.28 && vowelShare > uniformShare + 3.5 * Math.sqrt((uniformShare * (1 - uniformShare)) / total)) return true;
  if (total >= 60) {
    const expected = total / 26;
    let chi2 = 0;
    for (let c = 65; c <= 90; c++) {
      const observed = letters.get(String.fromCharCode(c)) ?? 0;
      chi2 += (observed - expected) ** 2 / expected;
    }
    // df = 25: mean 25, sd ~7. Uniform draws essentially never reach 60;
    // English words pass it within ~100 letters.
    if (chi2 > 60) return true;
  }
  return false;
}

/** Shared acceptance checks for a candidate token list. */
function accept(tokens: Token[], values: string[], distinct: number): InferredPattern | undefined {
  if (tokens.length === 0 || tokens.length > 24) return undefined;
  if (!tokens.some((t) => t.kind === "class")) return undefined;
  // A pattern of letters alone (`[A-Z]{4}`, `[a-z]{5}`) is one step from a
  // word list; demand a larger sample before believing it.
  const hasDigit = tokens.some((t) => (t.kind === "class" && t.cats!.has("D")) || (t.kind === "literal" && /\d/.test(t.text!)));
  const hasSeparator = tokens.some((t) => t.kind === "literal" && [...t.text!].some((ch) => SEPARATORS.has(ch)));
  if (!hasDigit && !hasSeparator && values.length < 16) return undefined;
  for (const t of tokens) {
    if (t.kind === "class") {
      t.cls = classFor(t.pooled!);
      if (!t.cls) return undefined;
    }
  }
  if (wordLike(tokens)) return undefined;
  const pattern = render(tokens);
  if (pattern.length > MAX_PATTERN_LENGTH) return undefined;
  const space = spaceOf(tokens);
  // Distinct-count compatibility: uniform draws from this space would show
  // about `expected` distinct values. Far fewer means the values come from
  // a subset (wide enum, code list, foreign-key repeats), not the pattern.
  // (More distinct than expected is fine: that is what `unique` produces.)
  const n = values.length;
  if (n >= 20 && Number.isFinite(space)) {
    const expected = space * (1 - Math.exp(-n / space));
    if (distinct < 0.6 * expected) return undefined;
  } else if (n >= 20 && distinct < 0.6 * n) {
    // Space dwarfs the sample, so uniform draws would be ~all distinct.
    return undefined;
  }
  try {
    const compiled = compilePattern(pattern);
    if (!values.every((v) => compiled.test(v))) return undefined;
  } catch {
    return undefined;
  }
  return { pattern, space };
}

/** Fixed-length inference: vote per position, merge adjacent same-class positions. */
function fixedLength(values: string[], distinct: number): InferredPattern | undefined {
  const len = values[0]!.length;
  type Pos = { literal: string } | { cats: Set<Cat>; pooled: Map<string, number> };
  const positions: Pos[] = [];
  for (let p = 0; p < len; p++) {
    const pooled = new Map<string, number>();
    for (const v of values) pooled.set(v[p]!, (pooled.get(v[p]!) ?? 0) + 1);
    if (pooled.size === 1) {
      const ch = [...pooled.keys()][0]!;
      if (!catOf(ch) && !SEPARATORS.has(ch)) return undefined;
      positions.push({ literal: ch });
      continue;
    }
    const cats = new Set<Cat>();
    for (const ch of pooled.keys()) {
      const c = catOf(ch);
      if (!c) return undefined; // a separator that varies, or mixes with alphanumerics
      cats.add(c);
    }
    positions.push({ cats, pooled });
  }

  const tokens: Token[] = [];
  for (const pos of positions) {
    const last = tokens[tokens.length - 1];
    if ("literal" in pos) {
      if (last?.kind === "literal") {
        last.text = last.text! + pos.literal;
        last.min = last.max = last.text.length;
      } else tokens.push(literal(pos.literal));
      continue;
    }
    const sameCats = last?.kind === "class" && last.cats!.size === pos.cats.size && [...pos.cats].every((c) => last.cats!.has(c));
    if (sameCats) {
      last.min++;
      last.max++;
      for (const [ch, n] of pos.pooled) last.pooled!.set(ch, (last.pooled!.get(ch) ?? 0) + n);
    } else {
      tokens.push({ kind: "class", min: 1, max: 1, cats: new Set(pos.cats), pooled: new Map(pos.pooled) });
    }
  }

  // Smooth a lone position whose class is a subset of a neighbouring run:
  // in `[A-Z0-9]{12}` one position can show only letters by chance, and a
  // uniform run is far more likely than `[A-Z0-9]{5}[A-Z][A-Z0-9]{6}`.
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind !== "class" || t.min !== 1) continue;
    const neighbour = [tokens[i - 1], tokens[i + 1]].find(
      (o) => o?.kind === "class" && o.min >= 2 && [...t.cats!].every((c) => o.cats!.has(c)),
    );
    if (!neighbour) continue;
    neighbour.min++;
    neighbour.max++;
    for (const [ch, n] of t.pooled!) neighbour.pooled!.set(ch, (neighbour.pooled!.get(ch) ?? 0) + n);
    tokens.splice(i, 1);
    i--;
  }
  // Smoothing may have made two same-class runs adjacent; merge them.
  for (let i = 1; i < tokens.length; i++) {
    const a = tokens[i - 1]!;
    const b = tokens[i]!;
    if (a.kind === "class" && b.kind === "class" && a.cats!.size === b.cats!.size && [...b.cats!].every((c) => a.cats!.has(c))) {
      a.min += b.min;
      a.max += b.max;
      for (const [ch, n] of b.pooled!) a.pooled!.set(ch, (a.pooled!.get(ch) ?? 0) + n);
      tokens.splice(i, 1);
      i--;
    }
  }
  return accept(tokens, values, distinct);
}

interface Run {
  /** "D" | "U" | "L" | "A" (alphanumeric) | the separator character itself. */
  kind: string;
  text: string;
}

function tokenize(value: string, coarse: boolean): Run[] | undefined {
  const runs: Run[] = [];
  for (const ch of value) {
    const cat = catOf(ch);
    if (!cat && !SEPARATORS.has(ch)) return undefined;
    const kind = cat ? (coarse ? "A" : cat) : ch;
    const last = runs[runs.length - 1];
    if (last && last.kind === kind && cat) last.text += ch;
    else runs.push({ kind, text: ch });
  }
  return runs;
}

/** Variable-length inference: the same run structure in every value. */
function segmented(values: string[], distinct: number, coarse: boolean): InferredPattern | undefined {
  const allRuns: Run[][] = [];
  for (const v of values) {
    const runs = tokenize(v, coarse);
    if (!runs) return undefined;
    allRuns.push(runs);
  }
  const runCount = allRuns[0]!.length;
  if (runCount === 0 || runCount > MAX_RUNS) return undefined;
  for (const runs of allRuns) {
    if (runs.length !== runCount) return undefined;
    for (let i = 0; i < runCount; i++) if (runs[i]!.kind !== allRuns[0]![i]!.kind) return undefined;
  }

  const tokens: Token[] = [];
  for (let i = 0; i < runCount; i++) {
    const kind = allRuns[0]![i]!.kind;
    const texts = allRuns.map((runs) => runs[i]!.text);
    if (!catOf(kind) && kind !== "A") {
      tokens.push(literal(kind)); // separator, identical everywhere by construction
      continue;
    }
    if (texts.every((t) => t === texts[0])) {
      tokens.push(literal(texts[0]!));
      continue;
    }
    const lengths = texts.map((t) => t.length);
    const min = Math.min(...lengths);
    const max = Math.max(...lengths);
    if (max - min > MAX_SPREAD || max > 64) return undefined;
    const pooled = new Map<string, number>();
    for (const t of texts) for (const ch of t) pooled.set(ch, (pooled.get(ch) ?? 0) + 1);
    const cats = new Set<Cat>();
    for (const ch of pooled.keys()) cats.add(catOf(ch)!);
    if (coarse) {
      // The coarse pass exists for alphanumeric tokens (`[A-Z0-9]{8,12}`).
      // Lowercase-plus-digits of varying length is a username/slug shape,
      // and letters alone are words; both are rejected here.
      if (!cats.has("U") || !cats.has("D")) return undefined;
    }
    tokens.push({ kind: "class", min, max, cats, pooled });
  }

  const classTokens = tokens.filter((t) => t.kind === "class");
  if (classTokens.length === 0) return undefined;
  const hasDigitClass = classTokens.some((t) => t.cats!.has("D"));
  const hasSeparator = tokens.some((t) => t.kind === "literal" && [...t.text!].some((ch) => SEPARATORS.has(ch)));
  const hasLowerClass = classTokens.some((t) => t.cats!.has("L"));
  // Varying-length words, optionally capitalised or hyphenated, have a lower
  // class run and no digit/separator structure to make them codes.
  if (hasLowerClass && !hasDigitClass && !hasSeparator) return undefined;
  if (hasLowerClass && !hasDigitClass && tokens.every((t) => t.kind !== "class" || t.cats!.has("L"))) return undefined;

  // A lowercase literal prefix is copied text ("nick-"), not shape, unless
  // the structure around it is unmistakably a code: a separator plus a
  // digit run of at least 3, or a fixed digit run of at least 4.
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind !== "literal" || !/[a-z]/.test(t.text!)) continue;
    const digitRun = tokens.find((o) => o.kind === "class" && o.cats!.has("D"));
    const codeLike = digitRun !== undefined && ((hasSeparator && digitRun.min >= 3) || (digitRun.min === digitRun.max && digitRun.min >= 4));
    if (!codeLike) return undefined;
  }
  return accept(tokens, values, distinct);
}

/**
 * Infer a pattern from a string column's non-null values. The caller has
 * already applied enum precedence; `distinct` is the distinct value count.
 */
export function inferPattern(values: string[], distinct: number): InferredPattern | undefined {
  const n = values.length;
  if (n < MIN_VALUES || distinct < MIN_DISTINCT) return undefined;
  // Enum precedence, mirrored: a low-cardinality column is an enum even
  // when the caller was told not to emit enums.
  if (distinct <= 12 && distinct <= n / 2) return undefined;
  let minLen = Infinity;
  let maxLen = 0;
  let typed = 0;
  for (const v of values) {
    if (v.length < 2 || v.length > MAX_VALUE_LENGTH) return undefined;
    if (/\s/.test(v)) return undefined;
    minLen = Math.min(minLen, v.length);
    maxLen = Math.max(maxLen, v.length);
    if (TYPED_SHAPES.some((re) => re.test(v))) typed++;
  }
  // Mostly dates / uuids / emails that failed typing for another reason:
  // those types (or a faker hint) describe the column, not a pattern.
  if (typed > n / 2) return undefined;

  if (minLen === maxLen) {
    const fixed = fixedLength(values, distinct);
    if (fixed) return fixed;
  }
  return segmented(values, distinct, false) ?? segmented(values, distinct, true);
}

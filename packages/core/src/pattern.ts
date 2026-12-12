/**
 * The `pattern` dialect: the part of regex syntax the generator (faker's `fromRegExp`) really expands, and nothing
 * else. Faker writes anything it does not understand (`\d`, groups, `|`, anchors) into the value as literal text,
 * so such a pattern could never produce a matching string, and re-checking it with a backtracking `RegExp` let a
 * 30-character pattern run for minutes. Patterns are therefore parsed here into a flat list of
 * "one of these characters, between min and max times" and matched in time linear in the value's length.
 *
 * Supported: literal characters, `.`, classes such as `[A-Z0-9]` or `[^a-f]`, and the quantifiers `?`, `*`, `+`,
 * `{n}` and `{n,m}` on a letter, digit, `.` or class.
 *
 * Generation used to call faker's `fromRegExp` per cell, which re-scans the pattern with several regexes and
 * rebuilds every character class on every row (about two fifths of generation time on the scale benchmark).
 * `compilePatternGenerator` below precompiles the same expansion once per column. It deliberately reproduces
 * `fromRegExp`'s exact RNG consumption — same calls, same order, same character sets (duplicates and quirks
 * included) — so output for a given seed is unchanged.
 */
import type { Faker } from "@faker-js/faker";
import { randBoolean, randInt, type Next } from "./rng.js";

/** Largest `{n}` / `{n,m}` count: a tiny pattern such as `a{1000000}` would otherwise produce megabyte cells. */
export const MAX_PATTERN_REPEAT = 100;

export class PatternError extends Error {}

type Quantifier = "?" | "*" | "+" | "exact" | "range";

interface Token {
  /** Whether a UTF-16 code unit belongs to this atom. */
  has(code: number): boolean;
  min: number;
  max: number;
  kind: "literal" | "dot" | "class";
  /** The literal character, for kind "literal". */
  literal?: string;
  /** Characters a dot/class picks from, in faker's order (duplicates kept), for kind "dot"/"class". */
  charset?: string;
  /** How the repeat count is drawn; undefined means exactly once, with no RNG. */
  quant?: Quantifier;
}

export interface CompiledPattern {
  /** Whole-string match (anchors are implied). */
  test(value: string): boolean;
}

const CLASS_BODY = /^\^?(?:[A-Za-z0-9_]-[A-Za-z0-9_]|[A-Za-z0-9_!@#$&()`.+,/"-])+$/;
const QUANTIFIABLE = /^[.A-Za-z0-9]$/;
const SPECIAL = new Set(["\\", "(", ")", "|", "^", "$", "]", "{", "}", "?", "*", "+"]);

function classToken(body: string): (code: number) => boolean {
  if (!CLASS_BODY.test(body)) {
    throw new PatternError(`unsupported character class [${body}] (use letters, digits, ranges like A-Z and the characters _ - ! @ # $ & ( ) \` . + , / ")`);
  }
  let re: RegExp;
  try {
    re = new RegExp(`[${body}]`);
  } catch {
    throw new PatternError(`invalid character class [${body}]`);
  }
  const ascii = new Uint8Array(128);
  for (let c = 0; c < 128; c++) ascii[c] = re.test(String.fromCharCode(c)) ? 1 : 0;
  return (code) => (code < 128 ? ascii[code] === 1 : re.test(String.fromCharCode(code)));
}

const anyChar = (code: number): boolean => code !== 10 && code !== 13 && code !== 0x2028 && code !== 0x2029;

/** What faker's `string.alphanumeric()` picks from, in its order: digits, lower case, upper case. */
const ALPHANUMERIC = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

/**
 * The character set faker's `fromRegExp` builds for a class body, quirks included: ranges expand in place,
 * duplicates stay (so they are picked more often), a `-` that is not part of a range is dropped, and a negated
 * class toggles membership over digits/upper/lower only. Reproduced once at compile time instead of per cell.
 */
function fakerCharset(body: string): string {
  const negated = body.startsWith("^");
  let rest = negated ? body.slice(1) : body;
  const codes: number[] = [];
  // A leading "-" is taken literally only when something follows it; a lone "-" is scanned (and dropped) below.
  if (rest.length > 1 && rest.startsWith("-")) {
    codes.push(45);
    rest = rest.slice(1);
  }
  const part = /(\d-\d|\w-\w|\d|\w|[-!@#$&()`.+,/"])/;
  let m = part.exec(rest);
  while (m !== null) {
    const text = m[0];
    if (text.includes("-")) {
      // A range "a-z"; a lone "-" splits into empty halves and adds nothing, as in faker.
      const [lo, hi] = text.split("-").map((c) => c.codePointAt(0) ?? NaN) as [number, number];
      for (let c = lo; c <= hi; c++) codes.push(c);
    } else {
      codes.push(text.codePointAt(0)!);
    }
    rest = rest.substring(text.length);
    m = part.exec(rest);
  }
  if (negated) {
    for (const [lo, hi] of [[48, 57], [65, 90], [97, 122]] as const) {
      for (let c = lo; c <= hi; c++) {
        const at = codes.indexOf(c);
        if (at > -1) codes.splice(at, 1);
        else codes.push(c);
      }
    }
  }
  return codes.map((c) => String.fromCodePoint(c)).join("");
}

/** Parse a pattern, throwing `PatternError` (with a message for the schema author) on anything unsupported. */
function parsePattern(pattern: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    let has: (code: number) => boolean;
    let quantifiable = true;
    let kind: Token["kind"] = "literal";
    let literal: string | undefined;
    let charset: string | undefined;
    if (ch === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end === -1) throw new PatternError(`"[" is never closed`);
      const body = pattern.slice(i + 1, end);
      has = classToken(body);
      kind = "class";
      charset = fakerCharset(body);
      i = end + 1;
    } else if (ch === ".") {
      has = anyChar;
      kind = "dot";
      charset = ALPHANUMERIC;
      i++;
    } else if (SPECIAL.has(ch)) {
      throw new PatternError(
        ch === "\\" || ch === "(" || ch === ")" || ch === "|" || ch === "^" || ch === "$"
          ? `"${ch}" is not supported: escapes, groups, alternatives and anchors cannot be generated (write a class such as [0-9] instead of \\d; the whole value is always matched)`
          : `"${ch}" is not expected here`,
      );
    } else {
      const code = ch.charCodeAt(0);
      has = (c) => c === code;
      literal = ch;
      quantifiable = QUANTIFIABLE.test(ch);
      i++;
    }
    let min = 1;
    let max = 1;
    let quant: Quantifier | undefined;
    const q = pattern[i];
    if (q === "?" || q === "*" || q === "+") {
      if (!quantifiable) throw new PatternError(`"${q}" can only follow a letter, a digit, "." or a class`);
      quant = q;
      min = q === "+" ? 1 : 0;
      max = q === "?" ? 1 : Infinity;
      i++;
    } else if (q === "{") {
      const m = /^\{(\d+)(?:,(\d+))?\}/.exec(pattern.slice(i));
      if (!m) throw new PatternError(`"{" must start a count such as {3} or {2,5}`);
      if (!quantifiable) throw new PatternError(`a count can only follow a letter, a digit, "." or a class`);
      quant = m[2] === undefined ? "exact" : "range";
      min = Number(m[1]);
      max = m[2] === undefined ? min : Number(m[2]);
      if (min > max) throw new PatternError(`{${m[1]},${m[2]}} is out of order`);
      if (max > MAX_PATTERN_REPEAT) throw new PatternError(`a count may be at most ${MAX_PATTERN_REPEAT}`);
      i += m[0].length;
    }
    const next = pattern[i];
    if (next === "?" || next === "*" || next === "+" || next === "{") throw new PatternError(`"${next}" cannot follow another quantifier`);
    tokens.push({ has, min, max, kind, literal, charset, quant });
  }
  return tokens;
}

/** Parse a pattern, throwing `PatternError` (with a message for the schema author) on anything unsupported. */
export function compilePattern(pattern: string): CompiledPattern {
  const tokens = parsePattern(pattern);
  const fixed = tokens.every((t) => t.min === t.max);
  const fixedLength = fixed ? tokens.reduce((n, t) => n + t.min, 0) : -1;

  // Fixed patterns expand to one checker per position, so test() is a flat
  // loop with no token property lookups or inner repeat loop.
  const posHas: ((code: number) => boolean)[] | undefined = fixed
    ? tokens.flatMap((t) => new Array<Token["has"]>(t.min).fill(t.has))
    : undefined;

  return {
    test(value: string): boolean {
      const n = value.length;
      if (posHas) {
        // The usual case (`[A-Z]{3}-[0-9]{4}`): one pass, nothing allocated.
        if (n !== fixedLength) return false;
        for (let p = 0; p < n; p++) if (!posHas[p]!(value.charCodeAt(p))) return false;
        return true;
      }
      // reach[p] = some split of the tokens so far consumes exactly the first p characters. One pass per token.
      let reach = new Uint8Array(n + 1);
      reach[0] = 1;
      const run = new Int32Array(n + 1);
      for (const t of tokens) {
        for (let p = n - 1; p >= 0; p--) run[p] = t.has(value.charCodeAt(p)) ? run[p + 1]! + 1 : 0;
        const marks = new Int32Array(n + 2);
        let any = false;
        for (let p = 0; p <= n; p++) {
          if (!reach[p] || run[p]! < t.min) continue;
          marks[p + t.min]!++;
          marks[p + Math.min(run[p]!, t.max) + 1]!--;
          any = true;
        }
        if (!any) return false;
        const next = new Uint8Array(n + 1);
        for (let p = 0, open = 0; p <= n; p++) {
          open += marks[p]!;
          if (open > 0) next[p] = 1;
        }
        reach = next;
        run[n] = 0;
      }
      return reach[n] === 1;
    },
  };
}

/** Repeat count for a token, drawn exactly as faker's `fromRegExp` draws it (including when it draws nothing). */
function drawCount(faker: Faker, next: Next, t: Token): number {
  switch (t.quant) {
    case undefined:
    case "exact":
      return t.min;
    case "?":
      return randBoolean(faker, next) ? 0 : 1;
    case "*":
    case "+": {
      let cap = 1;
      while (randBoolean(faker, next)) cap *= 2;
      return randInt(faker, next, t.quant === "+" ? 1 : 0, cap);
    }
    case "range":
      return randInt(faker, next, t.min, t.max);
  }
}

/** `count` picks from `charset`: one `number.int({max})` per pick, as `helpers.arrayElement` does; none for a single character. */
function drawChars(faker: Faker, next: Next, charset: string, count: number): string {
  if (count === 0) return "";
  if (charset.length === 1) return charset.repeat(count);
  let out = "";
  if (next) {
    const len = charset.length;
    for (let k = 0; k < count; k++) out += charset[Math.floor(next() * len)];
    return out;
  }
  const max = charset.length - 1;
  for (let k = 0; k < count; k++) out += charset[randInt(faker, next, 0, max)];
  return out;
}

/**
 * Precompile a pattern into a per-cell generator that produces exactly what `faker.helpers.fromRegExp(pattern)`
 * would, RNG draw for RNG draw, without re-scanning the pattern or rebuilding character classes per cell.
 *
 * `fromRegExp` expands in three passes, not left to right, and the order is observable in the output for a given
 * seed: first every unquantified `.`, then every quantified letter/digit/`.` (count, then characters), then every
 * class (count, then characters). The phases below keep that order; pieces are assembled in pattern order.
 *
 * Returns undefined when a class has an empty character set (e.g. `[^0-9a-zA-Z]`): `fromRegExp` throws for those
 * only when a character is actually drawn, so the caller falls back to it and keeps that behaviour.
 */
export function compilePatternGenerator(pattern: string): ((faker: Faker, next?: Next) => string) | undefined {
  const tokens = parsePattern(pattern);
  if (tokens.some((t) => t.kind === "class" && t.charset!.length === 0)) return undefined;
  // The usual shape (`[A-Z]{3}-[0-9]{4}`): classes and unquantified literals
  // only. Faker's class phase then draws in pattern order, so the value can be
  // built by direct concatenation — no pieces array to mutate and join per cell.
  if (tokens.every((t) => t.kind === "class" || (t.kind === "literal" && t.quant === undefined))) {
    return (faker: Faker, next?: Next): string => {
      let out = "";
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i]!;
        out += t.kind === "literal" ? t.literal! : drawChars(faker, next, t.charset!, drawCount(faker, next, t));
      }
      return out;
    };
  }
  const dots: number[] = [];
  const quantified: number[] = [];
  const classes: number[] = [];
  const pieces: string[] = tokens.map((t) => (t.kind === "literal" && t.quant === undefined ? t.literal! : ""));
  tokens.forEach((t, idx) => {
    if (t.kind === "class") classes.push(idx);
    else if (t.quant !== undefined) quantified.push(idx);
    else if (t.kind === "dot") dots.push(idx);
  });
  return (faker: Faker, next?: Next): string => {
    for (let i = 0; i < dots.length; i++) pieces[dots[i]!] = drawChars(faker, next, ALPHANUMERIC, 1);
    for (let i = 0; i < quantified.length; i++) {
      const idx = quantified[i]!;
      const t = tokens[idx]!;
      const count = drawCount(faker, next, t);
      pieces[idx] = t.kind === "dot" ? drawChars(faker, next, ALPHANUMERIC, count) : t.literal!.repeat(count);
    }
    for (let i = 0; i < classes.length; i++) {
      const idx = classes[i]!;
      const t = tokens[idx]!;
      pieces[idx] = drawChars(faker, next, t.charset!, drawCount(faker, next, t));
    }
    return pieces.join("");
  };
}

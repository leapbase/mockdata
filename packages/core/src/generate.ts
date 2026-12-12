import type { Faker } from "@faker-js/faker";
// The package index loads every locale (about 40 ms and 37 MB per process or worker thread); this entry loads English only.
import { faker as enFaker } from "@faker-js/faker/locale/en";

const FakerClass = enFaker.constructor as typeof Faker;
import { columnOrder, planGeneration, type GenerationPlan } from "./graph.js";
import { compilePattern, compilePatternGenerator } from "./pattern.js";
import { fastNext, randBoolean, randFloat2dp, randInt, randUnit, type Next } from "./rng.js";
import { parseSchema, type Column, type DataSchemaT } from "./schema.js";

export type Row = Record<string, unknown>;
export type Dataset = Record<string, Row[]>;

export class GenerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GenerationError";
  }
}

const DAY = 86_400_000;
const DEFAULT_MIN_DATE = Date.UTC(2020, 0, 1);
const DEFAULT_MAX_DATE = Date.UTC(2025, 0, 1);

const MIN_FAST_DATE = Date.UTC(1000, 0, 1);
const MAX_FAST_DATE = Date.UTC(9999, 11, 31);

/**
 * Date tables for years 1000-9999, built lazily on first use (~9k entries):
 * epoch day of each Jan 1 (plus a sentinel), and day-of-year -> month/day for
 * leap and non-leap years. Table lookups replace the civil-from-days
 * divisions in both directions; date cells and `after` parsing were each a
 * measurable share of generation/validation time.
 */
let jan1Table: Int32Array | undefined;
let monthOfDoyTable: Uint8Array | undefined; // [leap ? 366 : 0 .. +366)
let dayOfDoyTable: Uint8Array | undefined;
let cumMonthTable: Int32Array | undefined; // [leap ? 12 : 0 .. +12) days before month

function buildDateTables(): void {
  const jan1 = new Int32Array(9001);
  let day = MIN_FAST_DATE / DAY;
  for (let y = 1000; y <= 10000; y++) {
    jan1[y - 1000] = day;
    day += (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 366 : 365;
  }
  const monthOfDoy = new Uint8Array(732);
  const dayOfDoy = new Uint8Array(732);
  const cumMonth = new Int32Array(24);
  const monthLengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  for (let leap = 0; leap <= 1; leap++) {
    let doy = 0;
    for (let m = 0; m < 12; m++) {
      cumMonth[leap * 12 + m] = doy;
      const len = monthLengths[m]! + (leap && m === 1 ? 1 : 0);
      for (let d = 1; d <= len; d++, doy++) {
        monthOfDoy[leap * 366 + doy] = m + 1;
        dayOfDoy[leap * 366 + doy] = d;
      }
    }
  }
  jan1Table = jan1;
  monthOfDoyTable = monthOfDoy;
  dayOfDoyTable = dayOfDoy;
  cumMonthTable = cumMonth;
}

const PAD2: string[] = Array.from({ length: 100 }, (_, i) => (i < 10 ? "0" + i : "" + i));

/** Days since 1970-01-01 as "YYYY-MM-DD", for days in years 1000-9999. */
function isoDay(days: number): string {
  if (!jan1Table) buildDateTables();
  const jan1 = jan1Table!;
  // Estimate the year, then adjust by table lookup (off by at most a year or two).
  let y = 1970 + Math.floor(days / 365.2425);
  if (y < 1000) y = 1000;
  else if (y > 9999) y = 9999;
  while (jan1[y - 999]! <= days) y++;
  while (jan1[y - 1000]! > days) y--;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 366 : 0;
  const doy = days - jan1[y - 1000]!;
  return y + "-" + PAD2[monthOfDoyTable![leap + doy]!] + "-" + PAD2[dayOfDoyTable![leap + doy]!];
}

/**
 * The same text as `new Date(ms).toISOString()` (`.slice(0, 10)` for a date), about ten times cheaper: date cells
 * were a fifth of generation time. Anything outside whole milliseconds in years 1000-9999 takes the slow path.
 */
export function isoDate(ms: number): string {
  if (!(ms >= MIN_FAST_DATE && ms <= MAX_FAST_DATE)) return new Date(ms).toISOString().slice(0, 10);
  return isoDay(Math.floor(ms / DAY));
}

export function isoDateTime(ms: number): string {
  if (!(ms >= MIN_FAST_DATE && ms <= MAX_FAST_DATE) || !Number.isInteger(ms)) return new Date(ms).toISOString();
  const days = Math.floor(ms / DAY);
  let r = ms - days * DAY;
  const h = Math.floor(r / 3_600_000);
  r -= h * 3_600_000;
  const mi = Math.floor(r / 60_000);
  r -= mi * 60_000;
  const sec = Math.floor(r / 1000);
  r -= sec * 1000;
  const msPart = r < 10 ? "00" + r : r < 100 ? "0" + r : "" + r;
  return isoDay(days) + "T" + PAD2[h] + ":" + PAD2[mi] + ":" + PAD2[sec] + "." + msPart + "Z";
}

/**
 * `Date.parse` for the canonical "YYYY-MM-DD" this generator writes, without the general parser. Days 29-31 depend
 * on the month, so they (and every other shape, datetimes included) go to `Date.parse`.
 */
export function parseIsoDate(s: string): number {
  if (s.length !== 10 || s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45) return Date.parse(s);
  const c0 = s.charCodeAt(0) - 48, c1 = s.charCodeAt(1) - 48, c2 = s.charCodeAt(2) - 48, c3 = s.charCodeAt(3) - 48;
  const c5 = s.charCodeAt(5) - 48, c6 = s.charCodeAt(6) - 48, c8 = s.charCodeAt(8) - 48, c9 = s.charCodeAt(9) - 48;
  // (c >>> 0) <= 9 rejects negatives and non-digits alike, without a per-call closure.
  if (!((c0 >>> 0) <= 9 && (c1 >>> 0) <= 9 && (c2 >>> 0) <= 9 && (c3 >>> 0) <= 9 && (c5 >>> 0) <= 9 && (c6 >>> 0) <= 9 && (c8 >>> 0) <= 9 && (c9 >>> 0) <= 9)) return Date.parse(s);
  const y = c0 * 1000 + c1 * 100 + c2 * 10 + c3;
  const m = c5 * 10 + c6;
  const d = c8 * 10 + c9;
  if (y < 1000 || m < 1 || m > 12 || d < 1 || d > 28) return Date.parse(s);
  if (!jan1Table) buildDateTables();
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 12 : 0;
  return (jan1Table![y - 1000]! + cumMonthTable![leap + m - 1]! + d - 1) * DAY;
}

function toMs(v: number | string | undefined, fallback: number): number {
  if (v === undefined) return fallback;
  const ms = typeof v === "number" ? v : Date.parse(v);
  if (Number.isNaN(ms)) throw new GenerationError(`Invalid date bound: ${v}`);
  return ms;
}

function resolveOwner(faker: Faker, path: string): unknown {
  const parts = path.split(".");
  parts.pop();
  return parts.reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], faker);
}

/**
 * Fast paths for the faker helpers that dominate generation when a schema has
 * name/email/uuid columns: `person.fullName`/`firstName`/`lastName`,
 * `internet.username`/`email`, and `string.uuid`. Faker's versions route
 * through `helpers.fake`/`mustache` template scans, `arrayElement`/
 * `weightedArrayElement` (allocating option/weight objects per call), and
 * `number.int({…})` validation per draw — together the largest single share
 * of generate() self-time after Phase 1 on a mixed schema.
 *
 * These reproduce faker v10's exact RNG consumption (same draws, same order,
 * including the no-draw case for a one-element list and uuid's variant digit
 * being drawn last, after all 30 hex digits), so same-seed output is
 * unchanged; a test pins the equivalence against faker directly so an upgrade
 * that changes the draw order fails loudly. The bundle is only built when the
 * locale definitions have exactly the shapes/templates replicated here
 * (English names of letters/apostrophes/hyphens/spaces, the four name
 * templates, the two last-name templates); anything else falls back to the
 * faker call, as does a missing fast `next`.
 */
interface SexLists {
  female: string[];
  male: string[];
  generic: string[];
  /** weightedArrayElement weights for [sex list, generic list], per sex. */
  femaleWeight: number;
  maleWeight: number;
  genericWeight: number;
}

interface FastPerson {
  first: SexLists;
  prefix: SexLists;
  lastGeneric: string[];
  /** Cumulative weights of the last-name templates, in definition order. */
  lastTemplateAt: number[];
  lastTemplateTotal: number;
  lastTemplateHyphen: boolean[];
  suffix: string[];
  freeEmail: string[];
  /** Cumulative weights of the full-name templates, in definition order. */
  nameTemplateAt: number[];
  nameTemplateTotal: number;
  /** Per name template: 0 plain, 1 prefix, 2 suffix, 3 prefix+suffix. */
  nameTemplateKind: number[];
}

const NAME_TEMPLATES = new Map<string, number>([
  ["{{person.firstName}} {{person.lastName}}", 0],
  ["{{person.prefix}} {{person.firstName}} {{person.lastName}}", 1],
  ["{{person.firstName}} {{person.lastName}} {{person.suffix}}", 2],
  ["{{person.prefix}} {{person.firstName}} {{person.lastName}} {{person.suffix}}", 3],
]);
const LAST_TEMPLATES = new Map<string, boolean>([
  ["{{person.last_name.generic}}", false],
  ["{{person.last_name.generic}}-{{person.last_name.generic}}", true],
]);
/** Names the username/email transforms below are exact for (faker's NFKD/transliteration steps are identity on these). */
const PLAIN_NAME = /^[A-Za-z' -]+$/;

function stringList(v: unknown, plain = false): string[] | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined;
  for (const s of v) {
    if (typeof s !== "string" || (plain && !PLAIN_NAME.test(s))) return undefined;
  }
  return v as string[];
}

function sexLists(v: unknown, plain = false): SexLists | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  const female = stringList(o.female, plain);
  const male = stringList(o.male, plain);
  const generic = stringList(o.generic, plain);
  if (!female || !male || !generic) return undefined;
  return {
    female,
    male,
    generic,
    femaleWeight: 3 * Math.sqrt(female.length),
    maleWeight: 3 * Math.sqrt(male.length),
    genericWeight: Math.sqrt(generic.length),
  };
}

/** Cumulative weights for a [{value, weight}] definition, or undefined if any entry is not a known template. */
function templateWeights<K>(v: unknown, known: Map<string, K>): { at: number[]; total: number; kinds: K[] } | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined;
  const at: number[] = [];
  const kinds: K[] = [];
  let total = 0;
  for (const entry of v) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const { value, weight } = entry as { value?: unknown; weight?: unknown };
    if (typeof value !== "string" || !known.has(value)) return undefined;
    if (typeof weight !== "number" || !(weight > 0)) return undefined;
    total += weight;
    at.push(total);
    kinds.push(known.get(value)!);
  }
  return { at, total, kinds };
}

function buildFastPerson(faker: Faker): FastPerson | undefined {
  const defs = faker.definitions as unknown as Record<string, Record<string, unknown> | undefined>;
  const person = defs.person;
  const rawPerson = (defs.raw as Record<string, Record<string, unknown> | undefined> | undefined)?.person;
  if (!person || !rawPerson) return undefined;
  const first = sexLists(person.first_name, true);
  const prefix = sexLists(person.prefix);
  const last = person.last_name as Record<string, unknown> | undefined;
  const lastGeneric = last ? stringList(last.generic, true) : undefined;
  const lastPattern = rawPerson.last_name_pattern as Record<string, unknown> | undefined;
  // Only the generic-only pattern shape is replicated (faker's list choice is then draw-free).
  if (!lastPattern || lastPattern.female !== undefined || lastPattern.male !== undefined) return undefined;
  const lastTemplates = templateWeights(lastPattern.generic, LAST_TEMPLATES);
  const nameTemplates = templateWeights(person.name, NAME_TEMPLATES);
  const suffix = stringList(person.suffix);
  const freeEmail = stringList(defs.internet?.free_email);
  if (!first || !prefix || !lastGeneric || !lastTemplates || !nameTemplates || !suffix || !freeEmail) return undefined;
  return {
    first,
    prefix,
    lastGeneric,
    lastTemplateAt: lastTemplates.at,
    lastTemplateTotal: lastTemplates.total,
    lastTemplateHyphen: lastTemplates.kinds,
    suffix,
    freeEmail,
    nameTemplateAt: nameTemplates.at,
    nameTemplateTotal: nameTemplates.total,
    nameTemplateKind: nameTemplates.kinds,
  };
}

/** Definition lists are shared across Faker instances; validate/build once per locale bundle. */
const fastPersonCache = new WeakMap<object, FastPerson | undefined>();

function fastPersonFor(faker: Faker): FastPerson | undefined {
  const key = (faker.definitions as unknown as Record<string, unknown>).raw;
  if (typeof key !== "object" || key === null) return buildFastPerson(faker);
  if (!fastPersonCache.has(key)) fastPersonCache.set(key, buildFastPerson(faker));
  return fastPersonCache.get(key);
}

/** helpers.arrayElement: one int draw, none for a single entry. */
function pickFrom(next: () => number, arr: string[]): string {
  return arr.length > 1 ? arr[Math.floor(next() * arr.length)]! : arr[0]!;
}

/** Faker's sex-list choice: weightedArrayElement([{3√|sex|, sex}, {√|generic|, generic}]), one float draw. */
function pickSexList(next: () => number, lists: SexLists, female: boolean): string[] {
  const sexWeight = female ? lists.femaleWeight : lists.maleWeight;
  const r = next() * (sexWeight + lists.genericWeight);
  return r < sexWeight ? (female ? lists.female : lists.male) : lists.generic;
}

/** weightedArrayElement over precomputed cumulative weights: r = next() * total, first cumulative > r. */
function pickTemplate(next: () => number, at: number[], total: number): number {
  const r = next() * total;
  for (let i = 0; i < at.length; i++) if (r < at[i]!) return i;
  return at.length - 1;
}

function fastFirstName(fp: FastPerson, next: () => number, female?: boolean): string {
  // No sex given: faker draws one (sexType) before choosing the list.
  const f = female ?? next() < 0.5; // arrayElement(["female", "male"]): index 0 iff draw < 0.5
  return pickFrom(next, pickSexList(next, fp.first, f));
}

function fastLastName(fp: FastPerson, next: () => number, female?: boolean): string {
  if (female === undefined) next(); // sexType draw, even though only the generic pattern exists
  const hyphen = fp.lastTemplateHyphen[pickTemplate(next, fp.lastTemplateAt, fp.lastTemplateTotal)]!;
  const a = pickFrom(next, fp.lastGeneric);
  return hyphen ? a + "-" + pickFrom(next, fp.lastGeneric) : a;
}

function fastFullName(fp: FastPerson, next: () => number): string {
  const female = next() < 0.5;
  const first = fastFirstName(fp, next, female);
  const last = fastLastName(fp, next, female);
  const kind = fp.nameTemplateKind[pickTemplate(next, fp.nameTemplateAt, fp.nameTemplateTotal)]!;
  // mustache resolves placeholders left to right: prefix (if any) draws before suffix (if any).
  const pre = kind === 1 || kind === 3 ? pickFrom(next, pickSexList(next, fp.prefix, female)) + " " : "";
  const suf = kind >= 2 ? " " + pickFrom(next, fp.suffix) : "";
  return pre + first + " " + last + suf;
}

function fastUsername(fp: FastPerson, next: () => number): string {
  const first = fastFirstName(fp, next);
  const last = fastLastName(fp, next);
  const sep = next() < 0.5 ? "." : "_"; // arrayElement([".", "_"])
  const num = Math.floor(next() * 100); // number.int(99)
  const which = Math.floor(next() * 3); // arrayElement over the three shapes
  const s = which === 0 ? first + sep + last + num : which === 1 ? first + sep + last : first + num;
  // Faker then NFKD-normalises, transliterates, and strips apostrophes/spaces; on the
  // validated plain names only the strip can change anything.
  return s.includes("'") || s.includes(" ") ? s.replaceAll("'", "").replaceAll(" ", "") : s;
}

function fastEmail(fp: FastPerson, next: () => number): string {
  const provider = pickFrom(next, fp.freeEmail); // provider default is drawn before username()
  let user = fastUsername(fp, next);
  // Faker strips [^A-Za-z0-9._+-], truncates to 50, collapses "..", strips a leading/trailing
  // dot. A plain-name username is already in that charset with at most one dot, never leading;
  // only truncation (and a dot it could leave last) can bite.
  if (user.length > 50) {
    user = user.substring(0, 50);
    if (user.endsWith(".")) user = user.slice(0, -1);
  }
  return user + "@" + provider;
}

const HEX = "0123456789abcdef";

/** string.uuid(): 30 hex draws in template order, then the variant digit (replaceAll("x") runs before "y"). */
function fastUuid(next: () => number): string {
  let x = "";
  for (let i = 0; i < 30; i++) x += HEX[Math.floor(next() * 16)];
  const y = HEX[8 + Math.floor(next() * 4)];
  return x.slice(0, 8) + "-" + x.slice(8, 12) + "-4" + x.slice(12, 15) + "-" + y + x.slice(15, 18) + "-" + x.slice(18, 30);
}

/**
 * Per-column work hoisted out of the per-row loop (PERF-M1): the faker
 * method is resolved once, a `pattern` is precompiled once, the lorem word
 * list is looked up once, `ref`/`after` are split once, and an `after`
 * rule that reads through a foreign key has that key's target split once.
 * Date bounds are parsed once by generateTable for date/datetime columns.
 * None of this consumes RNG, so output for a given seed is unchanged.
 */
interface ColumnPlan {
  col: Column;
  name: string;
  /** Parsed date bounds for date/datetime columns (undefined = no bound). */
  minMs?: number;
  maxMs?: number;
  /** Resolved faker method for string faker columns (undefined method = unknown path; the error is still raised lazily, on first use, as before). */
  fakerOwner?: Record<string, unknown>;
  fakerFn?: unknown;
  /** Precompiled `pattern` expansion (undefined = fall back to faker's fromRegExp, e.g. an empty character class). */
  patternGenerate?: (faker: Faker, next?: Next) => string;
  /** Faker's lorem word list, for plain string columns (see generateValue). */
  loremWords?: string[];
  /** Foreign-key target, split once. */
  refTable?: string;
  refColumn?: string;
  /** `after` rule, split once: same-row column, or foreign-key column + parent column. */
  afterFirst?: string;
  afterSecond?: string;
  /** `after` through a foreign key: that key's ref target, split once. */
  afterParentTable?: string;
  afterParentColumn?: string;
  /** Set by generateTable, once per column instead of once per cell: "table.column", and what that key looks up. */
  where?: string;
  isDeferred?: boolean;
  minimum?: { pool: Row[]; column: string; count: number };
  used?: ParentUsage;
  /**
   * Stratified null assignment (see stratifyColumn): which rows are null,
   * decided up front with an exact count. "none"/"all" avoid an array when
   * the count is 0 or every row. Undefined = not stratified (per-row draw).
   */
  nullMask?: NullMask;
  /** Stratified enum values aligned by row index, with nulls in the null rows. */
  enumValues?: unknown[];
  /** Hoisted column flags/bounds so the row loop avoids repeated property lookups and Number() conversions. */
  nullable: boolean;
  nullRate: number;
  isUnique: boolean;
  isLlm: boolean;
  /** Integer/float draw bounds, pre-ceiled/floored: value = floor(next() * span + lo) (float: /100). span < 1 or NaN = faker's error path. */
  numLo: number;
  numSpan: number;
  enumWeightsTotal?: number;
  /** Foreign-key per-parent cap (unique = 1) and distribution, hoisted. */
  cap: number;
  isZipf: boolean;
  /** Balanced uniform FK fan-out applies (see isBalancedUniform); hoisted so pickParent stays branch-light. */
  isBalanced: boolean;
  /** Fast faker-helper path for this column (see FastPerson); only used when a fast `next` exists. */
  fast?: "uuid" | "email" | "fullName" | "firstName" | "lastName" | "username";
  fastPerson?: FastPerson;
  /** Set by generateTable: the `after` foreign key is deferred (error if read), and the minPerParent prefix length. */
  afterDeferred?: boolean;
  minimumEnd?: number;
  /** Unique-value set for this column, created once by generateTable instead of a Map lookup per cell. */
  seenSet?: Set<unknown>;
  /** `after` through a foreign key: parent-row index built lazily on this plan (one table/validate column per plan). */
  afterRows?: Map<unknown, Row>;
  afterUpTo?: number;
  /** Lower bound per foreign-key value, so shared parents are parsed once. */
  afterLowerCache?: Map<unknown, number | undefined>;
  /**
   * Stratified after/within lag assignment (see stratifyColumn): the
   * Latin-hypercube stratum each row's lag quantile falls in, aligned by row
   * index (-1 for rows stratified null), and how many strata there are.
   * Undefined = not stratified (per-row iid quantile; still whole-day for
   * date targets, so the endpoint day keeps real mass).
   */
  lagStrata?: Int32Array;
  lagCount?: number;
}

type NullMask = Uint8Array | "none" | "all";

function isStratifiedNull(mask: NullMask, index: number): boolean {
  return mask === "all" || (mask !== "none" && mask[index] === 1);
}

const FAST_FAKER_PATHS = new Map<string, ColumnPlan["fast"]>([
  ["person.fullName", "fullName"],
  ["person.firstName", "firstName"],
  ["person.lastName", "lastName"],
  ["internet.username", "username"],
  ["internet.email", "email"],
]);

function planColumn(schema: DataSchemaT, tname: string, cname: string, faker?: Faker): ColumnPlan {
  const col = schema.tables[tname]!.columns[cname]!;
  const plan: ColumnPlan = {
    col,
    name: cname,
    nullable: col.nullable === true,
    nullRate: col.nullRate ?? 0.1,
    isUnique: col.unique === true || col.primaryKey === true,
    isLlm: col.llm !== undefined,
    numLo: 0,
    numSpan: 0,
    cap: col.unique ? 1 : col.maxPerParent ?? Infinity,
    isZipf: col.distribution === "zipf",
    isBalanced: false,
  };
  if (col.type === "integer") {
    plan.numLo = Math.ceil(Number(col.min ?? 0));
    plan.numSpan = Math.floor(Number(col.max ?? 1_000_000)) - plan.numLo + 1;
  } else if (col.type === "float") {
    // randFloat2dp draws int(min*100, max*100)/100; an inverted/NaN range keeps faker's error (span NaN/<1 handled there).
    plan.numLo = Math.ceil(Number(col.min ?? 0) * 100);
    plan.numSpan = Math.floor(Number(col.max ?? 1000) * 100) - plan.numLo + 1;
  }
  if (col.enumWeights) plan.enumWeightsTotal = col.enumWeights.reduce((sum, weight) => sum + weight, 0);
  if (faker && !col.enum) {
    if (col.type === "uuid") plan.fast = "uuid";
    else if (col.type === "email") {
      plan.fast = "email";
      plan.fastPerson = fastPersonFor(faker);
      if (!plan.fastPerson) plan.fast = undefined;
    } else if (col.type === "string" && col.faker && !col.pattern) {
      const fast = FAST_FAKER_PATHS.get(col.faker);
      if (fast) {
        plan.fastPerson = fastPersonFor(faker);
        if (plan.fastPerson) plan.fast = fast;
      }
    }
  }
  if (col.faker && faker) {
    plan.fakerOwner = resolveOwner(faker, col.faker) as Record<string, unknown> | undefined;
    plan.fakerFn = plan.fakerOwner?.[col.faker.split(".").pop()!];
  }
  if (faker && col.type === "string" && !col.enum) {
    if (col.pattern) {
      // An invalid pattern (schema not run through parseSchema) keeps faker's error, raised per cell as before.
      try {
        plan.patternGenerate = compilePatternGenerator(col.pattern);
      } catch {
        plan.patternGenerate = undefined;
      }
    } else if (!col.faker) {
      const words = faker.definitions.lorem.word;
      if (Array.isArray(words) && words.length > 0) plan.loremWords = words;
    }
  }
  if (col.ref) {
    const [pt, pc] = col.ref.split(".") as [string, string];
    plan.refTable = pt;
    plan.refColumn = pc;
    plan.isBalanced = isBalancedUniform(col, pt === tname);
  }
  if (col.after) {
    const parts = col.after.split(".");
    plan.afterFirst = parts[0]!;
    if (parts.length === 2) {
      plan.afterSecond = parts[1]!;
      const fkCol = schema.tables[tname]!.columns[parts[0]!]!;
      const [pt, pc] = fkCol.ref!.split(".") as [string, string];
      plan.afterParentTable = pt;
      plan.afterParentColumn = pc;
    }
  }
  return plan;
}

function generateValue(faker: Faker, next: Next, plan: ColumnPlan, lowerBoundMs?: number, rowIndex?: number): unknown {
  const col = plan.col;
  if (col.enum) {
    if (!col.enumWeights) {
      // helpers.arrayElement's one int draw (none for a single entry)
      return next && col.enum.length > 1 ? col.enum[Math.floor(next() * col.enum.length)] : col.enum[randInt(faker, next, 0, col.enum.length - 1)];
    }
    let pick = randUnit(faker, next) * (plan.enumWeightsTotal ?? col.enumWeights.reduce((sum, weight) => sum + weight, 0));
    for (let i = 0; i < col.enumWeights.length; i++) {
      pick -= col.enumWeights[i]!;
      if (pick < 0) return col.enum[i];
    }
    for (let i = col.enumWeights.length - 1; i >= 0; i--) {
      if (col.enumWeights[i]! > 0) return col.enum[i];
    }
  }
  switch (col.type) {
    case "integer":
      if (next && plan.numSpan >= 1) return plan.numSpan === 1 ? plan.numLo : Math.floor(next() * plan.numSpan + plan.numLo);
      return randInt(faker, next, Number(col.min ?? 0), Number(col.max ?? 1_000_000));
    case "float":
      if (next && plan.numSpan >= 1) return (plan.numSpan === 1 ? plan.numLo : Math.floor(next() * plan.numSpan + plan.numLo)) / 100;
      return randFloat2dp(faker, next, Number(col.min ?? 0), Number(col.max ?? 1000));
    case "boolean":
      return next ? next() < 0.5 : randBoolean(faker, next);
    case "uuid":
      return next && plan.fast === "uuid" ? fastUuid(next) : faker.string.uuid();
    case "email":
      return next && plan.fastPerson ? fastEmail(plan.fastPerson, next).toLowerCase() : faker.internet.email().toLowerCase();
    case "date":
    case "datetime": {
      const min = Math.max(plan.minMs ?? DEFAULT_MIN_DATE, lowerBoundMs ?? -Infinity);
      const span = col.within !== undefined && lowerBoundMs !== undefined ? lowerBoundMs + col.within * DAY : undefined;
      const max = Math.min(plan.maxMs ?? (span ?? Math.max(DEFAULT_MAX_DATE, min + 365 * DAY)), span ?? Infinity);
      if (min > max) throw new GenerationError(`Empty date range [${new Date(min).toISOString()}, ${new Date(max).toISOString()}]`);
      if (lowerBoundMs === undefined) {
        // Plain date/datetime columns keep the old uniform-millisecond draw
        // untouched: stratifying those too is what cost diversity in the
        // Latin-hypercube experiment, and their declared-max day staying
        // near-unreachable is a separate, known gap.
        const lo = Math.ceil(min);
        const range = Math.floor(max) - lo + 1;
        const ms = next && range > 1 ? Math.floor(next() * range + lo) : randInt(faker, next, min, max);
        return col.type === "date" ? isoDate(ms) : isoDateTime(ms);
      }
      // After/within target: draw a lag quantile over the effective window
      // [min, max] (after source, within cap and declared bounds already
      // folded in above). Non-unique columns get a pre-assigned shuffled
      // stratum (see stratifyColumn) with one jitter draw inside it, so lags
      // spread evenly across the window instead of clustering by chance —
      // short within-windows in particular used to realise only a subset of
      // their possible lags. Unique columns (retried on collision) and any
      // unstratified row draw the quantile iid. Either way it is one RNG
      // draw per cell in the usual case, as the old millisecond draw was.
      const stratum = rowIndex !== undefined ? plan.lagStrata?.[rowIndex] : undefined;
      const quantile = (): number =>
        stratum !== undefined && stratum >= 0 && plan.lagCount ? (stratum + randUnit(faker, next)) / plan.lagCount : randUnit(faker, next);
      if (col.type === "date") {
        // Pick a whole day uniformly from the days inside the window. A
        // uniform millisecond floored to a day gives the endpoint day
        // (source + within, or the declared max) essentially zero mass —
        // only the single midnight instant lands on it — so lags of exactly
        // `within` days never occurred. Whole days give every reachable lag,
        // endpoint included, equal mass. Days are also the only values that
        // can satisfy the invariant when the source is a datetime: the first
        // day at or after it, never the floored same day before it.
        const firstDay = Math.ceil(min / DAY);
        const lastDay = Math.floor(max / DAY);
        if (firstDay > lastDay) {
          throw new GenerationError(`Empty date range [${new Date(min).toISOString()}, ${new Date(max).toISOString()}]`);
        }
        const day = firstDay + Math.min(lastDay - firstDay, Math.floor(quantile() * (lastDay - firstDay + 1)));
        return isoDate(day * DAY);
      }
      // Datetime target: the quantile maps to a millisecond in the window,
      // so time-of-day stays spread and the endpoint instant has no special
      // mass, as a continuous lag should.
      const lo = Math.ceil(min);
      const hi = Math.floor(max);
      if (lo >= hi) return isoDateTime(lo === hi ? lo : min); // collapsed window: no draw, as randInt behaved
      return isoDateTime(lo + Math.min(hi - lo, Math.floor(quantile() * (hi - lo + 1))));
    }
    case "string": {
      if (col.pattern) return plan.patternGenerate ? plan.patternGenerate(faker, next) : faker.helpers.fromRegExp(col.pattern);
      if (col.faker) {
        if (next && plan.fastPerson) {
          switch (plan.fast) {
            case "fullName":
              return fastFullName(plan.fastPerson, next);
            case "firstName":
              return fastFirstName(plan.fastPerson, next);
            case "lastName":
              return fastLastName(plan.fastPerson, next);
            case "username":
              return fastUsername(plan.fastPerson, next);
            case "email":
              return fastEmail(plan.fastPerson, next);
          }
        }
        const fn = plan.fakerFn;
        if (typeof fn !== "function") throw new GenerationError(`Unknown faker path "${col.faker}"`);
        return String((fn as () => unknown).call(plan.fakerOwner));
      }
      // faker.lorem.words(3), without its per-word copy of the ~1000-word list (and helpers.multiple's
      // Array.from): each word is one arrayElement pick, i.e. one number.int({max}) — same draws, same output.
      const words = plan.loremWords;
      if (words) {
        if (next && words.length > 1) {
          const n = words.length;
          return words[Math.floor(next() * n)] + " " + words[Math.floor(next() * n)] + " " + words[Math.floor(next() * n)];
        }
        const max = words.length - 1;
        return words[randInt(faker, next, 0, max)] + " " + words[randInt(faker, next, 0, max)] + " " + words[randInt(faker, next, 0, max)];
      }
      return faker.lorem.words(3);
    }
  }
}

/** Max children a single parent row may have for this foreign key. */
function parentCap(col: Column): number {
  if (col.unique) return 1;
  return col.maxPerParent ?? Infinity;
}

/**
 * How many children each parent row has, and which parents still have room. Finding "the first parent at or after
 * `start` with spare capacity" is a union-find over full parents (each full parent points at the next index, with
 * path compression), so a long run of full parents is skipped in near-constant time instead of probed one by one.
 * That matters for zipf skew, which piles picks onto the first few parents: a linear probe was quadratic.
 */
export class ParentUsage {
  // Typed arrays (grown by doubling) instead of number[]: a 50k-parent pool
  // otherwise keeps four boxed-element arrays alive for the whole table.
  private counts = new Int32Array(0);
  /** next[i] is i while parent i has room; once full it points further along. */
  private next = new Int32Array(0);
  /**
   * Stratified Zipf state (see pickZipf): a min-heap of parent indexes keyed by `zipfAt`, the virtual time of
   * each parent's next scheduled child. `zipfSeen` parents have been scheduled; `zipfTime` is the virtual time
   * of the most recent pick, so parents joining a growing pool (self references) schedule from "now".
   */
  private zipfHeap = new Int32Array(0);
  private zipfHeapSize = 0;
  private zipfAt = new Float64Array(0);
  private zipfSeen = 0;
  private zipfTime = 0;
  /**
   * Balanced uniform state (see primeBalanced): the shuffled queue of parent indexes for the column's
   * discretionary rows (undefined entries are rows past total capacity), how much of it has been consumed, and
   * the per-parent cap for marking parents full as entries are taken.
   */
  private balancedQueue: (number | undefined)[] = [];
  private balancedCursor = 0;
  private balancedCap = Infinity;

  private ensure(size: number): void {
    if (this.next.length >= size) return;
    // Growing pools (self references) add parents with room at the end.
    const cap = Math.max(size, this.next.length * 2, 16);
    const counts = new Int32Array(cap);
    counts.set(this.counts);
    const next = new Int32Array(cap);
    next.set(this.next);
    for (let i = this.next.length; i < cap; i++) next[i] = i;
    this.counts = counts;
    this.next = next;
    // Zipf arrays are allocated lazily in pickZipf: most foreign keys are uniform.
    if (this.zipfAt.length > 0) {
      const zipfAt = new Float64Array(cap);
      zipfAt.set(this.zipfAt);
      const zipfHeap = new Int32Array(cap);
      zipfHeap.set(this.zipfHeap.subarray(0, this.zipfHeapSize));
      this.zipfAt = zipfAt;
      this.zipfHeap = zipfHeap;
    }
  }

  private ensureZipf(size: number): void {
    this.ensure(size);
    if (this.zipfAt.length >= size) return;
    const cap = Math.max(size, this.zipfAt.length * 2, 16);
    const zipfAt = new Float64Array(cap);
    zipfAt.set(this.zipfAt);
    const zipfHeap = new Int32Array(cap);
    zipfHeap.set(this.zipfHeap.subarray(0, this.zipfHeapSize));
    this.zipfAt = zipfAt;
    this.zipfHeap = zipfHeap;
  }

  /** The first index >= i below `size` that still has room, or `size` if there is none. */
  private find(i: number, size: number): number {
    const next = this.next;
    let root = i;
    while (root < size && next[root] !== root) root = next[root]!;
    if (root > size) root = size;
    // Path compression: everything on the way now points straight at the answer.
    let node = i;
    while (node < size && next[node] !== node) {
      const following = next[node]!;
      next[node] = root;
      node = following;
    }
    return root;
  }

  /**
   * Take one slot from the first parent at or after `start` (wrapping round) with room under `cap`, as a forward
   * probe would. Undefined when every parent is full. Children are counted even with no cap: a later zipf pick
   * for the same column (after minPerParent's required children) schedules around the counts already taken.
   */
  pick(start: number, poolSize: number, cap: number): number | undefined {
    if (poolSize === 0) return undefined;
    this.ensure(poolSize);
    let idx = this.find(start, poolSize);
    if (idx >= poolSize) {
      idx = this.find(0, poolSize);
      if (idx >= start) return undefined; // wrapped all the way round
    }
    const n = this.counts[idx]! + 1;
    this.counts[idx] = n;
    if (n >= cap) this.next[idx] = idx + 1;
    return idx;
  }

  /**
   * Prime the balanced uniform fan-out for one foreign key column: a shuffled queue holding each parent
   * floor/ceil times for the column's `slots` discretionary (non-null, past any minPerParent prefix) rows, so
   * realised counts differ by at most one instead of the wide spread iid uniform picks leave when children per
   * parent is small. `alreadyPerParent` children (the minPerParent minimum) count towards the cap, so a unique
   * or maxPerParent cap limits the queue per parent and any rows past total capacity become undefined entries
   * shuffled among the rest — capacity exhaustion then lands on random rows, not the last ones. Shuffling the
   * whole multiset (rather than dealing parents in permutation rounds) keeps the assignment exchangeable across
   * rows, with no periodic block structure. Same seed still reproduces the same dataset, but same-seed values
   * change vs iid picks, and rows are negatively correlated — the same stance as the stratified
   * enum/nullRate/zipf columns. The queue is one entry per discretionary row, freed as it is consumed.
   */
  primeBalanced(faker: Faker, next: Next, poolSize: number, cap: number, slots: number, alreadyPerParent: number): void {
    this.ensure(poolSize);
    this.balancedCap = cap;
    this.balancedCursor = 0;
    const queue: (number | undefined)[] = new Array(slots);
    if (poolSize === 0 || slots === 0) {
      queue.fill(undefined);
      this.balancedQueue = queue;
      return;
    }
    const roomPerParent = cap === Infinity ? Infinity : Math.max(0, cap - alreadyPerParent);
    const placed = Math.min(slots, poolSize * roomPerParent);
    const base = Math.floor(placed / poolSize);
    const extra = placed % poolSize;
    let pos = 0;
    for (let i = 0; i < poolSize; i++) {
      const n = base + (i < extra ? 1 : 0);
      for (let k = 0; k < n; k++) queue[pos++] = i;
    }
    // Rows past capacity stay undefined; shuffling spreads them (and the
    // parents receiving an extra child) uniformly over the discretionary rows.
    if (placed > 0 && slots > 1 && !(poolSize === 1 && placed === slots)) shuffleTail(faker, next, queue);
    this.balancedQueue = queue;
  }

  /** Take the next primed balanced slot; undefined past total capacity (or when nothing was primed). */
  pickBalanced(): number | undefined {
    if (this.balancedCursor >= this.balancedQueue.length) return undefined;
    const idx = this.balancedQueue[this.balancedCursor++]!;
    if (this.balancedCursor >= this.balancedQueue.length) this.balancedQueue = []; // consumed: free the queue
    if (idx === undefined) return undefined;
    const n = this.counts[idx]! + 1;
    this.counts[idx] = n;
    if (n >= this.balancedCap) this.next[idx] = idx + 1; // full: the union-find knows, as in pick()
    return idx;
  }

  // Heap order for zipf scheduling: earliest next child first, lower parent index breaks ties.
  // Comparisons are inlined in push/pop (a zipfBefore() call per sift step was measurable).
  private zipfPush(idx: number): void {
    const heap = this.zipfHeap;
    const at = this.zipfAt;
    let i = this.zipfHeapSize++;
    heap[i] = idx;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const a = heap[i]!;
      const b = heap[parent]!;
      if (!(at[a]! < at[b]! || (at[a] === at[b] && a < b))) break;
      heap[i] = b;
      heap[parent] = a;
      i = parent;
    }
  }

  private zipfPop(): number | undefined {
    const heap = this.zipfHeap;
    const at = this.zipfAt;
    const size = this.zipfHeapSize;
    if (size === 0) return undefined;
    const top = heap[0]!;
    const last = heap[size - 1]!;
    this.zipfHeapSize = size - 1;
    if (size > 1) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        const right = left + 1;
        let smallest = i;
        if (left < size - 1) {
          const a = heap[left]!;
          const b = heap[smallest]!;
          if (at[a]! < at[b]! || (at[a] === at[b] && a < b)) smallest = left;
        }
        if (right < size - 1) {
          const a = heap[right]!;
          const b = heap[smallest]!;
          if (at[a]! < at[b]! || (at[a] === at[b] && a < b)) smallest = right;
        }
        if (smallest === i) break;
        const tmp = heap[i]!;
        heap[i] = heap[smallest]!;
        heap[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }

  /**
   * Take one slot with a true Zipf (power-law, exponent 1) fan-out: parent `i` is due a share `1/(i+1)` of the
   * children relative to parent 0, so a few early parents enrol most children and every parent, including the
   * last, can be picked. Independent draws from those shares leave the realised counts noisy enough that the
   * decay often disappears at small child counts (a tail parent outdrawing its neighbour by chance), so picks
   * are stratified instead: each parent's children are scheduled evenly in virtual time, one every `i+1` units
   * starting from a random phase, and the earliest-scheduled parent takes the next child. Realised counts then
   * track the Zipf shares within about one child, while the phase keeps the order (and the exact rounding)
   * seed-dependent. A parent at `cap` leaves the schedule, so the remaining shares renormalise smoothly rather
   * than spilling onto its neighbour. Undefined when every parent is full.
   */
  pickZipf(faker: Faker, next: Next, poolSize: number, cap: number): number | undefined {
    if (poolSize === 0) return undefined;
    this.ensureZipf(poolSize);
    // Schedule parents not seen yet: the whole pool on the first pick, then each new row of a self reference.
    // Children already taken (minPerParent) count towards a parent's share, and a late joiner starts from the
    // current virtual time instead of competing for children scheduled before it existed.
    for (; this.zipfSeen < poolSize; this.zipfSeen++) {
      const i = this.zipfSeen;
      if (this.counts[i]! >= cap) continue;
      const phase = randUnit(faker, next);
      this.zipfAt[i] = Math.max(this.zipfTime, this.counts[i]! * (i + 1)) + phase * (i + 1);
      this.zipfPush(i);
    }
    const idx = this.zipfPop();
    if (idx === undefined) return undefined;
    this.zipfTime = this.zipfAt[idx]!;
    this.counts[idx] = this.counts[idx]! + 1;
    if (this.counts[idx]! >= cap) {
      this.next[idx] = idx + 1; // full: leaves the schedule (and the union-find knows)
    } else {
      this.zipfAt[idx] = this.zipfAt[idx]! + (idx + 1);
      this.zipfPush(idx);
    }
    return idx;
  }
}

/**
 * Whether a foreign key gets the balanced uniform fan-out (primeBalanced): uniform keys (the default),
 * including unique / primaryKey keys (one-to-one is a cap of 1, or a permutation when the key itself is the
 * primary key) and deferred keys filled in fillDeferred. Excluded, keeping iid picks: zipf keys (their own
 * stratified schedule), self references (the pool is only the earlier rows and grows per row, so a queue over a
 * fixed pool does not apply), and llm keys (schema validation forbids llm + ref; the guard keeps a hand-built
 * parsed schema on the old path).
 */
function isBalancedUniform(col: Column, selfRef: boolean): boolean {
  return col.distribution !== "zipf" && !selfRef && !col.llm;
}

/**
 * Choose a parent row index for a foreign key, honouring the distribution and the per-parent cap. Returns
 * undefined when every parent is at capacity. Balanced uniform keys consume the queue primed by generateTable /
 * fillDeferred, which know the discretionary row count up front (exact null masks included); zipf and the
 * excluded iid keys (self references, llm) keep the hash-preserved fast start draw.
 */
function pickParent(faker: Faker, next: Next, plan: ColumnPlan, poolSize: number, used: ParentUsage): number | undefined {
  if (poolSize === 0) return undefined;
  if (plan.isZipf) return used.pickZipf(faker, next, poolSize, plan.cap);
  if (plan.isBalanced) return used.pickBalanced();
  const start = next && poolSize > 1 ? Math.floor(next() * poolSize) : randInt(faker, next, 0, poolSize - 1);
  return used.pick(start, poolSize, plan.cap);
}

/** How many rows in [start, rows) a stratified null mask marks null. */
function countNulls(mask: NullMask | undefined, start: number, rows: number): number {
  if (mask === undefined || mask === "none") return 0;
  if (mask === "all") return rows - start;
  let n = 0;
  for (let i = start; i < rows; i++) n += mask[i]!;
  return n;
}

export interface GenerateOptions {
  /** Overrides schema.seed. */
  seed?: number;
  /**
   * Leave `llm` columns null instead of failing, so an async pass (see
   * @mockdata/llm) can fill them. The result is not fully validated until then.
   */
  deferLlm?: boolean;
  /**
   * Already-parsed schema (from parseSchema). Skips re-parsing `input`,
   * which is then ignored. Must be the schema this run generates from.
   */
  parsed?: DataSchemaT;
  /**
   * Precomputed generation plan (from planGeneration). Skips re-planning;
   * must be the plan for `parsed` (or for `input` when `parsed` is absent).
   * generate() memoises each table's column order on the plan
   * (`plan.columnOrders`), so a later run with the same plan reuses it.
   */
  plan?: GenerationPlan;
}

/** Columns marked `llm`, in schema order. */
export function llmColumns(schema: DataSchemaT): { table: string; column: string; prompt?: string }[] {
  const out: { table: string; column: string; prompt?: string }[] = [];
  for (const [table, t] of Object.entries(schema.tables)) {
    for (const [column, col] of Object.entries(t.columns)) {
      if (col.llm) out.push({ table, column, prompt: col.llm === true ? undefined : col.llm.prompt });
    }
  }
  return out;
}

/** Deterministically generate every table, parents before children. */
export function generate(input: unknown, opts: GenerateOptions = {}): Dataset {
  const schema = opts.parsed ?? parseSchema(input);
  const seed = opts.seed ?? schema.seed ?? 1;
  const faker = new FakerClass({ locale: enFaker.rawDefinitions });
  faker.seed(seed);
  const next = fastNext(faker);

  const pending = llmColumns(schema);
  if (pending.length > 0 && !opts.deferLlm) {
    const first = pending[0]!;
    throw new GenerationError(
      `${first.table}.${first.column} uses "llm"; generate with an LLM provider (generateWithLlm in @mockdata/llm) instead of generate()`,
    );
  }

  const plan = opts.plan ?? planGeneration(schema);
  const columnOrders = plan.columnOrders ?? (plan.columnOrders = {});
  const deferred = new Set(plan.deferred);
  for (const [tname, table] of Object.entries(schema.tables)) {
    for (const [cname, col] of Object.entries(table.columns)) {
      if (col.minPerParent === undefined) continue;
      const parent = col.ref!.split(".")[0]!;
      if (deferred.has(`${tname}.${cname}`)) throw new GenerationError(`${tname}.${cname}: "minPerParent" cannot be used on a deferred foreign key`);
      const required = schema.tables[parent]!.rows * col.minPerParent;
      if (table.rows < required) throw new GenerationError(`${tname}.${cname}: minPerParent needs at least ${required} child rows`);
    }
  }
  /** "table.column" -> parent row index -> number of children so far. */
  const usage = new Map<string, ParentUsage>();

  const data: Dataset = {};
  for (const level of plan.levels) {
    for (const tname of level) data[tname] = generateTable(schema, tname, data, faker, next, deferred, usage, columnOrders);
  }
  for (const key of plan.deferred) fillDeferred(schema, key, data, faker, next, usage);
  repairDuplicateRows(schema, data);
  validate(schema, data, { skipLlm: pending.length > 0 });
  return data;
}

function usageFor(usage: Map<string, ParentUsage>, key: string): ParentUsage {
  let m = usage.get(key);
  if (!m) usage.set(key, (m = new ParentUsage()));
  return m;
}

function requiredParent(pool: Row[], parentColumn: string, count: number, rowIndex: number, col: Column, used: ParentUsage): unknown {
  const index = Math.floor(rowIndex / count);
  if (used.pick(index, pool.length, parentCap(col)) !== index) {
    throw new GenerationError(`Could not reserve the required child for parent ${index + 1}`);
  }
  return pool[index]![parentColumn];
}

/**
 * Stratified (exact-count) sampling for enum proportions and nullRate.
 *
 * Per-row iid draws make small tables' proportions noisy: 10 rows at
 * nullRate 0.1 get 0 or 3 nulls as often as 1, and a 3-way enum over 10 rows
 * is rarely near thirds. Instead the count of each outcome is fixed up front
 * (largest-remainder apportionment for enums, nearest count for nulls) and
 * the assignment to rows is shuffled with the seeded RNG, so proportions are
 * as close to the schema's as integer counts allow while row order stays
 * random and the same seed still reproduces the same dataset.
 *
 * Scope limits (columns that keep the old per-row draws):
 * - unique / primaryKey columns that are not foreign keys: exact enum counts
 *   would force duplicates, and an exact non-null count could make a tight
 *   unique column unsatisfiable where iid draws sometimes leave enough nulls.
 * - enum on a foreign key or `after` column: the value is not drawn from
 *   the enum there (the ref/after rule wins), so there is nothing to stratify.
 * - deferred foreign keys are stratified in fillDeferred instead.
 * Nullable foreign keys (including unique / primaryKey keys, self-references
 * and the discretionary rows past a minPerParent prefix) do get exact null
 * counts; the existing fallbacks still apply on top, so capacity exhaustion
 * or an empty parent pool can only add nulls, never break an invariant.
 *
 * The same up-front assignment stratifies after/within lags: each non-null
 * row of a non-unique `after` column is dealt one shuffled Latin-hypercube
 * stratum of the lag window, and the cell draws its quantile inside that
 * stratum (see generateValue). Only `after` columns are stratified this
 * way — plain date/numeric columns keep iid draws, since stratifying those
 * is what regressed diversity in an earlier experiment. Unique `after`
 * columns keep iid quantiles (a stratum would trap collision retries in one
 * slice of the window) but still pick whole days, so their endpoint day is
 * reachable too. A row whose `after` source turns out null has no window to
 * stratify over; it falls back to the plain draw and its stratum goes
 * unused, which only thins the spread, never breaks an invariant.
 */
/** In-place Fisher-Yates shuffle of arr[start..] with the seeded RNG. */
function shuffleTail<T>(faker: Faker, next: Next, arr: T[], start?: number): void;
function shuffleTail(faker: Faker, next: Next, arr: Uint8Array | Uint32Array, start?: number): void;
function shuffleTail(faker: Faker, next: Next, arr: { length: number; [index: number]: unknown }, start = 0): void {
  for (let i = arr.length - 1; i > start; i--) {
    const j = start + (next ? Math.floor(next() * (i - start + 1)) : randInt(faker, next, 0, i - start));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
}

/**
 * How many of `eligible` rows are null at `rate`: the nearest count, with an
 * exact .5 tie broken by a seeded coin flip so repeated small tables do not
 * systematically round up (5 rows at 0.1 would otherwise always get 1 null).
 */
function exactNullCount(faker: Faker, next: Next, eligible: number, rate: number): number {
  const exact = eligible * rate;
  const floor = Math.floor(exact);
  const frac = exact - floor;
  if (frac > 0.5 + 1e-9) return floor + 1;
  if (frac < 0.5 - 1e-9) return floor;
  return randUnit(faker, next) < 0.5 ? floor + 1 : floor;
}

/**
 * A shuffled mask with exactly the stratified number of nulls among rows
 * [eligibleStart, rows). Rows before eligibleStart (the required
 * minPerParent prefix) are never null. With forceFirst (self-references)
 * row 0 takes one of the nulls when there is at least one: it has no earlier
 * row to point at, so it would be null anyway and might as well count.
 */
function buildNullMask(faker: Faker, next: Next, rows: number, eligibleStart: number, rate: number, forceFirst = false): NullMask {
  const eligible = rows - eligibleStart;
  let count = exactNullCount(faker, next, eligible, rate);
  if (count <= 0) return "none";
  if (eligibleStart === 0 && count >= rows) return "all";
  const mask = new Uint8Array(rows);
  let start = eligibleStart;
  if (forceFirst && eligibleStart === 0 && rows > 0) {
    mask[0] = 1;
    count--;
    start = 1;
  }
  for (let i = 0; i < count; i++) mask[start + i] = 1;
  if (count > 0 && count < rows - start) shuffleTail(faker, next, mask, start);
  return mask;
}

/**
 * Largest-remainder apportionment of `n` rows over enum weights: each value
 * gets floor(quota), and the leftover rows go to the largest fractional
 * parts. Ties at the cutoff (equal weights on a small table) are broken by
 * a seeded shuffle so the same value does not always win the extra row.
 * Zero-weight values have quota and fraction 0 and never receive a row.
 */
function enumCounts(faker: Faker, next: Next, weights: number[], n: number): number[] {
  const total = weights.reduce((sum, w) => sum + w, 0);
  const counts = new Array<number>(weights.length);
  const fracs = new Array<number>(weights.length);
  let assigned = 0;
  for (let i = 0; i < weights.length; i++) {
    const quota = (n * weights[i]!) / total;
    counts[i] = Math.floor(quota);
    fracs[i] = quota - counts[i]!;
    assigned += counts[i]!;
  }
  const remainder = n - assigned;
  if (remainder > 0) {
    const cutoff = [...fracs].sort((a, b) => b - a)[remainder - 1]!;
    const tied: number[] = [];
    let need = remainder;
    for (let i = 0; i < weights.length; i++) {
      if (fracs[i]! > cutoff + 1e-9) {
        counts[i]!++;
        need--;
      } else if (weights[i]! > 0 && fracs[i]! >= cutoff - 1e-9) {
        tied.push(i);
      }
    }
    if (need < tied.length) shuffleTail(faker, next, tied);
    for (let i = 0; i < need; i++) counts[tied[i]!]!++;
  }
  return counts;
}

/** Decide a column's stratified null mask, enum values and/or lag strata before the row loop. */
function stratifyColumn(faker: Faker, next: Next, tname: string, plan: ColumnPlan, rows: number): void {
  const col = plan.col;
  // Unique / primaryKey foreign keys still get an exact null mask below (the
  // enum branch cannot fire for a ref column); other unique / primaryKey
  // columns keep per-row draws, as the scope note above explains.
  if (plan.isDeferred || ((col.unique || col.primaryKey) && !(col.ref && !col.llm))) return;
  if (col.enum && !col.ref && !col.after && !col.llm) {
    // Nulls and enum values are apportioned jointly into one shuffled array
    // (enum proportions apply to the non-null rows), so a nullable enum
    // costs one shuffle instead of a mask shuffle plus a values shuffle.
    // A minimum prefix cannot occur here: minPerParent is foreign-keys only.
    const nulls = col.nullable ? exactNullCount(faker, next, rows, col.nullRate ?? 0.1) : 0;
    const n = rows - nulls;
    const values: unknown[] = new Array(rows).fill(null, 0, nulls);
    let distinct = 0;
    if (n > 0) {
      const weights = col.enumWeights ?? new Array<number>(col.enum.length).fill(1);
      const counts = enumCounts(faker, next, weights, n);
      let pos = nulls;
      for (let i = 0; i < col.enum.length; i++) {
        if (counts[i]! > 0) distinct++;
        for (let k = 0; k < counts[i]!; k++) values[pos++] = col.enum[i];
      }
    }
    if (distinct > 1 || (nulls > 0 && n > 0)) shuffleTail(faker, next, values);
    plan.enumValues = values;
    return;
  }
  if (col.nullable) {
    const eligibleStart = plan.minimum ? Math.min(rows, plan.minimum.pool.length * plan.minimum.count) : 0;
    plan.nullMask = buildNullMask(faker, next, rows, eligibleStart, col.nullRate ?? 0.1, plan.refTable === tname);
  }
  // Lag strata for after/within columns (enum/ref/llm values are not drawn
  // from the lag window, so there is nothing to stratify there). Strata are
  // dealt only to rows that will actually generate a value — stratified
  // nulls are skipped, so a nullable column's lags still cover the window.
  if (plan.afterFirst === undefined || col.ref || col.enum || col.llm) return;
  let eligible = rows;
  if (plan.nullMask === "all") eligible = 0;
  else if (plan.nullMask !== undefined && plan.nullMask !== "none") {
    for (const isNull of plan.nullMask) eligible -= isNull;
  }
  if (eligible <= 1) return; // one row: an iid quantile is the same distribution
  const strata = new Uint32Array(eligible);
  for (let i = 0; i < eligible; i++) strata[i] = i;
  shuffleTail(faker, next, strata);
  const byRow = new Int32Array(rows).fill(-1);
  let nextStratum = 0;
  for (let i = 0; i < rows; i++) {
    if (plan.nullMask === undefined || !isStratifiedNull(plan.nullMask, i)) byRow[i] = strata[nextStratum++]!;
  }
  plan.lagStrata = byRow;
  plan.lagCount = eligible;
}

function generateTable(
  schema: DataSchemaT,
  tname: string,
  data: Dataset,
  faker: Faker,
  next: Next,
  deferred: Set<string>,
  usage: Map<string, ParentUsage>,
  columnOrders: Record<string, string[]>,
): Row[] {
  const table = schema.tables[tname]!;
  let order = columnOrders[tname];
  if (!order) columnOrders[tname] = order = columnOrder(schema, tname);
  const plans = order.map((cname) => {
    const plan = planColumn(schema, tname, cname, faker);
    const col = plan.col;
    if (col.type === "date" || col.type === "datetime") {
      plan.minMs = toMs(col.min, DEFAULT_MIN_DATE);
      plan.maxMs = col.max === undefined ? undefined : toMs(col.max, 0);
    }
    return plan;
  });
  const rows: Row[] = new Array<Row>(table.rows);
  const minimums = new Map<string, { pool: Row[]; column: string; count: number }>();
  for (const [cname, col] of Object.entries(table.columns)) {
    if (col.minPerParent === undefined) continue;
    const [pt, pc] = col.ref!.split(".") as [string, string];
    minimums.set(cname, { pool: data[pt]!, column: pc, count: col.minPerParent });
  }

  // Building the key and doing these lookups for every cell was a sixth of generation time.
  for (const plan of plans) {
    const key = `${tname}.${plan.name}`;
    plan.where = key;
    plan.isDeferred = deferred.has(key);
    plan.minimum = minimums.get(plan.name);
    plan.minimumEnd = plan.minimum ? plan.minimum.pool.length * plan.minimum.count : 0;
    plan.afterDeferred = plan.afterSecond !== undefined && deferred.has(`${tname}.${plan.afterFirst}`);
    if (plan.isUnique) plan.seenSet = new Set<unknown>();
    if (plan.refTable !== undefined || plan.minimum) plan.used = usageFor(usage, key);
    stratifyColumn(faker, next, tname, plan, table.rows);
    if (plan.isBalanced && !plan.isDeferred) {
      // Discretionary rows are known exactly: total rows minus the required
      // minPerParent prefix minus the stratified nulls among the rest.
      const prefix = plan.minimumEnd!;
      const slots = table.rows - prefix - countNulls(plan.nullMask, prefix, table.rows);
      const poolSize = (data[plan.refTable!] ?? []).length;
      plan.used!.primeBalanced(faker, next, poolSize, plan.cap, slots, plan.col.minPerParent ?? 0);
    }
  }

  for (let i = 0; i < table.rows; i++) {
    const row: Row = {};
    for (let p = 0; p < plans.length; p++) {
      const plan = plans[p]!;
      const minimum = plan.minimum;
      // llm cells stay `undefined` (pending) for the async fill pass; null means intentionally null.
      row[plan.name] = plan.isDeferred
        ? null
        : minimum && i < plan.minimumEnd!
        ? requiredParent(minimum.pool, minimum.column, minimum.count, i, plan.col, plan.used!)
        : plan.isLlm
        ? plan.nullMask !== undefined
          ? isStratifiedNull(plan.nullMask, i)
            ? null
            : undefined
          : plan.nullable && randUnit(faker, next) < plan.nullRate
            ? null
            : undefined
        : generateCell(tname, plan, i, row, rows, data, faker, next);
    }
    rows[i] = row;
  }
  return rows;
}

function generateCell(
  tname: string,
  plan: ColumnPlan,
  index: number,
  row: Row,
  earlier: Row[],
  data: Dataset,
  faker: Faker,
  next: Next,
): unknown {
  const col = plan.col;
  // Stratified enum value for this row, nulls included (non-unique, non-ref, non-after only).
  if (plan.enumValues) return plan.enumValues[index];
  if (plan.nullMask !== undefined) {
    if (isStratifiedNull(plan.nullMask, index)) return null;
  } else if (plan.nullable && randUnit(faker, next) < plan.nullRate) return null;

  if (plan.refTable !== undefined) {
    const pt = plan.refTable;
    // Self reference: only point at earlier rows so no cycle forms. (Rows are
    // pre-sized now, so the self pool is the filled prefix, not rows.length.)
    const pool = pt === tname ? earlier : (data[pt] ?? []);
    const poolSize = pt === tname ? index : pool.length;
    const pick = pickParent(faker, next, plan, poolSize, plan.used!);
    if (pick === undefined) {
      if (plan.nullable) return null;
      const where = plan.where ?? `${tname}.${plan.name}`;
      throw new GenerationError(
        poolSize === 0
          ? `${where}: no parent rows available in "${pt}"`
          : `${where}: all ${poolSize} parent rows in "${pt}" are at their per-parent limit of ${plan.cap}`,
      );
    }
    return pool[pick]![plan.refColumn!];
  }

  let lower: number | undefined;
  if (plan.afterFirst !== undefined) {
    if (plan.afterDeferred) {
      const where = plan.where ?? `${tname}.${plan.name}`;
      throw new GenerationError(`${where}: "after ${col.after}" reads through "${plan.afterFirst}", which is nullable and deferred to break a table cycle`);
    }
    lower = resolveAfter(plan, row, data, plan.where ?? `${tname}.${plan.name}`);
  }

  if (plan.isUnique && col.type === "integer" && !col.enum && col.min === undefined && col.max === undefined) {
    return index + 1; // sequential ids: unique by construction
  }

  if (!plan.isUnique) return generateValue(faker, next, plan, lower, index);
  const attempts = 50;
  const set = plan.seenSet ?? (plan.seenSet = new Set<unknown>());
  for (let a = 0; a < attempts; a++) {
    const v = generateValue(faker, next, plan, lower, index);
    if (!set.has(v)) {
      set.add(v);
      return v;
    }
  }
  throw new GenerationError(`${plan.where ?? `${tname}.${plan.name}`}: could not generate a unique value after ${attempts} attempts`);
}

/** Second pass: fill a foreign key that was left null to break a table cycle. */
function fillDeferred(
  schema: DataSchemaT,
  key: string,
  data: Dataset,
  faker: Faker,
  next: Next,
  usage: Map<string, ParentUsage>,
): void {
  const [tname, cname] = key.split(".") as [string, string];
  const plan = planColumn(schema, tname, cname);
  const pool = data[plan.refTable!] ?? [];
  const used = usageFor(usage, key);
  const rows = data[tname] ?? [];
  // Exact null count here too; capacity exhaustion can still add nulls below.
  const nullMask = buildNullMask(faker, next, rows.length, 0, plan.nullRate);
  if (plan.isBalanced) {
    // No minPerParent here (rejected on deferred keys), so no prefix to skip.
    used.primeBalanced(faker, next, pool.length, plan.cap, rows.length - countNulls(nullMask, 0, rows.length), 0);
  }
  for (let i = 0; i < rows.length; i++) {
    if (isStratifiedNull(nullMask, i)) continue; // stays null
    const pick = pickParent(faker, next, plan, pool.length, used);
    if (pick === undefined) continue; // parents full: nullable, so leave null
    rows[i]![cname] = pool[pick]![plan.refColumn!];
  }
}

/**
 * Duplicate-row repair by permutation.
 *
 * Small-domain tables (a few enums / booleans / foreign keys to small parents)
 * collide by birthday-paradox arithmetic: identical content rows that differ
 * only in their primary key. The repair permutes one column's existing values
 * between rows — a pairwise swap, or a 3-row rotation when every swap would
 * collide at the donor — so every column's multiset (its marginal
 * distribution, null count, per-parent child counts, enum proportions) is
 * preserved exactly, by construction. A move is accepted only when every row
 * it touches lands on a content key no other row has, so the distinct-row
 * count strictly rises; when the domain is exhausted (distinct rows already
 * at the declared domain size, or no move helps any duplicate) the remaining
 * duplicates are the floor and are left alone.
 *
 * Eligibility is deliberately strict, because a permutation breaks the joint
 * correlation between the moved column and the rest of its row for the rows
 * touched:
 * - `llm` columns never move and are excluded from the content key (their
 *   text is filled later), but the rest of their table is still repaired;
 *   tables where a unique content column already forbids duplicates are
 *   skipped;
 * - a column never moves if it is a primary key / unique (children may point
 *   at it), carries an `after` rule, is read by an `after` rule (same-row, or
 *   the parent column / foreign key of an `after: fk.col` rule in any table),
 *   is a self-reference (row order carries meaning), or is identity-like
 *   (plain/faker/pattern strings, email, uuid);
 * - the table is only scanned when its declared domains make collisions
 *   plausible (effective-domain estimate below), and effort is bounded by a
 *   candidate-evaluation budget, so large realistic tables pay nothing.
 *
 * No RNG is consumed and iteration order is fixed (schema order, then row
 * order), so output stays deterministic; same-seed output changes only where
 * a repairable duplicate existed. There is no opt-out for a schema that
 * intends duplicate rows — that would need a schema change.
 */
const MAX_DEDUPE_ROWS = 10_000;
/** Candidate moves evaluated per table before giving up (bounded effort). */
const DEDUPE_BUDGET = 60_000;
/** Representative donors considered for a 3-row rotation. */
const DEDUPE_ROTATION_DONORS = 40;

/**
 * Effective domain size of a column: 1 / P(two rows share a value), estimated
 * from the declared domain. Weighted enums and zipf foreign keys collide far
 * more often than their nominal size suggests; identity-like strings are
 * treated as huge so tables containing them are normally never scanned.
 */
function effectiveDomain(schema: DataSchemaT, col: Column): number {
  let domain: number;
  if (col.ref) {
    const parents = schema.tables[col.ref.split(".")[0]!]!.rows;
    if (col.distribution === "zipf" && parents > 1) {
      // Shares ~1/(i+1) normalised by H_n; sum of squared shares is
      // (pi^2/6) / H_n^2, so the effective domain is H_n^2 / (pi^2/6).
      const h = Math.log(parents) + 0.5772;
      domain = (h * h) / 1.6449;
    } else {
      domain = Math.max(parents, 1);
    }
  } else if (col.enum) {
    if (col.enumWeights) {
      const total = col.enumWeights.reduce((s, w) => s + w, 0);
      const collision = col.enumWeights.reduce((s, w) => s + (w / total) * (w / total), 0);
      domain = collision > 0 ? 1 / collision : col.enum.length;
    } else {
      domain = new Set(col.enum).size;
    }
  } else {
    switch (col.type) {
      case "boolean":
        domain = 2;
        break;
      case "integer":
        domain = Number(col.max ?? 1_000_000) - Number(col.min ?? 0) + 1;
        break;
      case "float":
        domain = (Number(col.max ?? 1000) - Number(col.min ?? 0)) * 100 + 1;
        break;
      case "date":
        domain = (toMs(col.max, DEFAULT_MAX_DATE) - toMs(col.min, DEFAULT_MIN_DATE)) / DAY + 1;
        break;
      case "datetime":
        domain = toMs(col.max, DEFAULT_MAX_DATE) - toMs(col.min, DEFAULT_MIN_DATE) + 1;
        break;
      case "string":
        domain = col.pattern || col.faker ? 10_000 : 1_000_000_000;
        break;
      case "email":
        domain = 10_000_000;
        break;
      case "uuid":
        domain = Infinity;
        break;
    }
  }
  if (col.nullable) {
    const r = col.nullRate ?? 0.1;
    if (r > 0 && r < 1 && Number.isFinite(domain)) domain = 1 / (r * r + ((1 - r) * (1 - r)) / domain);
    else if (r >= 1) domain = 1;
  }
  return Math.max(domain, 1);
}

/** Declared (nominal) domain size, capped: an upper bound on distinct rows. */
function declaredDomain(schema: DataSchemaT, col: Column): number {
  if (col.ref) return Math.max(schema.tables[col.ref.split(".")[0]!]!.rows, 1) + (col.nullable ? 1 : 0);
  if (col.enum) return new Set(col.enum).size + (col.nullable ? 1 : 0);
  return effectiveDomain(schema, { ...col, nullable: false }) + (col.nullable ? 1 : 0);
}

export function repairDuplicateRows(schema: DataSchemaT, data: Dataset): void {
  // Columns an `after` rule reads: moving any of them (or the foreign key
  // that reaches the parent column) could break the rule in another row.
  const protectedCols = new Set<string>();
  for (const [tname, table] of Object.entries(schema.tables)) {
    for (const col of Object.values(table.columns)) {
      if (!col.after) continue;
      const parts = col.after.split(".");
      protectedCols.add(`${tname}.${parts[0]}`);
      if (parts.length === 2) {
        const fk = table.columns[parts[0]!]!;
        protectedCols.add(`${fk.ref!.split(".")[0]}.${parts[1]}`);
      }
    }
  }
  for (const [tname, table] of Object.entries(schema.tables)) {
    repairTableDuplicates(schema, tname, table.columns, data[tname] ?? [], protectedCols);
  }
}

function repairTableDuplicates(
  schema: DataSchemaT,
  tname: string,
  columns: Record<string, Column>,
  rows: Row[],
  protectedCols: Set<string>,
): void {
  const n = rows.length;
  if (n < 3 || n > MAX_DEDUPE_ROWS) return;
  const entries = Object.entries(columns);
  const content = entries.filter(([, col]) => !col.primaryKey && !col.llm);
  if (content.length < 2 || content.some(([, col]) => col.unique)) return;

  // Only scan when collisions are plausible: expected duplicate pairs under
  // the effective domains. This keeps big realistic tables at zero cost.
  let effective = 1;
  let declared = 1;
  for (const [, col] of content) {
    effective *= effectiveDomain(schema, col);
    declared = Math.min(declared * declaredDomain(schema, col), n);
    if (effective > 4 * n * n && declared >= n) return; // expected pairs < ~0.125
  }

  const contentNames = content.map(([name]) => name);
  const movable: { name: string; at: number; distinct: number }[] = [];
  content.forEach(([name, col], at) => {
    if (col.unique || col.after || protectedCols.has(`${tname}.${name}`)) return;
    if (col.ref) {
      if (col.ref.split(".")[0] === tname) return; // self-reference: order matters
    } else if (col.pattern || col.faker || col.type === "email" || col.type === "uuid") {
      return;
    } else if (col.type === "string" && !col.enum) {
      return;
    }
    movable.push({ name, at, distinct: 0 });
  });
  if (movable.length === 0) return;

  const keyOf = (row: Row, at = -1, value?: unknown): string =>
    JSON.stringify(contentNames.map((name, i) => (i === at ? value : row[name])));
  const keys = rows.map((r) => keyOf(r));
  const counts = new Map<string, number>();
  for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
  let distinctRows = counts.size;
  if (distinctRows === n) return;

  for (const m of movable) m.distinct = new Set(rows.map((r) => r[m.name])).size;
  // A constant column cannot break a duplicate; smallest domain first is the
  // least surprising column to reshuffle.
  const movableCols = movable.filter((m) => m.distinct >= 2).sort((a, b) => a.distinct - b.distinct || a.at - b.at);
  if (movableCols.length === 0) return;

  let budget = DEDUPE_BUDGET;
  const failedKeys = new Set<string>();

  /** Apply a permutation of `name` over `indices` if every touched row lands on a fresh key. */
  const tryMove = (indices: number[], name: string, at: number, values: unknown[]): boolean => {
    if (budget-- <= 0) return false;
    const oldKeys = indices.map((i) => keys[i]!);
    const newKeys = indices.map((i, k) => keyOf(rows[i]!, at, values[k]));
    if (new Set(newKeys).size !== newKeys.length) return false;
    for (const k of newKeys) {
      const remaining = (counts.get(k) ?? 0) - oldKeys.filter((o) => o === k).length;
      if (remaining > 0) return false;
    }
    let removed = 0;
    for (const k of new Set(oldKeys)) {
      const left = counts.get(k)! - oldKeys.filter((o) => o === k).length;
      if (left === 0) {
        counts.delete(k);
        removed++;
      } else {
        counts.set(k, left);
      }
    }
    indices.forEach((i, k) => {
      rows[i]![name] = values[k];
      keys[i] = newKeys[k]!;
      counts.set(newKeys[k]!, (counts.get(newKeys[k]!) ?? 0) + 1);
    });
    distinctRows += newKeys.length - removed;
    return true;
  };

  while (distinctRows < Math.min(n, declared) && budget > 0) {
    const i = keys.findIndex((k) => counts.get(k)! > 1 && !failedKeys.has(k));
    if (i === -1) return; // every remaining duplicate is at its floor
    let repaired = false;
    // Pairwise swaps first: the smallest possible disturbance.
    for (const { name, at } of movableCols) {
      if (repaired) break;
      for (let j = 0; j < n && budget > 0; j++) {
        if (j === i || keys[j] === keys[i] || rows[j]![name] === rows[i]![name]) continue;
        if (tryMove([i, j], name, at, [rows[j]![name], rows[i]![name]])) {
          repaired = true;
          break;
        }
      }
    }
    // Then 3-row rotations, for duplicates every swap would re-collide.
    if (!repaired && budget > 0) {
      const reps: number[] = [];
      const seenKeys = new Set<string>([keys[i]!]);
      for (let j = 0; j < n && reps.length < DEDUPE_ROTATION_DONORS; j++) {
        if (j === i || seenKeys.has(keys[j]!)) continue;
        seenKeys.add(keys[j]!);
        reps.push(j);
      }
      outer: for (const { name, at } of movableCols) {
        for (const j of reps) {
          for (const k of reps) {
            if (k === j || budget <= 0) continue;
            const vi = rows[i]![name], vj = rows[j]![name], vk = rows[k]![name];
            if (vj !== vi && tryMove([i, j, k], name, at, [vj, vk, vi])) {
              repaired = true;
              break outer;
            }
            if (vk !== vi && tryMove([i, j, k], name, at, [vk, vi, vj])) {
              repaired = true;
              break outer;
            }
          }
        }
      }
    }
    if (repaired) failedKeys.clear();
    else failedKeys.add(keys[i]!);
  }
}

/**
 * The `after` lower bound for a row. Through a foreign key, the parent row is
 * found through an index built lazily on the column plan as parent rows appear
 * (a scan per lookup made `after: fk.col` quadratic, and a WeakMap + "table.column"
 * key string per lookup was itself measurable). Referenced columns are primary
 * keys or unique, so first-wins is exact. A plan serves one table generation
 * (or one validate column), so the index never outlives its dataset; the parsed
 * bound is cached per foreign-key value, since many children share a parent.
 */
function resolveAfter(plan: ColumnPlan, row: Row, data: Dataset, where: string | (() => string)): number | undefined {
  let value: unknown;
  let fkValue: unknown;
  if (plan.afterSecond === undefined) {
    value = row[plan.afterFirst!];
  } else {
    fkValue = row[plan.afterFirst!];
    if (fkValue === null || fkValue === undefined) return undefined;
    const cache = plan.afterLowerCache;
    if (cache && cache.has(fkValue)) return cache.get(fkValue);
    const byKey = plan.afterRows ?? (plan.afterRows = new Map<unknown, Row>());
    const parentRows = data[plan.afterParentTable!] ?? [];
    const keyColumn = plan.afterParentColumn!;
    for (let upTo = plan.afterUpTo ?? 0; upTo < parentRows.length; upTo++) {
      const r = parentRows[upTo]!;
      if (!byKey.has(r[keyColumn])) byKey.set(r[keyColumn], r);
      plan.afterUpTo = upTo + 1;
    }
    value = byKey.get(fkValue)?.[plan.afterSecond];
  }
  let ms: number | undefined;
  if (value !== null && value !== undefined) {
    ms = typeof value === "string" ? parseIsoDate(value) : Date.parse(String(value));
    if (Number.isNaN(ms)) throw new GenerationError(`${typeof where === "string" ? where : where()}: "after" source "${plan.col.after}" is not a date`);
  }
  if (plan.afterSecond !== undefined) (plan.afterLowerCache ?? (plan.afterLowerCache = new Map())).set(fkValue, ms);
  return ms;
}

export class ValidationError extends Error {
  /**
   * @param violations the first violations found (validate keeps at most the
   *   first 100; the message always shows the first 10).
   * @param total the true violation count, when more were found than kept.
   */
  constructor(
    public readonly violations: string[],
    total?: number,
  ) {
    super(`${total ?? violations.length} constraint violation(s):\n  ` + violations.slice(0, 10).join("\n  "));
    this.name = "ValidationError";
  }
}

/**
 * Hard post-check: generators should never violate these; if they do, fail loudly.
 *
 * Fast path (validate was ~a fifth of generate() self-time): column-constant
 * work is hoisted out of the row loop, columns where no check can fire are
 * skipped entirely, children are counted only when a cap/minPerParent reads
 * the counts, the unique set exists only for unique columns, and the loop is
 * a plain `for` with no per-row closure. Violation messages, order, and
 * counts are byte-identical to the straightforward version.
 */
export function validate(schema: DataSchemaT, data: Dataset, opts: { skipLlm?: boolean } = {}): void {
  const bad: string[] = [];
  let total = 0;
  /** Record a violation, keeping at most the first 100 (the message shows the first 10 and the true total). */
  const push = (msg: string): void => {
    total++;
    if (bad.length < 100) bad.push(msg);
  };
  for (const [tname, table] of Object.entries(schema.tables)) {
    const rows = data[tname] ?? [];
    for (const [cname, col] of Object.entries(table.columns)) {
      if (opts.skipLlm && col.llm) continue;
      const plan = planColumn(schema, tname, cname);
      const enumSet = col.enum ? new Set(col.enum) : undefined;
      const hasMin = col.min !== undefined;
      const hasMax = col.max !== undefined;
      const minNum = hasMin ? Number(col.min) : 0;
      const maxNum = hasMax ? Number(col.max) : 0;
      const pattern = col.pattern ? compilePattern(col.pattern) : undefined; // linear time, unlike a RegExp
      const cap = plan.cap;
      const countChildren = plan.refTable !== undefined && (cap !== Infinity || col.minPerParent !== undefined);
      const hasAfter = plan.afterFirst !== undefined;
      const withinMs = col.within !== undefined ? col.within * DAY : undefined;
      const valueChecks = enumSet !== undefined || hasMin || hasMax || pattern !== undefined || plan.isUnique || plan.refTable !== undefined || hasAfter;
      if (!valueChecks) {
        // Only the null check can fire (or nothing at all, when nullable).
        if (!plan.nullable) {
          for (let i = 0; i < rows.length; i++) {
            const v = rows[i]![cname];
            if (v === null || v === undefined) push(`${tname}[${i}].${cname}: null in non-nullable column`);
          }
        }
        continue;
      }
      const uniques = plan.isUnique ? new Set<unknown>() : undefined;
      const children = countChildren ? new Map<unknown, number>() : undefined;
      let parentKeys: Set<unknown> | undefined;
      if (plan.refTable !== undefined) {
        parentKeys = new Set<unknown>();
        const parentRows = data[plan.refTable] ?? [];
        const refColumn = plan.refColumn!;
        for (let i = 0; i < parentRows.length; i++) parentKeys.add(parentRows[i]![refColumn]);
      }
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        const v = row[cname];
        if (v === null || v === undefined) {
          if (!plan.nullable) push(`${tname}[${i}].${cname}: null in non-nullable column`);
          continue;
        }
        if (enumSet && !enumSet.has(v as never)) push(`${tname}[${i}].${cname}: ${String(v)} not in enum`);
        if (typeof v === "number") {
          if (hasMin && v < minNum) push(`${tname}[${i}].${cname}: ${v} < min ${col.min}`);
          if (hasMax && v > maxNum) push(`${tname}[${i}].${cname}: ${v} > max ${col.max}`);
        }
        if (pattern && !pattern.test(String(v))) push(`${tname}[${i}].${cname}: "${String(v)}" does not match /${col.pattern}/`);
        if (uniques) {
          if (uniques.has(v)) push(`${tname}[${i}].${cname}: duplicate ${String(v)}`);
          uniques.add(v);
        }
        if (children) {
          const n = (children.get(v) ?? 0) + 1;
          children.set(v, n);
          if (n === cap + 1) push(`${tname}[${i}].${cname}: more than ${cap} children for parent ${String(v)}`);
        }
        if (parentKeys && !parentKeys.has(v)) push(`${tname}[${i}].${cname}: orphan foreign key ${String(v)} -> ${col.ref}`);
        if (hasAfter) {
          const lower = resolveAfter(plan, row, data, () => `${tname}[${i}].${cname}`);
          if (lower !== undefined) {
            const vMs = typeof v === "string" ? parseIsoDate(v) : Date.parse(String(v));
            if (vMs < lower) push(`${tname}[${i}].${cname}: ${String(v)} is before ${col.after}`);
            if (withinMs !== undefined && vMs > lower + withinMs) {
              push(`${tname}[${i}].${cname}: ${String(v)} is more than ${col.within} days after ${col.after}`);
            }
          }
        }
      }
      if (col.minPerParent !== undefined && parentKeys && children) {
        for (const key of parentKeys) {
          if ((children.get(key) ?? 0) < col.minPerParent) {
            push(`${tname}.${cname}: fewer than ${col.minPerParent} children for parent ${String(key)}`);
          }
        }
      }
    }
  }
  if (total) throw new ValidationError(bad, total);
}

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

const pad2 = (n: number): string => (n < 10 ? "0" + n : "" + n);
const pad3 = (n: number): string => (n < 10 ? "00" + n : n < 100 ? "0" + n : "" + n);
const MIN_FAST_DATE = Date.UTC(1000, 0, 1);
const MAX_FAST_DATE = Date.UTC(9999, 11, 31);

/** Days since 1970-01-01 as "YYYY-MM-DD" (civil-from-days, Howard Hinnant's algorithm). */
function isoDay(days: number): string {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return yoe + era * 400 + (m <= 2 ? 1 : 0) + "-" + pad2(m) + "-" + pad2(d);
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
  return isoDay(days) + "T" + pad2(h) + ":" + pad2(mi) + ":" + pad2(sec) + "." + pad3(r) + "Z";
}

/**
 * `Date.parse` for the canonical "YYYY-MM-DD" this generator writes, without the general parser. Days 29-31 depend
 * on the month, so they (and every other shape, datetimes included) go to `Date.parse`.
 */
export function parseIsoDate(s: string): number {
  if (s.length !== 10 || s.charCodeAt(4) !== 45 || s.charCodeAt(7) !== 45) return Date.parse(s);
  const c0 = s.charCodeAt(0) - 48, c1 = s.charCodeAt(1) - 48, c2 = s.charCodeAt(2) - 48, c3 = s.charCodeAt(3) - 48;
  const c5 = s.charCodeAt(5) - 48, c6 = s.charCodeAt(6) - 48, c8 = s.charCodeAt(8) - 48, c9 = s.charCodeAt(9) - 48;
  const digit = (c: number): boolean => c >= 0 && c <= 9;
  if (!(digit(c0) && digit(c1) && digit(c2) && digit(c3) && digit(c5) && digit(c6) && digit(c8) && digit(c9))) return Date.parse(s);
  const y = c0 * 1000 + c1 * 100 + c2 * 10 + c3;
  const m = c5 * 10 + c6;
  const d = c8 * 10 + c9;
  if (y < 1000 || m < 1 || m > 12 || d < 1 || d > 28) return Date.parse(s);
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (m > 2 ? m - 3 : m + 9) + 2) / 5) + d - 1;
  return (era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468) * DAY;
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
}

type NullMask = Uint8Array | "none" | "all";

function isStratifiedNull(mask: NullMask, index: number): boolean {
  return mask === "all" || (mask !== "none" && mask[index] === 1);
}

function planColumn(schema: DataSchemaT, tname: string, cname: string, faker?: Faker): ColumnPlan {
  const col = schema.tables[tname]!.columns[cname]!;
  const plan: ColumnPlan = { col, name: cname };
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

function generateValue(faker: Faker, next: Next, plan: ColumnPlan, lowerBoundMs?: number): unknown {
  const col = plan.col;
  if (col.enum) {
    if (!col.enumWeights) return col.enum[randInt(faker, next, 0, col.enum.length - 1)]; // helpers.arrayElement's one int draw (none for a single entry)
    const total = col.enumWeights.reduce((sum, weight) => sum + weight, 0);
    let pick = randUnit(faker, next) * total;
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
      return randInt(faker, next, Number(col.min ?? 0), Number(col.max ?? 1_000_000));
    case "float":
      return randFloat2dp(faker, next, Number(col.min ?? 0), Number(col.max ?? 1000));
    case "boolean":
      return randBoolean(faker, next);
    case "uuid":
      return faker.string.uuid();
    case "email":
      return faker.internet.email().toLowerCase();
    case "date":
    case "datetime": {
      const min = Math.max(plan.minMs ?? DEFAULT_MIN_DATE, lowerBoundMs ?? -Infinity);
      const span = col.within !== undefined && lowerBoundMs !== undefined ? lowerBoundMs + col.within * DAY : undefined;
      const max = Math.min(plan.maxMs ?? (span ?? Math.max(DEFAULT_MAX_DATE, min + 365 * DAY)), span ?? Infinity);
      if (min > max) throw new GenerationError(`Empty date range [${new Date(min).toISOString()}, ${new Date(max).toISOString()}]`);
      const ms = randInt(faker, next, min, max);
      return col.type === "date" ? isoDate(ms) : isoDateTime(ms);
    }
    case "string": {
      if (col.pattern) return plan.patternGenerate ? plan.patternGenerate(faker, next) : faker.helpers.fromRegExp(col.pattern);
      if (col.faker) {
        const fn = plan.fakerFn;
        if (typeof fn !== "function") throw new GenerationError(`Unknown faker path "${col.faker}"`);
        return String((fn as () => unknown).call(plan.fakerOwner));
      }
      // faker.lorem.words(3), without its per-word copy of the ~1000-word list (and helpers.multiple's
      // Array.from): each word is one arrayElement pick, i.e. one number.int({max}) — same draws, same output.
      const words = plan.loremWords;
      if (words) {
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
  private readonly counts: number[] = [];
  /** next[i] is i while parent i has room; once full it points further along. */
  private readonly next: number[] = [];
  /**
   * Stratified Zipf state (see pickZipf): a min-heap of parent indexes keyed by `zipfAt`, the virtual time of
   * each parent's next scheduled child. `zipfSeen` parents have been scheduled; `zipfTime` is the virtual time
   * of the most recent pick, so parents joining a growing pool (self references) schedule from "now".
   */
  private readonly zipfHeap: number[] = [];
  private readonly zipfAt: number[] = [];
  private zipfSeen = 0;
  private zipfTime = 0;

  private ensure(size: number): void {
    // Growing pools (self references) add parents with room at the end.
    while (this.next.length < size) {
      this.counts.push(0);
      this.next.push(this.next.length);
    }
  }

  /** The first index >= i below `size` that still has room, or `size` if there is none. */
  private find(i: number, size: number): number {
    let root = i;
    while (root < size && this.next[root] !== root) root = this.next[root]!;
    if (root > size) root = size;
    // Path compression: everything on the way now points straight at the answer.
    let node = i;
    while (node < size && this.next[node] !== node) {
      const following = this.next[node]!;
      this.next[node] = root;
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
    this.counts[idx] = (this.counts[idx] ?? 0) + 1;
    if (this.counts[idx]! >= cap) this.next[idx] = idx + 1;
    return idx;
  }

  /** Heap order for zipf scheduling: earliest next child first, lower parent index breaks ties. */
  private zipfBefore(a: number, b: number): boolean {
    return this.zipfAt[a]! < this.zipfAt[b]! || (this.zipfAt[a] === this.zipfAt[b] && a < b);
  }

  private zipfPush(idx: number): void {
    const heap = this.zipfHeap;
    let i = heap.length;
    heap.push(idx);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.zipfBefore(heap[i]!, heap[parent]!)) break;
      const tmp = heap[i]!;
      heap[i] = heap[parent]!;
      heap[parent] = tmp;
      i = parent;
    }
  }

  private zipfPop(): number | undefined {
    const heap = this.zipfHeap;
    if (heap.length === 0) return undefined;
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        const right = left + 1;
        let smallest = i;
        if (left < heap.length && this.zipfBefore(heap[left]!, heap[smallest]!)) smallest = left;
        if (right < heap.length && this.zipfBefore(heap[right]!, heap[smallest]!)) smallest = right;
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
    this.ensure(poolSize);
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
 * Choose a parent row index for a foreign key, honouring the distribution and the per-parent cap (moving on from
 * the pick when a parent is full). Returns undefined when every parent is at capacity.
 */
function pickParent(faker: Faker, next: Next, col: Column, poolSize: number, used: ParentUsage): number | undefined {
  if (poolSize === 0) return undefined;
  if (col.distribution === "zipf") return used.pickZipf(faker, next, poolSize, parentCap(col));
  return used.pick(randInt(faker, next, 0, poolSize - 1), poolSize, parentCap(col));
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
 * - unique / primaryKey columns: exact enum counts would force duplicates,
 *   and an exact non-null count could make a tight unique column
 *   unsatisfiable where iid draws sometimes leave enough nulls.
 * - enum on a foreign key or `after` column: the value is not drawn from
 *   the enum there (the ref/after rule wins), so there is nothing to stratify.
 * - deferred foreign keys are stratified in fillDeferred instead.
 * Nullable foreign keys (including self-references and the discretionary
 * rows past a minPerParent prefix) do get exact null counts; the existing
 * fallbacks still apply on top, so capacity exhaustion or an empty parent
 * pool can only add nulls, never break an invariant.
 */
/** In-place Fisher-Yates shuffle of arr[start..] with the seeded RNG. */
function shuffleTail<T>(faker: Faker, next: Next, arr: T[], start?: number): void;
function shuffleTail(faker: Faker, next: Next, arr: Uint8Array, start?: number): void;
function shuffleTail(faker: Faker, next: Next, arr: { length: number; [index: number]: unknown }, start = 0): void {
  for (let i = arr.length - 1; i > start; i--) {
    const j = start + randInt(faker, next, 0, i - start);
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

/** Decide a column's stratified null mask and/or enum values before the row loop. */
function stratifyColumn(faker: Faker, next: Next, tname: string, plan: ColumnPlan, rows: number): void {
  const col = plan.col;
  if (plan.isDeferred || col.unique || col.primaryKey) return;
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
  const rows: Row[] = [];
  const seen = new Map<string, Set<unknown>>();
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
    plan.used = usageFor(usage, key);
    stratifyColumn(faker, next, tname, plan, table.rows);
  }

  for (let i = 0; i < table.rows; i++) {
    const row: Row = {};
    for (const plan of plans) {
      const col = plan.col;
      const minimum = plan.minimum;
      // llm cells stay `undefined` (pending) for the async fill pass; null means intentionally null.
      row[plan.name] = plan.isDeferred
        ? null
        : minimum && i < minimum.pool.length * minimum.count
        ? requiredParent(minimum.pool, minimum.column, minimum.count, i, col, plan.used!)
        : col.llm
        ? plan.nullMask !== undefined
          ? isStratifiedNull(plan.nullMask, i)
            ? null
            : undefined
          : col.nullable && randUnit(faker, next) < (col.nullRate ?? 0.1)
            ? null
            : undefined
        : generateCell(tname, plan, i, row, rows, data, faker, next, seen, plan.used!, deferred);
    }
    rows.push(row);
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
  seen: Map<string, Set<unknown>>,
  used: ParentUsage,
  deferred: Set<string>,
): unknown {
  const col = plan.col;
  const where = plan.where ?? `${tname}.${plan.name}`;
  // Stratified enum value for this row, nulls included (non-unique, non-ref, non-after only).
  if (plan.enumValues) return plan.enumValues[index];
  if (plan.nullMask !== undefined) {
    if (isStratifiedNull(plan.nullMask, index)) return null;
  } else if (col.nullable && randUnit(faker, next) < (col.nullRate ?? 0.1)) return null;

  if (col.ref) {
    const pt = plan.refTable!;
    const pc = plan.refColumn!;
    // Self reference: only point at earlier rows so no cycle forms.
    const pool = pt === tname ? earlier : (data[pt] ?? []);
    const pick = pickParent(faker, next, col, pool.length, used);
    if (pick === undefined) {
      if (col.nullable) return null;
      throw new GenerationError(
        pool.length === 0
          ? `${where}: no parent rows available in "${pt}"`
          : `${where}: all ${pool.length} parent rows in "${pt}" are at their per-parent limit of ${parentCap(col)}`,
      );
    }
    return pool[pick]![pc];
  }

  let lower: number | undefined;
  if (plan.afterFirst !== undefined) {
    if (plan.afterSecond !== undefined && deferred.has(`${tname}.${plan.afterFirst}`)) {
      throw new GenerationError(`${where}: "after ${col.after}" reads through "${plan.afterFirst}", which is nullable and deferred to break a table cycle`);
    }
    lower = resolveAfter(plan, row, data, where);
  }

  const unique = col.unique || col.primaryKey;
  if (unique && col.type === "integer" && !col.enum && col.min === undefined && col.max === undefined) {
    return index + 1; // sequential ids: unique by construction
  }

  if (!unique) return generateValue(faker, next, plan, lower);
  const attempts = 50;
  const set = seen.get(plan.name) ?? new Set<unknown>();
  seen.set(plan.name, set);
  for (let a = 0; a < attempts; a++) {
    const v = generateValue(faker, next, plan, lower);
    if (!set.has(v)) {
      set.add(v);
      return v;
    }
  }
  throw new GenerationError(`${where}: could not generate a unique value after ${attempts} attempts`);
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
  const col = schema.tables[tname]!.columns[cname]!;
  const [pt, pc] = col.ref!.split(".") as [string, string];
  const pool = data[pt] ?? [];
  const used = usageFor(usage, key);
  const rows = data[tname] ?? [];
  // Exact null count here too; capacity exhaustion can still add nulls below.
  const nullMask = buildNullMask(faker, next, rows.length, 0, col.nullRate ?? 0.1);
  rows.forEach((row, i) => {
    if (isStratifiedNull(nullMask, i)) return; // stays null
    const pick = pickParent(faker, next, col, pool.length, used);
    if (pick === undefined) return; // parents full: nullable, so leave null
    row[cname] = pool[pick]![pc];
  });
}

interface RowIndex {
  byKey: Map<unknown, Row>;
  /** How many rows of the table have been indexed so far (a table that is still being generated keeps growing). */
  upTo: number;
}
const rowIndexes = new WeakMap<Dataset, Map<string, RowIndex>>();

/**
 * The first row of `table` whose `column` equals `value`, through an index built lazily as rows appear. A scan per
 * lookup made `after: fk.col` quadratic. Referenced columns are primary keys or unique, so first-wins is exact.
 */
function lookupRow(data: Dataset, table: string, column: string, value: unknown): Row | undefined {
  let byTable = rowIndexes.get(data);
  if (!byTable) rowIndexes.set(data, (byTable = new Map()));
  const key = `${table}.${column}`;
  let index = byTable.get(key);
  if (!index) byTable.set(key, (index = { byKey: new Map(), upTo: 0 }));
  const rows = data[table] ?? [];
  for (; index.upTo < rows.length; index.upTo++) {
    const r = rows[index.upTo]!;
    if (!index.byKey.has(r[column])) index.byKey.set(r[column], r);
  }
  return index.byKey.get(value);
}

function resolveAfter(plan: ColumnPlan, row: Row, data: Dataset, where: string | (() => string)): number | undefined {
  let value: unknown;
  if (plan.afterSecond === undefined) {
    value = row[plan.afterFirst!];
  } else {
    const fkValue = row[plan.afterFirst!];
    if (fkValue === null || fkValue === undefined) return undefined;
    value = lookupRow(data, plan.afterParentTable!, plan.afterParentColumn!, fkValue)?.[plan.afterSecond];
  }
  if (value === null || value === undefined) return undefined;
  const ms = typeof value === "string" ? parseIsoDate(value) : Date.parse(String(value));
  if (Number.isNaN(ms)) throw new GenerationError(`${typeof where === "string" ? where : where()}: "after" source "${plan.col.after}" is not a date`);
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

/** Hard post-check: generators should never violate these; if they do, fail loudly. */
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
      const uniques = new Set<unknown>();
      const children = new Map<unknown, number>();
      const parentKeys = plan.refTable ? new Set((data[plan.refTable] ?? []).map((r) => r[plan.refColumn!])) : undefined;
      const enumSet = col.enum ? new Set(col.enum) : undefined;
      const pattern = col.pattern ? compilePattern(col.pattern) : undefined; // linear time, unlike a RegExp
      rows.forEach((row, i) => {
        const v = row[cname];
        const at = (): string => `${tname}[${i}].${cname}`; // only built for a violation
        if (v === null || v === undefined) {
          if (!col.nullable) push(`${at()}: null in non-nullable column`);
          return;
        }
        if (enumSet && !enumSet.has(v as never)) push(`${at()}: ${String(v)} not in enum`);
        if (typeof v === "number") {
          if (col.min !== undefined && v < Number(col.min)) push(`${at()}: ${v} < min ${col.min}`);
          if (col.max !== undefined && v > Number(col.max)) push(`${at()}: ${v} > max ${col.max}`);
        }
        if (pattern && !pattern.test(String(v))) push(`${at()}: "${String(v)}" does not match /${col.pattern}/`);
        if (col.unique || col.primaryKey) {
          if (uniques.has(v)) push(`${at()}: duplicate ${String(v)}`);
          uniques.add(v);
        }
        if (col.ref) {
          const n = (children.get(v) ?? 0) + 1;
          children.set(v, n);
          if (n > parentCap(col) && n === parentCap(col) + 1) push(`${at()}: more than ${parentCap(col)} children for parent ${String(v)}`);
        }
        if (parentKeys && !parentKeys.has(v)) push(`${at()}: orphan foreign key ${String(v)} -> ${col.ref}`);
        if (plan.afterFirst !== undefined) {
          const lower = resolveAfter(plan, row, data, at);
          if (lower !== undefined) {
            const vMs = typeof v === "string" ? parseIsoDate(v) : Date.parse(String(v));
            if (vMs < lower) push(`${at()}: ${String(v)} is before ${col.after}`);
            if (col.within !== undefined && vMs > lower + col.within * DAY) {
              push(`${at()}: ${String(v)} is more than ${col.within} days after ${col.after}`);
            }
          }
        }
      });
      if (col.minPerParent !== undefined && parentKeys) {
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

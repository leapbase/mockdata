import type { Faker } from "@faker-js/faker";

/**
 * Direct draws from faker's randomizer, replicating `faker.number.int` /
 * `float` / `datatype.boolean` exactly — same value, same number of RNG
 * draws (including the no-draw case when the range collapses to one
 * integer) — without allocating an options object and re-validating it on
 * every cell. Those calls were ~15% of generation time on the 100k-row
 * scale schema (about 14 draws per row), plus a share of GC.
 *
 * Faker's formulas (v10): `int({min, max})` is
 * `floor(next() * (floor(max) - ceil(min) + 1) + ceil(min))`, returning
 * `ceil(min)` with no draw when `ceil(min) === floor(max)`;
 * `float({min: 0, max: 1})` is `next()`; `float({fractionDigits: 2})` is
 * `int({min: min * 100, max: max * 100}) / 100`; `datatype.boolean()` is
 * `next() < 0.5`. Anything outside those shapes (an empty or NaN range,
 * which faker rejects) falls back to the faker call, preserving its error.
 *
 * `next` comes from `faker.fakerCore.randomizer`, which is not in faker's
 * public types. If a future faker moves it, `fastNext` returns undefined
 * and every helper takes the original faker path: slower, same output.
 */
export type Next = (() => number) | undefined;

export function fastNext(faker: Faker): Next {
  const randomizer = (faker as { fakerCore?: { randomizer?: { next?: unknown } } }).fakerCore?.randomizer;
  return typeof randomizer?.next === "function" ? (randomizer.next as () => number).bind(randomizer) : undefined;
}

/** `faker.number.int({ min, max })`, draw for draw. */
export function randInt(faker: Faker, next: Next, min: number, max: number): number {
  const lo = Math.ceil(min);
  const hi = Math.floor(max);
  if (lo === hi) return lo; // faker draws nothing when only one integer fits
  if (!next || !(hi > lo)) return faker.number.int({ min, max });
  return Math.floor(next() * (hi - lo + 1) + lo);
}

/** `faker.number.float({ min: 0, max: 1 })`, draw for draw. */
export function randUnit(faker: Faker, next: Next): number {
  return next ? next() : faker.number.float({ min: 0, max: 1 });
}

/** `faker.number.float({ min, max, fractionDigits: 2 })`, draw for draw. */
export function randFloat2dp(faker: Faker, next: Next, min: number, max: number): number {
  if (!(max >= min)) return faker.number.float({ min, max, fractionDigits: 2 }); // faker's error for max < min / NaN
  return randInt(faker, next, min * 100, max * 100) / 100;
}

/** `faker.datatype.boolean()`, draw for draw. */
export function randBoolean(faker: Faker, next: Next): boolean {
  return next ? next() < 0.5 : faker.datatype.boolean();
}

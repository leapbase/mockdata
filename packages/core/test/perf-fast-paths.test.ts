import { faker } from "@faker-js/faker/locale/en";
import { describe, expect, it } from "vitest";
import { generate, isoDate, isoDateTime, parseIsoDate, parseSchema, validate, ValidationError } from "../src/index.js";

/**
 * Performance round 2 fast paths must be behavior-preserving: the replicated
 * faker helpers consume exactly the same RNG draws in the same order, so a
 * single-column table matches calling faker directly on the same seed. If a
 * faker upgrade changes draw order or templates, these fail loudly (and the
 * shape guards in generate.ts should fall back instead).
 */
describe("fast faker helpers match faker draw for draw", () => {
  const cases: { label: string; column: Record<string, unknown>; call: () => string }[] = [
    { label: "person.fullName", column: { type: "string", faker: "person.fullName" }, call: () => faker.person.fullName() },
    { label: "person.firstName", column: { type: "string", faker: "person.firstName" }, call: () => faker.person.firstName() },
    { label: "person.lastName", column: { type: "string", faker: "person.lastName" }, call: () => faker.person.lastName() },
    { label: "internet.username", column: { type: "string", faker: "internet.username" }, call: () => faker.internet.username() },
    { label: "internet.email", column: { type: "string", faker: "internet.email" }, call: () => faker.internet.email() },
    { label: "email type (lowercased)", column: { type: "email" }, call: () => faker.internet.email().toLowerCase() },
    { label: "uuid type", column: { type: "uuid" }, call: () => faker.string.uuid() },
  ];

  for (const { label, column, call } of cases) {
    it(label, () => {
      for (const seed of [1, 42, 98765]) {
        const rows = 300;
        const data = generate({ seed, tables: { t: { rows, columns: { v: column } } } });
        faker.seed(seed);
        const expected = Array.from({ length: rows }, () => call());
        expect(data.t!.map((r) => r.v)).toEqual(expected);
      }
    });
  }

  it("keeps the stream aligned when fast and plain columns interleave", () => {
    const schema = {
      seed: 7,
      tables: {
        t: {
          rows: 50,
          columns: {
            name: { type: "string", faker: "person.fullName" },
            n: { type: "integer", min: 0, max: 1000 },
            email: { type: "email" },
            code: { type: "string", pattern: "[A-Z]{3}-[0-9]{4}" },
            uid: { type: "uuid" },
            when: { type: "date" },
          },
        },
      },
    };
    expect(generate(schema)).toEqual(generate(schema));
    // Prefix/suffix name templates and hyphenated last names actually occur over a larger sample.
    const names = generate({ seed: 3, tables: { t: { rows: 2000, columns: { v: { type: "string", faker: "person.fullName" } } } } }).t!.map((r) => r.v as string);
    expect(names.some((n) => n.includes("-"))).toBe(true);
    expect(names.some((n) => /^(Miss|Mrs\.|Ms\.|Mr\.|Dr\.) /.test(n))).toBe(true);
    expect(names.some((n) => / (Jr\.|Sr\.|MD|PhD|DDS|DVM|II|III|IV|V|I)$/.test(n))).toBe(true);
  });
});

describe("validate fast path keeps messages, order, and counts", () => {
  it("reports every check kind in column/row order", () => {
    const schema = parseSchema({
      tables: {
        parents: { rows: 2, columns: { id: { type: "integer", primaryKey: true }, born: { type: "date" } } },
        children: {
          rows: 3,
          columns: {
            id: { type: "integer", primaryKey: true },
            parent_id: { type: "integer", ref: "parents.id", maxPerParent: 1 },
            status: { type: "string", enum: ["a", "b"] },
            score: { type: "integer", min: 0, max: 10 },
            code: { type: "string", pattern: "[A-Z]{2}[0-9]{2}" },
            note: { type: "string", nullable: true },
            at: { type: "date", after: "parent_id.born", within: 7 },
          },
        },
      },
    });
    const data = {
      parents: [
        { id: 1, born: "2024-01-10" },
        { id: 2, born: "2024-01-01" },
      ],
      children: [
        { id: 1, parent_id: 1, status: "a", score: 5, code: "AB12", note: null, at: "2024-01-12" },
        { id: 1, parent_id: 1, status: "zzz", score: -1, code: "nope", note: "x", at: "2024-01-01" },
        { id: 3, parent_id: 2, status: "b", score: 99, code: "CD34", note: null, at: "2024-02-01" },
        { id: 4, parent_id: 99, status: "b", score: 5, code: "EF56", note: null, at: "2024-02-01" },
      ],
    };
    let caught: unknown;
    try {
      validate(schema, data);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ValidationError);
    expect((caught as ValidationError).violations).toEqual([
      "children[1].id: duplicate 1",
      "children[1].parent_id: more than 1 children for parent 1",
      "children[3].parent_id: orphan foreign key 99 -> parents.id",
      "children[1].status: zzz not in enum",
      "children[1].score: -1 < min 0",
      "children[2].score: 99 > max 10",
      'children[1].code: "nope" does not match /[A-Z]{2}[0-9]{2}/',
      "children[1].at: 2024-01-01 is before parent_id.born",
      "children[2].at: 2024-02-01 is more than 7 days after parent_id.born",
    ]);
  });

  it("still flags nulls in non-nullable plain columns and passes nullable ones", () => {
    const schema = parseSchema({
      tables: { t: { rows: 2, columns: { a: { type: "string" }, b: { type: "string", nullable: true } } } },
    });
    expect(() => validate(schema, { t: [{ a: null, b: null }, { a: "x", b: null }] })).toThrowError(
      "1 constraint violation(s):\n  t[0].a: null in non-nullable column",
    );
    expect(() => validate(schema, { t: [{ a: "x", b: null }] })).not.toThrow();
  });

  it("counts children for minPerParent even without a cap", () => {
    const schema = parseSchema({
      tables: {
        p: { rows: 2, columns: { id: { type: "integer", primaryKey: true } } },
        c: { rows: 2, columns: { id: { type: "integer", primaryKey: true }, pid: { type: "integer", ref: "p.id", minPerParent: 1 } } },
      },
    });
    expect(() =>
      validate(schema, { p: [{ id: 1 }, { id: 2 }], c: [{ id: 1, pid: 1 }, { id: 2, pid: 1 }] }),
    ).toThrowError("fewer than 1 children for parent 2");
  });
});

describe("date tables agree with Date at leap and range edges", () => {
  it("isoDate/isoDateTime/parseIsoDate round-trip sampled days in 1000..9999", () => {
    const years = [1000, 1004, 1500, 1600, 1700, 1800, 1900, 1999, 2000, 2023, 2024, 2100, 2400, 9999];
    for (const y of years) {
      for (const [m, d] of [[0, 1], [1, 28], [2, 1], [11, 31]] as const) {
        const ms = Date.UTC(y, m, d, 23, 59, 58, 987);
        expect(isoDateTime(ms)).toBe(new Date(ms).toISOString());
        expect(isoDate(ms)).toBe(new Date(ms).toISOString().slice(0, 10));
        if (d <= 28) expect(parseIsoDate(isoDate(ms))).toBe(Date.UTC(y, m, d));
      }
      // Feb 29 exists exactly in leap years.
      const feb29 = Date.UTC(y, 1, 29);
      expect(isoDate(feb29)).toBe(new Date(feb29).toISOString().slice(0, 10));
    }
    // Every day of a leap and a non-leap year.
    for (const y of [1900, 2000, 2024]) {
      for (let doy = 0; doy < 366; doy++) {
        const ms = Date.UTC(y, 0, 1) + doy * 86_400_000;
        if (new Date(ms).getUTCFullYear() !== y) break;
        expect(isoDate(ms)).toBe(new Date(ms).toISOString().slice(0, 10));
      }
    }
  });
});

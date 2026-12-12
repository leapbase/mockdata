import { describe, expect, it } from "vitest";
import { compilePattern, generate, parseSchema } from "@mockdata/core";
import { inferFromSamples } from "../src/index.js";

/** Deterministic PRNG so the generated codes are stable across runs. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rand: () => number, chars: string, n: number) =>
  Array.from({ length: n }, () => chars[Math.floor(rand() * chars.length)]).join("");

const DIGITS = "0123456789";
const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** `n` distinct values from a builder, retrying collisions like unique generation. */
function codes(n: number, build: (rand: () => number) => string, seed = 42): string[] {
  const rand = rng(seed);
  const out = new Set<string>();
  while (out.size < n) out.add(build(rand));
  return [...out];
}

const columnOf = (values: unknown[], name = "code", opts: Parameters<typeof inferFromSamples>[1] = {}) =>
  inferFromSamples({ t: values.map((v) => ({ [name]: v })) }, opts).schema.tables.t!.columns[name]!;

describe("pattern inference: exact recovery", () => {
  const cases: [string, string[], string][] = [
    ["literal prefix + digits", codes(80, (r) => `PAY${pick(r, DIGITS, 5)}`), "PAY[0-9]{5}"],
    ["letter run, separator, digit run", codes(80, (r) => `${pick(r, UPPER, 3)}-${pick(r, DIGITS, 4)}`), "[A-Z]{3}-[0-9]{4}"],
    ["prefix with separator", codes(80, (r) => `MRN-${pick(r, DIGITS, 7)}`), "MRN-[0-9]{7}"],
    ["leading literal zero", codes(60, (r) => `0${pick(r, DIGITS, 13)}`), "0[0-9]{13}"],
    ["narrow letter range", codes(120, (r) => `${pick(r, "ABC", 1)}${pick(r, DIGITS, 2)}`), "[A-C][0-9]{2}"],
    ["alphanumeric token", codes(80, (r) => pick(r, UPPER + DIGITS, 12)), "[A-Z0-9]{12}"],
    ["all digits", codes(80, (r) => pick(r, DIGITS, 10)), "[0-9]{10}"],
    ["literal year segment", codes(80, (r) => `US-2024-${pick(r, DIGITS, 6)}`), "US-2024-[0-9]{6}"],
    ["single letter prefix", codes(80, (r) => `M${pick(r, DIGITS, 9)}`), "M[0-9]{9}"],
    ["hex token", codes(60, (r) => pick(r, "0123456789abcdef", 16)), "[0-9a-f]{16}"],
    ["short department code", codes(50, (r) => `D${pick(r, DIGITS, 3)}`), "D[0-9]{3}"],
  ];
  for (const [label, values, pattern] of cases) {
    it(`recovers ${pattern} (${label}) and keeps unique`, () => {
      const col = columnOf(values);
      expect(col.pattern).toBe(pattern);
      expect(col.unique).toBe(true);
      const compiled = compilePattern(pattern);
      expect(values.every((v) => compiled.test(v))).toBe(true);
    });
  }

  it("recovers a variable-length run as {min,max}", () => {
    const rand = rng(7);
    const values = codes(90, (r) => `${pick(r, UPPER, 2 + Math.floor(rand() * 3))}-${pick(r, DIGITS, 3)}`, 7);
    expect(columnOf(values).pattern).toBe("[A-Z]{2,4}-[0-9]{3}");
  });

  it("recovers a non-unique pattern column without claiming unique", () => {
    const distinct = codes(150, (r) => `LOT${pick(r, DIGITS, 6)}`, 11);
    const values = [...distinct, ...distinct.slice(0, 50)];
    const col = columnOf(values, "lot_no");
    expect(col.pattern).toBe("LOT[0-9]{6}");
    expect(col.unique).toBeUndefined();
  });

  it("regenerates values that match the inferred pattern", () => {
    const values = codes(80, (r) => `${pick(r, UPPER, 3)}-${pick(r, DIGITS, 4)}`);
    const { schema } = inferFromSamples({ t: values.map((code) => ({ code })) });
    const data = generate(parseSchema(schema));
    const compiled = compilePattern("[A-Z]{3}-[0-9]{4}");
    expect(data.t!.every((row) => compiled.test(String(row.code)))).toBe(true);
    expect(new Set(data.t!.map((r) => r.code)).size).toBe(data.t!.length);
  });

  it("reads leading-zero CSV codes as string patterns, not floats", () => {
    const values = codes(60, (r) => `0${pick(r, DIGITS, 13)}`);
    const col = columnOf(values, "gtin", { textual: true });
    expect(col).toMatchObject({ type: "string", pattern: "0[0-9]{13}", unique: true });
  });
});

describe("pattern inference: precedence and guards", () => {
  it("keeps a small enum as an enum, not a pattern", () => {
    const values = Array.from({ length: 120 }, (_, i) => ["E11.9", "I10", "J45.909", "N39.0", "M54.5", "F32.9"][i % 6]!);
    const col = columnOf(values, "icd10");
    expect(col.enum).toHaveLength(6);
    expect(col.pattern).toBeUndefined();
  });

  it("rejects a wide enum: code-like values repeating from a small set", () => {
    const set = codes(20, (r) => `${pick(r, UPPER, 1)}${pick(r, DIGITS, 2)}.${pick(r, DIGITS, 1)}`, 3);
    const values = Array.from({ length: 240 }, (_, i) => set[i % set.length]!);
    expect(columnOf(values, "diagnosis").pattern).toBeUndefined();
  });

  it("rejects state-code-like values drawn from a code list", () => {
    const states = ["CA", "NY", "TX", "FL", "WA", "OR", "IL", "OH", "GA", "NC", "MI", "NJ", "VA", "AZ", "MA", "TN", "IN", "MO", "MD", "WI", "CO", "MN", "SC", "AL", "LA", "KY", "OK", "CT", "UT", "IA"];
    const values = Array.from({ length: 240 }, (_, i) => states[(i * 7) % states.length]!);
    expect(columnOf(values, "region").pattern).toBeUndefined();
  });

  it("does not turn free text into a pattern", () => {
    const names = codes(60, (r) => `${pick(r, UPPER, 1)}${pick(r, "abcdefghijklmnopqrstuvwxyz", 3 + Math.floor(r() * 5))} ${pick(r, UPPER, 1)}${pick(r, "abcdefghijklmnopqrstuvwxyz", 4)}`, 5);
    expect(columnOf(names, "label").pattern).toBeUndefined();
    const cities = ["Springfield", "Riverton", "Lakeside", "Fairview", "Greenville", "Madison", "Salem", "Clinton", "Georgetown", "Arlington", "Ashland", "Burlington", "Manchester", "Milton", "Auburn", "Dayton", "Lexington", "Riverside", "Oakdale", "Centerville"];
    const cityValues = Array.from({ length: 120 }, (_, i) => cities[i % cities.length]!);
    expect(columnOf(cityValues, "town").pattern).toBeUndefined();
  });

  it("rejects same-length words", () => {
    const words = ["apple", "brave", "crane", "delta", "eagle", "flame", "grape", "house", "ivory", "jolly", "karma", "lemon", "mango", "noble", "ocean", "piano", "queen", "river", "solar", "tiger", "umbra", "vivid", "waltz", "xenon", "yield", "zebra", "amber", "birch", "cedar", "daisy", "ember", "frost", "glade", "haven", "inlet", "jewel", "koala", "lunar", "maple", "north"];
    const values = Array.from({ length: 120 }, (_, i) => words[i % words.length]!);
    expect(columnOf(values, "word").pattern).toBeUndefined();
    const distinctWords = columnOf(words, "word");
    expect(distinctWords.pattern).toBeUndefined();
  });

  it("does not copy a lowercase free-text prefix (nick-1, nick-2, ...)", () => {
    const values = Array.from({ length: 39 }, (_, i) => `nick-${i + 1}`);
    const { schema } = inferFromSamples({ people: values.map((nickname) => ({ nickname })) });
    expect(schema.tables.people!.columns.nickname!.pattern).toBeUndefined();
    expect(JSON.stringify(schema)).not.toContain("nick-");
  });

  it("lets a faker name hint win over the observed shape", () => {
    const zips = codes(60, (r) => pick(r, DIGITS, 5));
    const col = columnOf(zips, "zip", { textual: true });
    expect(col.faker).toBe("location.zipCode");
    expect(col.pattern).toBeUndefined();
    const phones = codes(60, (r) => `${pick(r, DIGITS, 3)}-${pick(r, DIGITS, 3)}-${pick(r, DIGITS, 4)}`);
    const phone = columnOf(phones, "phone");
    expect(phone.faker).toBe("phone.number");
    expect(phone.pattern).toBeUndefined();
  });

  it("needs a minimum sample before claiming a pattern", () => {
    const values = codes(5, (r) => `PAY${pick(r, DIGITS, 5)}`);
    expect(columnOf(values).pattern).toBeUndefined();
  });

  it("keeps the pattern on the defining table, not on copies of its values", () => {
    const subjects = codes(60, (r) => `ABC101-${pick(r, DIGITS, 7)}`);
    const { schema, warnings } = inferFromSamples({
      DM: subjects.map((USUBJID) => ({ USUBJID })),
      EX: subjects.map((USUBJID) => ({ USUBJID })), // one-to-one copy
      AE: Array.from({ length: 180 }, (_, i) => ({ USUBJID: subjects[i % subjects.length]! })), // repeating copy
    });
    expect(schema.tables.DM!.columns.USUBJID!.pattern).toBe("ABC101-[0-9]{7}");
    expect(schema.tables.EX!.columns.USUBJID!.pattern).toBeUndefined();
    expect(schema.tables.AE!.columns.USUBJID!.pattern).toBeUndefined();
    expect(warnings.some((w) => w.includes("EX.USUBJID"))).toBe(true);
  });

  it("keeps independent pattern columns with the same name in different tables", () => {
    const a = codes(40, (r) => pick(r, DIGITS, 13), 21);
    const b = codes(40, (r) => pick(r, DIGITS, 13), 22);
    const { schema } = inferFromSamples({
      manufacturers: a.map((gln) => ({ gln })),
      pharmacies: b.map((gln) => ({ gln })),
    });
    expect(schema.tables.manufacturers!.columns.gln!.pattern).toBe("[0-9]{13}");
    expect(schema.tables.pharmacies!.columns.gln!.pattern).toBe("[0-9]{13}");
  });

  it("drops unique when the pattern space cannot fill the rows", () => {
    const all: string[] = [];
    for (const letter of "ABC") for (let i = 0; i < 100; i++) all.push(`${letter}${String(i).padStart(2, "0")}`);
    const { schema, warnings } = inferFromSamples({ t: all.slice(0, 290).map((spot) => ({ spot })) });
    const col = schema.tables.t!.columns.spot!;
    expect(col.pattern).toBe("[A-C][0-9]{2}");
    expect(col.unique).toBeUndefined();
    expect(warnings.some((w) => w.includes("dropped \"unique\""))).toBe(true);
    expect(() => generate(parseSchema(schema))).not.toThrow();
  });
});

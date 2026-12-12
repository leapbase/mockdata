import { describe, expect, it } from "vitest";
import { generate, parseSchema } from "@mockdata/core";
import { inferFromSampleFiles, inferFromSamples, parseCsv, parseSample } from "../src/index.js";

describe("parseCsv", () => {
  it("handles quotes, escaped quotes, CRLF, embedded newlines and a BOM", () => {
    const csv = '﻿a,b,c\r\n1,"hello, world","say ""hi"""\r\n2,"line1\nline2",\r\n';
    expect(parseCsv(csv)).toEqual([["a", "b", "c"], ["1", "hello, world", 'say "hi"'], ["2", "line1\nline2", ""]]);
  });
  it("rejects an unterminated quote", () => {
    expect(() => parseCsv('a\n"oops')).toThrow(/unterminated/);
  });
  it("keeps trailing commas, empty lines and quoted trailing text as the old parser did", () => {
    expect(parseCsv('a,b\n1,\n\n"","x"y\n')).toEqual([["a", "b"], ["1", ""], ["", "xy"]]);
    expect(parseCsv("")).toEqual([]);
    expect(parseCsv("\n\n")).toEqual([]);
    expect(parseCsv(",")).toEqual([["", ""]]);
  });
  it("parses a large quoted CSV without changing values", () => {
    const body = Array.from({ length: 20000 }, (_, i) => `${i},"v, ${i}"`).join("\n");
    const rows = parseCsv(`id,note\n${body}\n`);
    expect(rows).toHaveLength(20001);
    expect(rows[10000]).toEqual(["9999", "v, 9999"]);
    expect(rows[20000]).toEqual(["19999", "v, 19999"]);
  });
});

describe("parseSample", () => {
  it("reads csv, ndjson, json arrays and json objects of arrays", () => {
    expect(parseSample("id,name\n1,a\n", "people.csv").people).toEqual([{ id: "1", name: "a" }]);
    expect(parseSample('{"id":1}\n{"id":2}\n', "t.ndjson").t).toHaveLength(2);
    expect(parseSample('[{"id":1}]', "t.json").t).toEqual([{ id: 1 }]);
    expect(Object.keys(parseSample('{"users":[{"id":1}],"orders":[{"id":2}]}', "db.json"))).toEqual(["users", "orders"]);
    expect(() => parseSample("[1,2]", "t.json")).toThrow(/array of objects/);
  });
});

const days = (n: number) => new Date(Date.UTC(2024, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);

describe("inferFromSamples: single table", () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    id: String(i + 1),
    email: `user${i}@example.com`,
    age: String(20 + (i % 30)),
    score: (i * 1.5).toFixed(1),
    active: i % 2 ? "true" : "false",
    joined: days(i),
    status: ["new", "paid", "shipped", "returned"][i % 4],
    nickname: i % 4 === 0 ? "" : `nick-${i}`,
    full_name: `Person Number ${i}`,
  }));

  it("infers types, ranges, nulls, enums, keys and faker hints from CSV-like text", () => {
    const { schema } = inferFromSamples({ people: rows }, { textual: true });
    const c = schema.tables.people!.columns;
    expect(schema.tables.people!.rows).toBe(40);
    expect(c.id).toEqual({ type: "integer", primaryKey: true });
    expect(c.email).toMatchObject({ type: "email", unique: true });
    expect(c.age).toMatchObject({ type: "integer", min: 20, max: 49 });
    expect(c.score).toMatchObject({ type: "float", min: 0, max: 58.5 });
    expect(c.active).toMatchObject({ type: "boolean" });
    expect(c.joined).toMatchObject({ type: "date", min: "2024-01-01", max: days(39) });
    expect(c.status).toMatchObject({ type: "string", enum: ["new", "paid", "returned", "shipped"] });
    expect(c.nickname).toMatchObject({ nullable: true, nullRate: 0.25 });
    expect(c.full_name).toMatchObject({ type: "string", faker: "person.fullName" });
  });

  it("does not copy free-text values, and can turn enums off", () => {
    const { schema } = inferFromSamples({ people: rows }, { textual: true });
    expect(JSON.stringify(schema)).not.toContain("Person Number");
    expect(JSON.stringify(schema)).not.toContain("nick-");
    const off = inferFromSamples({ people: rows }, { textual: true, enums: false }).schema.tables.people!.columns.status!;
    expect(off.enum).toBeUndefined();
  });

  it("keeps JSON strings as strings but reads JSON numbers as numbers", () => {
    const { schema } = inferFromSamples({ t: [{ code: "007", n: 5 }, { code: "042", n: 6.5 }] }, { textual: false });
    expect(schema.tables.t!.columns.code!.type).toBe("string");
    expect(schema.tables.t!.columns.n).toMatchObject({ type: "float", min: 5, max: 6.5 });
  });

  it("respects a rows override", () => {
    expect(inferFromSamples({ t: [{ a: 1 }] }, { rows: 500 }).schema.tables.t!.rows).toBe(500);
  });

  it("infers min/max for a numeric column larger than the spread argument limit", () => {
    // Math.min(...nums) throws RangeError past ~10^5 elements; the loop must not.
    const rows = Array.from({ length: 200_000 }, (_, i) => ({ n: i }));
    const { schema } = inferFromSamples({ t: rows });
    // A contiguous sequence is inferred unique, with max widened past the
    // sample extreme so unique regeneration is not a coupon-collector trap.
    expect(schema.tables.t!.columns.n).toMatchObject({ type: "integer", min: 0, max: 399_999, unique: true });
  });
});

describe("inferFromSamples: relationships and rules", () => {
  const customers = Array.from({ length: 30 }, (_, i) => ({ id: String(i + 1), signup: days(i * 3) }));
  // Skewed: most orders belong to the first few customers. Each order is placed after signup and shipped after being placed.
  const orders = Array.from({ length: 120 }, (_, i) => {
    const cust = i < 80 ? (i % 4) + 1 : (i % 30) + 1;
    const placed = 100 + i;
    return { id: String(i + 1), customer_id: String(cust), placed_at: days(placed), shipped_at: days(placed + 1 + (i % 5)) };
  });
  const result = inferFromSamples({ customers, orders }, { textual: true });
  const o = result.schema.tables.orders!.columns;

  it("finds the foreign key by name and the skew of its children", () => {
    expect(o.customer_id).toMatchObject({ type: "integer", ref: "customers.id", distribution: "zipf" });
    expect(o.customer_id!.min).toBeUndefined();
  });

  it("infers date ordering that holds in every row, within the table and through the foreign key", () => {
    expect(o.shipped_at).toMatchObject({ after: "placed_at" });
    expect(o.shipped_at!.max).toBeUndefined();
    expect(o.placed_at).toMatchObject({ after: "customer_id.signup" });
    expect(result.warnings.some((w) => w.includes('orders.shipped_at: inferred "after placed_at"'))).toBe(true);
  });

  it("does not invent rules with too few rows or when ordering is violated", () => {
    const few = inferFromSamples({ t: [{ a: days(1), b: days(0) }, { a: days(3), b: days(2) }] }).schema.tables.t!.columns;
    expect(few.a!.after).toBeUndefined();
    const mixed = Array.from({ length: 40 }, (_, i) => ({ a: days(i), b: days(i % 2 ? i - 1 : i + 1) }));
    expect(inferFromSamples({ t: mixed }).schema.tables.t!.columns.a!.after).toBeUndefined();
  });

  it("detects one-to-one foreign keys and warns when the parent sample is partial", () => {
    const users = Array.from({ length: 10 }, (_, i) => ({ id: i + 1 }));
    const profiles = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, user_id: i + 1 }));
    expect(inferFromSamples({ users, profiles }).schema.tables.profiles!.columns.user_id).toMatchObject({ ref: "users.id", unique: true });
    const orphaned = inferFromSamples({ users: users.slice(0, 3), profiles }).warnings;
    expect(orphaned.some((w) => w.includes("not present in users.id"))).toBe(true);
  });

  it("round trip: a schema inferred from generated data can generate data again", () => {
    const original = {
      seed: 5,
      tables: {
        customers: { rows: 40, columns: { id: { type: "integer", primaryKey: true }, name: { type: "string", faker: "person.fullName" }, signup_date: { type: "date", min: "2023-01-01", max: "2023-12-31" } } },
        orders: {
          rows: 150,
          columns: {
            id: { type: "integer", primaryKey: true },
            customer_id: { type: "integer", ref: "customers.id", distribution: "zipf" },
            placed_at: { type: "date", after: "customer_id.signup_date" },
            status: { type: "string", enum: ["new", "paid", "shipped"] },
            total: { type: "float", min: 5, max: 500 },
          },
        },
      },
    };
    const data = generate(original);
    const inferred = inferFromSamples(data as never).schema;
    expect(() => parseSchema(inferred)).not.toThrow();
    expect(inferred.tables.orders!.columns.customer_id).toMatchObject({ ref: "customers.id" });
    expect(inferred.tables.orders!.columns.placed_at).toMatchObject({ after: "customer_id.signup_date" });
    const again = generate(inferred);
    expect(again.orders).toHaveLength(150);
    expect(new Set(again.orders!.map((r) => r.status))).toEqual(new Set(["new", "paid", "shipped"]));
  });
});

describe("inferFromSamples: conservative unique, within and per-parent caps", () => {
  it("does not claim unique on all-distinct names, companies or phones, but keeps code-shaped uniques", () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({
      id: i + 1,
      name: `Person${i} Surname${i}`,
      company_name: `Company ${i} Ltd`,
      phone: `555-01${String(i).padStart(2, "0")}`,
      badge: `EMP-${10000 + i}`,
      first_name: `Name${"abcdefghij"[i % 10]}${"klmnopqrst"[Math.floor(i / 10)]}`,
    }));
    const c = inferFromSamples({ employees: rows }).schema.tables.employees!.columns;
    expect(c.name!.unique).toBeUndefined();
    expect(c.company_name!.unique).toBeUndefined();
    expect(c.phone!.unique).toBeUndefined();
    expect(c.first_name!.unique).toBeUndefined();
    expect(c.badge).toMatchObject({ unique: true });
  });

  it("claims integer unique only with identifier naming or birthday evidence, and widens tight ranges", () => {
    const rows = Array.from({ length: 40 }, (_, i) => ({
      amount: i * 7919 + 13, // huge span: all-distinct by chance
      badge_no: 100000 + i * 7919, // identifier-named
      measurement_id: i + 1, // contiguous sequence
    }));
    const { schema } = inferFromSamples({ readings: rows });
    const c = schema.tables.readings!.columns;
    expect(c.amount!.unique).toBeUndefined();
    expect(c.badge_no).toMatchObject({ unique: true });
    // Combine note: node A's PK detection promotes a contiguous all-distinct
    // *_id that no other table claims to primaryKey (stronger than unique,
    // min/max dropped as keys generate 1..rows), superseding the unique +
    // widened-range expectation this test had on node D alone.
    expect(c.measurement_id).toMatchObject({ primaryKey: true });
    // The inferred schema actually regenerates distinct ids.
    const again = generate(schema);
    expect(new Set(again.readings!.map((r) => r.measurement_id)).size).toBe(40);
  });

  it("claims one-to-one FK unique only at high parent coverage", () => {
    const users = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
    const sparse = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, user_id: i + 1 }));
    expect(inferFromSamples({ users, profiles: sparse }).schema.tables.profiles!.columns.user_id!.unique).toBeUndefined();
    const dense = Array.from({ length: 90 }, (_, i) => ({ id: i + 1, user_id: i + 1 }));
    expect(inferFromSamples({ users, profiles: dense }).schema.tables.profiles!.columns.user_id).toMatchObject({ ref: "users.id", unique: true });
  });

  it("infers maxPerParent from a tight fan-out, but not from a zipf fan-out", () => {
    const parents = Array.from({ length: 40 }, (_, i) => ({ id: i + 1 }));
    // Every parent has 2 or 3 children: pile-up far below iid spread.
    const tight = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, parent_id: (i % 40) + 1 }));
    const col = inferFromSamples({ parents, children: tight }).schema.tables.children!.columns.parent_id!;
    expect(col).toMatchObject({ ref: "parents.id" });
    expect(Number(col.maxPerParent)).toBeGreaterThanOrEqual(4);
    expect(col.minPerParent).toBeUndefined(); // tight fan-out alone does not prove a minimum
    // Zipf: a few parents dominate, no cap evidence.
    const skewed = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, parent_id: i < 70 ? (i % 3) + 1 : (i % 40) + 1 }));
    const zipfCol = inferFromSamples({ parents, children: skewed }).schema.tables.children!.columns.parent_id!;
    expect(zipfCol.maxPerParent).toBeUndefined();
  });

  it("infers minPerParent only when every parent clears k with pile-up and spread above", () => {
    const parents = Array.from({ length: 40 }, (_, i) => ({ id: i + 1 }));
    const children: { id: number; parent_id: number }[] = [];
    for (let p = 1; p <= 40; p++) for (let k = 0; k < 2; k++) children.push({ id: children.length + 1, parent_id: p });
    for (let p = 1; p <= 10; p++) for (let k = 0; k < 4; k++) children.push({ id: children.length + 1, parent_id: p });
    const col = inferFromSamples({ parents, children }).schema.tables.children!.columns.parent_id!;
    expect(col).toMatchObject({ ref: "parents.id", minPerParent: 2 });
    expect(() => generate(inferFromSamples({ parents, children }).schema)).not.toThrow();
  });

  it("infers within from lags that fill [0, bound] uniformly, and regenerates inside it", () => {
    const rows = Array.from({ length: 120 }, (_, i) => {
      const start = i * 3;
      return { id: i + 1, started_on: days(start), ended_on: days(start + ((i * 37) % 31)) };
    });
    const { schema } = inferFromSamples({ jobs: rows });
    const c = schema.tables.jobs!.columns;
    expect(c.ended_on).toMatchObject({ after: "started_on", within: 30 });
    expect(() => generate(schema)).not.toThrow();
  });

  it("does not infer within when lags are skewed far below their max", () => {
    const rows = Array.from({ length: 120 }, (_, i) => {
      const start = i * 3;
      const lag = i < 108 ? i % 15 : 300 + (i % 60);
      return { id: i + 1, started_on: days(start), ended_on: days(start + lag) };
    });
    const c = inferFromSamples({ jobs: rows }).schema.tables.jobs!.columns;
    expect(c.ended_on).toMatchObject({ after: "started_on" });
    expect(c.ended_on!.within).toBeUndefined();
  });
});

describe("inferFromSampleFiles", () => {
  it("links several files into one schema", () => {
    const { schema } = inferFromSampleFiles([
      { name: "customers.csv", text: "id,name\n1,Ann\n2,Bo\n3,Cy\n" },
      { name: "orders.csv", text: "id,customer_id,total\n1,1,9.5\n2,1,3\n3,2,7\n" },
    ]);
    expect(schema.tables.orders!.columns.customer_id).toMatchObject({ ref: "customers.id" });
    expect(schema.tables.orders!.columns.total).toMatchObject({ type: "float" });
  });
});

describe("inferFromSamples: numeric/boolean enums and enumWeights", () => {
  // Rows for one column from [value, count] pairs, interleaved so order carries no signal.
  const rowsOf = (name: string, pairs: [unknown, number][]) => {
    const bag = pairs.flatMap(([v, c]) => Array.from({ length: c }, () => v));
    return bag.map((v, i) => ({ [name]: bag[(i * 37) % bag.length] }));
  };
  const colOf = (name: string, pairs: [unknown, number][], opts?: object) =>
    inferFromSamples({ t: rowsOf(name, pairs) }, opts).schema.tables.t!.columns[name]!;

  it("infers sparse numeric code sets as enums, most frequent first", () => {
    expect(colOf("gender_concept_id", [[8507, 30], [8532, 30]]).enum).toEqual([8507, 8532]);
    expect(colOf("race_concept_id", [[8527, 40], [8516, 10], [8515, 10], [8657, 10], [0, 10]]).enum)
      .toEqual([8527, 0, 8515, 8516, 8657]);
    expect(colOf("planned_months", [[6, 15], [12, 15], [24, 15], [36, 15]]).enum).toEqual([6, 12, 24, 36]);
    expect(colOf("timepoint_months", [[0, 10], [3, 10], [6, 10], [9, 10], [12, 10], [18, 10], [24, 10]]).enum)
      .toEqual([0, 3, 6, 9, 12, 18, 24]);
    expect(colOf("dose", [[10, 30], [20, 30]]).enum).toEqual([10, 20]);
    expect(colOf("dose_mg", [[0.5, 20], [1, 20], [1.5, 20]])).toMatchObject({ type: "float", enum: [0.5, 1, 1.5] });
  });

  it("infers contiguous large-magnitude codes, but not a year range", () => {
    expect(colOf("visit_concept_id", [[9201, 20], [9202, 20], [9203, 20]]).enum).toEqual([9201, 9202, 9203]);
    expect(colOf("ethnicity_concept_id", [[38003563, 30], [38003564, 30]]).enum).toEqual([38003563, 38003564]);
    expect(colOf("year", [[2023, 30], [2024, 30]]).enum).toBeUndefined();
  });

  it("does not turn uniform small-range integers into enums", () => {
    for (const [name, pairs] of [
      ["rating", [[1, 60], [2, 60], [3, 60], [4, 60], [5, 60]]],
      ["severity", [[1, 40], [2, 40], [3, 40], [4, 40], [5, 40]]],
      ["delta", [[-3, 30], [-2, 30], [-1, 30], [0, 30], [1, 30], [2, 30], [3, 30]]],
      ["quantity", [[0, 75], [1, 75], [2, 75], [3, 75]]],
      ["units", Array.from({ length: 10 }, (_, i) => [i + 1, 30] as [unknown, number])],
      ["ratio", [[0.11, 40], [0.12, 40], [0.13, 40]]],
    ] as [string, [unknown, number][]][]) {
      const c = colOf(name, pairs);
      expect(c.enum, name).toBeUndefined();
      expect(c.min, name).toBeDefined();
      expect(c.max, name).toBeDefined();
    }
  });

  it("infers a contiguous set as a weighted enum when frequencies are skewed", () => {
    const c = colOf("dose_level", [[1, 70], [2, 15], [3, 15]]);
    expect(c.enum).toEqual([1, 2, 3]);
    expect(c.enumWeights).toEqual([0.6893, 0.1553, 0.1553]);
  });

  it("recovers constant columns as one-value enums", () => {
    expect(colOf("measurement_concept_id", [[3004410, 60]]).enum).toEqual([3004410]);
    expect(colOf("unit_source_value", [["%", 60]]).enum).toEqual(["%"]);
    expect(colOf("flag", [[true, 60]]).enum).toEqual([true]);
    // ...but a constant small id is one parent referenced by every child.
    expect(colOf("customer_id", [[1, 60]]).enum).toBeUndefined();
  });

  it("only enums a boolean when the split is not a fair coin", () => {
    expect(colOf("flag", [[true, 50], [false, 50]])).toEqual({ type: "boolean" });
    expect(colOf("flag", [[true, 60], [false, 40]]).enum).toBeUndefined();
    const skewed = colOf("flag", [[true, 90], [false, 10]]);
    expect(skewed.enum).toEqual([true, false]);
    expect(skewed.enumWeights).toEqual([0.8922, 0.1078]);
  });

  it("emits enumWeights only when clearly non-uniform, aligned with enum order", () => {
    const weighted = colOf("status", [["paid", 60], ["new", 20], ["shipped", 20]]);
    expect(weighted.enum).toEqual(["paid", "new", "shipped"]);
    expect(weighted.enumWeights).toEqual([0.5922, 0.2039, 0.2039]);
    const uniform = colOf("status", [["paid", 34], ["new", 33], ["shipped", 33]]);
    expect(uniform.enum).toBeDefined();
    expect(uniform.enumWeights).toBeUndefined();
    const numeric = colOf("concept_id", [[8507, 90], [8532, 10]]);
    expect(numeric.enum).toEqual([8507, 8532]);
    expect(numeric.enumWeights).toEqual([0.8922, 0.1078]);
  });

  it("does not enum a skewed id-like column, and drops the enum when a ref is found", () => {
    // Zipf fan-out over small ids, no parent table in the sample.
    expect(colOf("customer_id", [[1, 90], [2, 45], [3, 25], [4, 15], [5, 10], [6, 5], [7, 5], [8, 5]]).enum).toBeUndefined();
    // Sparse ids that look like codes until the parent table explains them.
    const schema = inferFromSamples({
      plans: [{ id: 10 }, { id: 20 }, { id: 30 }],
      subs: rowsOf("plan_id", [[10, 20], [20, 20], [30, 20]]),
    }).schema;
    expect(schema.tables.subs!.columns.plan_id).toMatchObject({ ref: "plans.id" });
    expect(schema.tables.subs!.columns.plan_id!.enum).toBeUndefined();
  });

  it("respects enums: false for numeric columns, and regenerates from a numeric enum", () => {
    expect(colOf("gender_concept_id", [[8507, 30], [8532, 30]], { enums: false }).enum).toBeUndefined();
    const { schema } = inferFromSamples({ t: rowsOf("planned_months", [[6, 40], [12, 10], [24, 10]]) });
    expect(() => parseSchema(schema)).not.toThrow();
    const again = generate(schema);
    expect(new Set(again.t!.map((r) => r.planned_months))).toEqual(new Set([6, 12, 24]));
  });
});

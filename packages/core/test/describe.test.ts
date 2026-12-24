import { describe, expect, it } from "vitest";
import { columnRules, describeSchema, generate, parseSchema, sampleSchema } from "../src/index.js";

const schema = parseSchema({
  seed: 7,
  tables: {
    customers: { rows: 10, columns: { id: { type: "integer", primaryKey: true }, tier: { type: "string", enum: ["a", "b"], enumWeights: [3, 1] } } },
    orders: {
      rows: 30,
      columns: {
        id: { type: "integer", primaryKey: true },
        customer_id: { type: "integer", ref: "customers.id", distribution: "zipf", maxPerParent: 9 },
        placed: { type: "date", min: "2024-01-01", max: "2024-12-31" },
        shipped: { type: "date", after: "placed", within: 10, nullable: true, nullRate: 0.25 },
        note: { type: "string", llm: true },
      },
    },
  },
});

describe("describeSchema", () => {
  it("lists tables and columns in schema order with their rules in plain words", () => {
    const d = describeSchema(schema);
    expect(d.map((t) => [t.name, t.rows])).toEqual([["customers", 10], ["orders", 30]]);
    const rules = Object.fromEntries(d[1]!.columns.map((c) => [c.name, c.rules]));
    expect(rules).toEqual({
      id: ["primary key"],
      customer_id: ["links to customers.id", "some parents get many more rows (zipf)", "at most 9 per parent"],
      placed: ["2024-01-01 to 2024-12-31"],
      shipped: ["after placed, within 10 days", "can be empty (25%)"],
      note: ["written by a language model"],
    });
    expect(d[0]!.columns[1]).toEqual({ name: "tier", type: "string", rules: ["one of a, b (weighted)"] });
  });

  it("names one-to-one links, plain unique columns and long enums", () => {
    expect(columnRules({ type: "integer", ref: "a.id", unique: true })).toEqual(["one-to-one link to a.id"]);
    expect(columnRules({ type: "string", unique: true, pattern: "[A-Z]{3}" })).toEqual(["unique", "matches [A-Z]{3}"]);
    expect(columnRules({ type: "integer", enum: [1, 2, 3, 4, 5, 6, 7] })).toEqual(["one of 1, 2, 3, 4, 5, 6, … (7 in all)"]);
    expect(columnRules({ type: "float", min: 1 })).toEqual(["from 1"]);
    expect(columnRules({ type: "integer", ref: "a.id", minPerParent: 2, maxPerParent: 2 })).toEqual(["links to a.id", "exactly 2 per parent"]);
    expect(columnRules({ type: "date", after: "x", within: 1 })).toEqual(["after x, within 1 day"]);
  });
});

describe("sampleSchema", () => {
  it("returns exactly the first rows of generate with the same seed, leaving model columns empty", () => {
    const full = generate(schema, { deferLlm: true });
    const sample = sampleSchema(schema, { rows: 3 });
    expect(sample.map((s) => s.table)).toEqual(["customers", "orders"]);
    expect(sample[1]!.rows).toEqual(full.orders!.slice(0, 3));
    expect(sample[1]!.pending).toEqual(["note"]);
    expect(sample[1]!.rows.every((r) => r.note === undefined)).toBe(true);
    expect(sampleSchema(schema, { rows: 3, seed: 8 })[1]!.rows).toEqual(generate(schema, { deferLlm: true, seed: 8 }).orders!.slice(0, 3));
  });

  it("can pick tables and defaults to five rows", () => {
    const only = sampleSchema(schema, { tables: ["orders"] });
    expect(only.map((s) => s.table)).toEqual(["orders"]);
    expect(only[0]!.rows).toHaveLength(5);
  });
});

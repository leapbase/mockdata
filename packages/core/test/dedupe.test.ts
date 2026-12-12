import { describe, expect, it } from "vitest";
import { generate, parseSchema, validate } from "../src/index.js";
import { repairDuplicateRows, type Dataset, type Row } from "../src/generate.js";

const contentKeys = (rows: Row[], cols: string[]): Set<string> =>
  new Set(rows.map((r) => JSON.stringify(cols.map((c) => r[c]))));

/** Per-column multisets, for asserting marginals survive a repair exactly. */
const marginals = (rows: Row[], cols: string[]): Record<string, string[]> =>
  Object.fromEntries(cols.map((c) => [c, rows.map((r) => JSON.stringify(r[c])).sort()]));

const equipment = {
  tables: {
    sites: { rows: 4, columns: { id: { type: "integer", primaryKey: true } } },
    equipment: {
      rows: 60,
      columns: {
        id: { type: "integer", primaryKey: true },
        site_id: { type: "integer", ref: "sites.id" },
        kind: { type: "string", enum: ["pump", "valve", "motor"] },
        status: { type: "string", enum: ["ok", "warn", "down"] },
        qty: { type: "integer", min: 1, max: 3 },
        active: { type: "boolean" },
      },
    },
  },
};

describe("duplicate-row repair by permutation", () => {
  it("removes exact duplicate content rows in a small-domain table", () => {
    const cols = ["site_id", "kind", "status", "qty", "active"];
    for (let seed = 1; seed <= 8; seed++) {
      const data = generate(equipment, { seed });
      expect(contentKeys(data.equipment!, cols).size).toBe(60);
      expect(() => validate(parseSchema(equipment), data)).not.toThrow();
    }
  });

  it("preserves every column's marginal distribution exactly", () => {
    const schema = parseSchema({
      tables: {
        t: {
          rows: 8,
          columns: {
            id: { type: "integer", primaryKey: true },
            kind: { type: "string", enum: ["a", "b", "c"] },
            flag: { type: "boolean" },
            qty: { type: "integer", min: 1, max: 3 },
          },
        },
      },
    });
    const rows: Row[] = [
      { id: 1, kind: "a", flag: true, qty: 1 },
      { id: 2, kind: "a", flag: true, qty: 1 },
      { id: 3, kind: "a", flag: true, qty: 1 },
      { id: 4, kind: "b", flag: false, qty: 2 },
      { id: 5, kind: "c", flag: true, qty: 3 },
      { id: 6, kind: "b", flag: true, qty: 1 },
      { id: 7, kind: "c", flag: false, qty: 2 },
      { id: 8, kind: "a", flag: false, qty: 3 },
    ];
    const cols = ["kind", "flag", "qty"];
    const before = marginals(rows, cols);
    repairDuplicateRows(schema, { t: rows });
    expect(marginals(rows, cols)).toEqual(before);
    expect(contentKeys(rows, cols).size).toBe(8);
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]); // keys never move
  });

  it("falls back to a 3-row rotation when every pairwise swap re-collides", () => {
    const schema = parseSchema({
      tables: {
        t: {
          rows: 6,
          columns: {
            id: { type: "integer", primaryKey: true },
            a: { type: "integer", min: 0, max: 2 },
            b: { type: "integer", min: 0, max: 2 },
          },
        },
      },
    });
    // (0,0) is duplicated; swapping either column with any donor creates a
    // new duplicate at the donor, but rotating `a` over three rows does not.
    const pairs: [number, number][] = [[0, 0], [0, 0], [0, 1], [1, 0], [1, 2], [2, 1]];
    const rows = pairs.map(([a, b], i) => ({ id: i + 1, a, b }));
    const before = marginals(rows, ["a", "b"]);
    repairDuplicateRows(schema, { t: rows });
    expect(contentKeys(rows, ["a", "b"]).size).toBe(6);
    expect(marginals(rows, ["a", "b"])).toEqual(before);
  });

  it("stops at the floor when the domain is exhausted", () => {
    const schema = parseSchema({
      tables: {
        t: {
          rows: 10,
          columns: {
            id: { type: "integer", primaryKey: true },
            a: { type: "boolean" },
            b: { type: "boolean" },
          },
        },
      },
    });
    const rows: Row[] = [
      ...Array.from({ length: 5 }, (_, i) => ({ id: i + 1, a: false, b: false })),
      ...Array.from({ length: 5 }, (_, i) => ({ id: i + 6, a: true, b: true })),
    ];
    const before = marginals(rows, ["a", "b"]);
    repairDuplicateRows(schema, { t: rows });
    // Only four combinations exist; the other six rows must stay duplicates.
    expect(contentKeys(rows, ["a", "b"]).size).toBe(4);
    expect(marginals(rows, ["a", "b"])).toEqual(before);
    expect(() => validate(schema, { t: rows })).not.toThrow();
  });

  it("is deterministic: same seed, same output; same input, same repair", () => {
    expect(generate(equipment, { seed: 5 })).toEqual(generate(equipment, { seed: 5 }));
    const schema = parseSchema(equipment);
    const a = generate(equipment, { seed: 5 });
    const b: Dataset = JSON.parse(JSON.stringify(a));
    repairDuplicateRows(schema, b); // already repaired: a no-op
    expect(b).toEqual(a);
  });

  it("keeps foreign-key child counts (min/maxPerParent) intact", () => {
    const schema = parseSchema({
      tables: {
        users: { rows: 3, columns: { id: { type: "integer", primaryKey: true } } },
        posts: {
          rows: 8,
          columns: {
            id: { type: "integer", primaryKey: true },
            author_id: { type: "integer", ref: "users.id", minPerParent: 1, maxPerParent: 3 },
            kind: { type: "string", enum: ["a", "b"] },
            flag: { type: "boolean" },
          },
        },
      },
    });
    const posts: Row[] = [
      { id: 1, author_id: 1, kind: "a", flag: true },
      { id: 2, author_id: 1, kind: "a", flag: true },
      { id: 3, author_id: 1, kind: "b", flag: false },
      { id: 4, author_id: 2, kind: "a", flag: false },
      { id: 5, author_id: 2, kind: "b", flag: true },
      { id: 6, author_id: 2, kind: "a", flag: true },
      { id: 7, author_id: 3, kind: "b", flag: false },
      { id: 8, author_id: 3, kind: "a", flag: false },
    ];
    const cols = ["author_id", "kind", "flag"];
    const before = marginals(posts, cols);
    const distinctBefore = contentKeys(posts, cols).size;
    const data: Dataset = { users: [{ id: 1 }, { id: 2 }, { id: 3 }], posts };
    repairDuplicateRows(schema, data);
    expect(contentKeys(posts, cols).size).toBeGreaterThan(distinctBefore);
    expect(marginals(posts, cols)).toEqual(before); // per-parent counts included
    expect(() => validate(schema, data)).not.toThrow();
  });

  it("never moves after/within columns or the columns they read", () => {
    const schema = parseSchema({
      tables: {
        stays: {
          rows: 6,
          columns: {
            id: { type: "integer", primaryKey: true },
            start: { type: "date", min: "2024-01-01", max: "2024-01-05" },
            end: { type: "date", after: "start", within: 3 },
            ward: { type: "string", enum: ["x", "y"] },
          },
        },
      },
    });
    const stays: Row[] = [
      { id: 1, start: "2024-01-01", end: "2024-01-02", ward: "x" },
      { id: 2, start: "2024-01-01", end: "2024-01-02", ward: "x" },
      { id: 3, start: "2024-01-03", end: "2024-01-04", ward: "y" },
      { id: 4, start: "2024-01-02", end: "2024-01-05", ward: "x" },
      { id: 5, start: "2024-01-04", end: "2024-01-05", ward: "y" },
      { id: 6, start: "2024-01-05", end: "2024-01-06", ward: "x" },
    ];
    const datesBefore = stays.map((r) => [r.start, r.end]);
    repairDuplicateRows(schema, { stays });
    expect(stays.map((r) => [r.start, r.end])).toEqual(datesBefore);
    expect(() => validate(schema, { stays })).not.toThrow();
  });

  it("never moves a foreign key or parent column read by an after rule", () => {
    const schema = parseSchema({
      tables: {
        customers: {
          rows: 2,
          columns: {
            id: { type: "integer", primaryKey: true },
            signup_date: { type: "date", min: "2024-01-01", max: "2024-01-03" },
          },
        },
        orders: {
          rows: 6,
          columns: {
            id: { type: "integer", primaryKey: true },
            customer_id: { type: "integer", ref: "customers.id" },
            placed_at: { type: "date", min: "2024-01-01", max: "2024-01-10", after: "customer_id.signup_date" },
            status: { type: "string", enum: ["new", "paid"] },
          },
        },
      },
    });
    const customers: Row[] = [
      { id: 1, signup_date: "2024-01-01" },
      { id: 2, signup_date: "2024-01-03" },
    ];
    const orders: Row[] = [
      { id: 1, customer_id: 1, placed_at: "2024-01-05", status: "new" },
      { id: 2, customer_id: 1, placed_at: "2024-01-05", status: "new" },
      { id: 3, customer_id: 2, placed_at: "2024-01-06", status: "paid" },
      { id: 4, customer_id: 2, placed_at: "2024-01-07", status: "new" },
      { id: 5, customer_id: 1, placed_at: "2024-01-08", status: "paid" },
      { id: 6, customer_id: 2, placed_at: "2024-01-09", status: "paid" },
    ];
    const linksBefore = orders.map((r) => [r.customer_id, r.placed_at]);
    const data: Dataset = { customers, orders };
    repairDuplicateRows(schema, data);
    expect(customers.map((r) => r.signup_date)).toEqual(["2024-01-01", "2024-01-03"]);
    expect(orders.map((r) => [r.customer_id, r.placed_at])).toEqual(linksBefore);
    expect(() => validate(schema, data)).not.toThrow();
  });

  it("never moves a self-reference", () => {
    const schema = parseSchema({
      tables: {
        employees: {
          rows: 6,
          columns: {
            id: { type: "integer", primaryKey: true },
            manager_id: { type: "integer", ref: "employees.id", nullable: true, nullRate: 0.2 },
            level: { type: "string", enum: ["junior", "senior"] },
          },
        },
      },
    });
    const employees: Row[] = [
      { id: 1, manager_id: null, level: "senior" },
      { id: 2, manager_id: 1, level: "junior" },
      { id: 3, manager_id: 1, level: "junior" },
      { id: 4, manager_id: 1, level: "senior" },
      { id: 5, manager_id: 2, level: "junior" },
      { id: 6, manager_id: 2, level: "senior" },
    ];
    repairDuplicateRows(schema, { employees });
    expect(employees.map((r) => r.manager_id)).toEqual([null, 1, 1, 1, 2, 2]);
    expect(() => validate(schema, { employees })).not.toThrow();
  });

  it("repairs the non-llm columns of an llm table, leaving llm cells pending", () => {
    const schema = {
      seed: 3,
      tables: {
        reviews: {
          rows: 40,
          columns: {
            id: { type: "integer", primaryKey: true },
            rating: { type: "integer", min: 1, max: 5 },
            verified: { type: "boolean" },
            body: { type: "string", llm: true },
          },
        },
      },
    };
    const rows = generate(schema, { deferLlm: true }).reviews!;
    expect(rows.every((r) => r.body === undefined)).toBe(true);
    expect(contentKeys(rows, ["rating", "verified"]).size).toBe(10); // domain floor: 5 x 2
  });

  it("preserves null counts when a nullable column moves", () => {
    const schema = parseSchema({
      tables: {
        t: {
          rows: 8,
          columns: {
            id: { type: "integer", primaryKey: true },
            kind: { type: "string", enum: ["a", "b"], nullable: true, nullRate: 0.25 },
            flag: { type: "boolean" },
            qty: { type: "integer", min: 1, max: 2 },
          },
        },
      },
    });
    const rows: Row[] = [
      { id: 1, kind: null, flag: true, qty: 1 },
      { id: 2, kind: null, flag: true, qty: 1 },
      { id: 3, kind: "a", flag: false, qty: 2 },
      { id: 4, kind: "b", flag: true, qty: 2 },
      { id: 5, kind: "a", flag: true, qty: 1 },
      { id: 6, kind: "b", flag: false, qty: 1 },
      { id: 7, kind: "a", flag: false, qty: 1 },
      { id: 8, kind: "b", flag: true, qty: 1 },
    ];
    const cols = ["kind", "flag", "qty"];
    const before = marginals(rows, cols);
    repairDuplicateRows(schema, { t: rows });
    expect(marginals(rows, cols)).toEqual(before);
    expect(rows.filter((r) => r.kind === null)).toHaveLength(2);
    expect(contentKeys(rows, cols).size).toBe(8);
  });

  it("leaves wide-domain tables unscanned", () => {
    const schema = parseSchema({
      tables: {
        people: {
          rows: 4,
          columns: {
            id: { type: "integer", primaryKey: true },
            name: { type: "string", faker: "person.fullName" },
            status: { type: "string", enum: ["a", "b"] },
          },
        },
      },
    });
    const people: Row[] = [
      { id: 1, name: "Sam Lee", status: "a" },
      { id: 2, name: "Sam Lee", status: "a" },
      { id: 3, name: "Jo Kim", status: "b" },
      { id: 4, name: "Al Fox", status: "a" },
    ];
    repairDuplicateRows(schema, { people });
    expect(people.map((r) => r.status)).toEqual(["a", "a", "b", "a"]);
  });
});

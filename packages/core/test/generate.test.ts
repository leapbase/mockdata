import { describe, expect, it } from "vitest";
import { CycleError, generate, generationLevels, parseSchema, planGeneration, SchemaError, validate, ValidationError } from "../src/index.js";

const schema = {
  seed: 42,
  tables: {
    orders: {
      rows: 50,
      columns: {
        id: { type: "integer", primaryKey: true },
        customer_id: { type: "integer", ref: "customers.id", distribution: "zipf" },
        placed_at: { type: "date", after: "customer_id.signup_date" },
        shipped_at: { type: "date", after: "placed_at", nullable: true },
        status: { type: "string", enum: ["new", "paid", "shipped"] },
      },
    },
    customers: {
      rows: 10,
      columns: {
        id: { type: "integer", primaryKey: true },
        email: { type: "email", unique: true },
        signup_date: { type: "date", min: "2023-01-01", max: "2024-01-01" },
        referrer_id: { type: "integer", ref: "customers.id", nullable: true },
      },
    },
  },
};

describe("generate", () => {
  it("generates parents before children", () => {
    expect(generationLevels(parseSchema(schema))).toEqual([["customers"], ["orders"]]);
  });

  it("has no orphan foreign keys and respects cross-table date rules", () => {
    const data = generate(schema);
    const ids = new Set(data.customers!.map((c) => c.id));
    const signup = new Map(data.customers!.map((c) => [c.id, c.signup_date as string]));
    expect(data.orders).toHaveLength(50);
    for (const o of data.orders!) {
      expect(ids.has(o.customer_id)).toBe(true);
      expect((o.placed_at as string) >= signup.get(o.customer_id)!).toBe(true);
      if (o.shipped_at) expect((o.shipped_at as string) >= (o.placed_at as string)).toBe(true);
    }
  });

  it("supports nullable self references that only point at earlier rows", () => {
    const data = generate(schema);
    data.customers!.forEach((c, i) => {
      if (c.referrer_id !== null) expect(c.referrer_id as number).toBeLessThanOrEqual(i);
    });
  });

  it("is reproducible for the same seed and differs across seeds", () => {
    expect(generate(schema)).toEqual(generate(schema));
    expect(generate(schema, { seed: 7 })).not.toEqual(generate(schema));
  });

  it("gives unique emails", () => {
    const emails = generate(schema).customers!.map((c) => c.email);
    expect(new Set(emails).size).toBe(emails.length);
  });
});

describe("schema errors", () => {
  it("rejects refs to unknown tables", () => {
    const bad = { tables: { a: { rows: 1, columns: { x: { type: "integer", ref: "nope.id" } } } } };
    expect(() => parseSchema(bad)).toThrow(SchemaError);
  });

  it("fails loudly on FK cycles instead of guessing an order", () => {
    const cyc = {
      tables: {
        a: { rows: 1, columns: { id: { type: "integer", primaryKey: true }, b_id: { type: "integer", ref: "b.id" } } },
        b: { rows: 1, columns: { id: { type: "integer", primaryKey: true }, a_id: { type: "integer", ref: "a.id" } } },
      },
    };
    expect(() => generate(cyc)).toThrow(CycleError);
  });
});

describe("pattern", () => {
  const withPattern = (extra: object = {}) => ({
    seed: 3,
    tables: { skus: { rows: 30, columns: { code: { type: "string", pattern: "[A-Z]{3}-[0-9]{4}", unique: true, ...extra } } } },
  });

  it("generates strings matching the regex", () => {
    for (const r of generate(withPattern()).skus!) expect(r.code).toMatch(/^[A-Z]{3}-[0-9]{4}$/);
  });

  it("rejects invalid or misplaced patterns", () => {
    expect(() => parseSchema(withPattern({ pattern: "(" }))).toThrow(SchemaError);
    const onInt = { tables: { t: { rows: 1, columns: { n: { type: "integer", pattern: "[0-9]" } } } } };
    expect(() => parseSchema(onInt)).toThrow(/only applies to string/);
  });
});

describe("cardinality", () => {
  const rel = (child: object, parents = 5, children = 5) => ({
    seed: 9,
    tables: {
      users: { rows: parents, columns: { id: { type: "integer", primaryKey: true } } },
      profiles: { rows: children, columns: { user_id: { type: "integer", ref: "users.id", ...child } } },
    },
  });

  it("unique foreign key is one-to-one", () => {
    const ids = generate(rel({ unique: true })).profiles!.map((p) => p.user_id);
    expect(new Set(ids).size).toBe(5);
  });

  it("maxPerParent caps children even under heavy zipf skew", () => {
    const counts = new Map<unknown, number>();
    for (const p of generate(rel({ maxPerParent: 3, distribution: "zipf" }, 5, 12)).profiles!) {
      counts.set(p.user_id, (counts.get(p.user_id) ?? 0) + 1);
    }
    expect(Math.max(...counts.values())).toBeLessThanOrEqual(3);
  });

  it("fails clearly when capacity is impossible", () => {
    expect(() => generate(rel({ unique: true }, 3, 5))).toThrow(/per-parent limit of 1/);
  });

  it("rejects maxPerParent on non-foreign keys", () => {
    const bad = { tables: { t: { rows: 1, columns: { n: { type: "integer", maxPerParent: 2 } } } } };
    expect(() => parseSchema(bad)).toThrow(/only applies to foreign keys/);
  });

  it("gives every parent its minimum even when later children are nullable", () => {
    const rows = generate(rel({ minPerParent: 2, maxPerParent: 3, nullable: true, nullRate: 1, distribution: "zipf" }, 4, 10)).profiles!;
    const counts = new Map<number, number>();
    for (const row of rows) if (row.user_id !== null) counts.set(row.user_id as number, (counts.get(row.user_id as number) ?? 0) + 1);
    expect([...counts.values()].sort()).toEqual([2, 2, 2, 2]);
    expect(rows.filter((row) => row.user_id === null)).toHaveLength(2);
  });

  it("rejects an impossible minimum before generating rows", () => {
    expect(() => generate(rel({ minPerParent: 2 }, 4, 7))).toThrow(/at least 8 child rows/);
  });

  it("counts required children toward each parent's maximum", () => {
    const rows = generate(rel({ minPerParent: 2, maxPerParent: 2 }, 4, 8)).profiles!;
    expect([...new Set(rows.map((row) => row.user_id))]).toHaveLength(4);
    const extra = generate(rel({ minPerParent: 2, maxPerParent: 2, nullable: true, nullRate: 0 }, 4, 9)).profiles!;
    expect(extra.filter((row) => row.user_id === null)).toHaveLength(1);
  });

  it("rejects minimums above the maximum and on non-foreign keys", () => {
    expect(() => parseSchema(rel({ minPerParent: 3, maxPerParent: 2 }))).toThrow(/minPerParent.*maxPerParent/);
    expect(() => parseSchema({ tables: { t: { rows: 1, columns: { n: { type: "integer", minPerParent: 1 } } } } })).toThrow(/only applies to foreign keys/);
  });

  it("validate throws when a parent has fewer than minPerParent children", () => {
    const parsed = parseSchema(rel({ minPerParent: 2 }, 2, 4));
    const data = { users: [{ id: 1 }, { id: 2 }], profiles: [{ user_id: 1 }, { user_id: 1 }] };
    expect(() => validate(parsed, data)).toThrow(/1 constraint violation\(s\):\n  profiles\.user_id: fewer than 2 children for parent 2/);
  });

  it("validate counts minPerParent violations in the total and caps the kept list", () => {
    const parsed = parseSchema(rel({ minPerParent: 1 }, 150, 150));
    const data = { users: Array.from({ length: 150 }, (_, i) => ({ id: i + 1 })), profiles: [] };
    try {
      validate(parsed, data);
      expect.unreachable("validate should throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).violations).toHaveLength(100);
      expect((err as Error).message).toMatch(/^150 constraint violation\(s\):/);
    }
  });
});

describe("weighted enums", () => {
  const weighted = (enumWeights: number[]) => ({ tables: { orders: { rows: 40, columns: { status: { type: "string", enum: ["new", "paid"], enumWeights } } } } });

  it("never selects an enum value with zero weight", () => {
    expect(new Set(generate(weighted([1, 0])).orders!.map((row) => row.status))).toEqual(new Set(["new"]));
  });

  it("uses relative weights rather than choosing enum values uniformly", () => {
    const input = { tables: { orders: { rows: 1000, columns: { status: { type: "string", enum: ["new", "paid"], enumWeights: [9, 1] } } } } };
    const paid = generate(input).orders!.filter((row) => row.status === "paid").length;
    expect(paid).toBeGreaterThan(50);
    expect(paid).toBeLessThan(150);
  });

  it("rejects missing, mismatched, and all-zero weights", () => {
    expect(() => parseSchema({ tables: { t: { rows: 1, columns: { status: { type: "string", enumWeights: [1] } } } } })).toThrow(/enumWeights.*enum/);
    expect(() => parseSchema(weighted([1]))).toThrow(/enumWeights.*length/);
    expect(() => parseSchema(weighted([0, 0]))).toThrow(/enumWeights.*positive/);
  });
});

describe("cycles", () => {
  const cyc = (aNullable: boolean, bNullable: boolean) => ({
    seed: 5,
    tables: {
      teams: {
        rows: 4,
        columns: {
          id: { type: "integer", primaryKey: true },
          lead_id: { type: "integer", ref: "members.id", nullable: aNullable, nullRate: 0 },
        },
      },
      members: {
        rows: 10,
        columns: {
          id: { type: "integer", primaryKey: true },
          team_id: { type: "integer", ref: "teams.id", nullable: bNullable, nullRate: 0 },
        },
      },
    },
  });

  it("breaks a cycle through a nullable foreign key and fills it afterwards", () => {
    const schema = parseSchema(cyc(true, false));
    expect(planGeneration(schema)).toEqual({ levels: [["teams"], ["members"]], deferred: ["teams.lead_id"] });
    const data = generate(schema);
    const memberIds = new Set(data.members!.map((m) => m.id));
    for (const t of data.teams!) expect(memberIds.has(t.lead_id)).toBe(true);
    const teamIds = new Set(data.teams!.map((t) => t.id));
    for (const m of data.members!) expect(teamIds.has(m.team_id)).toBe(true);
  });

  it("still throws when no foreign key on the cycle is nullable", () => {
    expect(() => generate(cyc(false, false))).toThrow(CycleError);
  });

  it("does not defer nullable keys that are not on a cycle", () => {
    const s = {
      tables: {
        a: { rows: 2, columns: { id: { type: "integer", primaryKey: true } } },
        b: { rows: 2, columns: { id: { type: "integer", primaryKey: true }, a_id: { type: "integer", ref: "a.id", nullable: true } } },
      },
    };
    expect(planGeneration(parseSchema(s)).deferred).toEqual([]);
  });
});

describe("llm columns", () => {
  const llmSchema = (col: object = { type: "string", llm: true }, top: object | null = { provider: "openai", model: "m" }) => ({
    seed: 1,
    ...(top ? { llm: top } : {}),
    tables: { reviews: { rows: 5, columns: { id: { type: "integer", primaryKey: true }, body: col } } },
  });

  it("does not require the top-level llm config (the environment can supply it)", () => {
    expect(() => parseSchema(llmSchema(undefined, null))).not.toThrow();
  });

  it("rejects llm on non-strings and combined with deterministic generators", () => {
    expect(() => parseSchema(llmSchema({ type: "integer", llm: true }))).toThrow(/only applies to string/);
    expect(() => parseSchema(llmSchema({ type: "string", llm: true, pattern: "a" }))).toThrow(/cannot be combined with "pattern"/);
  });

  it("accepts ollama as a provider name and rejects unknown ones", () => {
    expect(() => parseSchema(llmSchema(undefined, { provider: "ollama" }))).not.toThrow();
    expect(() => parseSchema(llmSchema(undefined, { provider: "mystery" }))).toThrow(SchemaError);
  });

  it("plain generate() refuses llm columns; deferLlm leaves them pending", () => {
    expect(() => generate(llmSchema())).toThrow(/generateWithLlm/);
    const rows = generate(llmSchema(), { deferLlm: true }).reviews!;
    expect(rows.every((r) => r.body === undefined && "body" in r)).toBe(true);
  });
});

describe("faker paths", () => {
  const withFaker = (path: string) => ({ tables: { t: { rows: 1, columns: { n: { type: "string", faker: path } } } } });

  it("accepts module.method paths", () => {
    expect(generate(withFaker("person.fullName")).t![0]!.n).toEqual(expect.any(String));
  });

  it.each(["constructor.constructor", "__proto__.toString", "a.b.c", "helpers.fake", "helpers.mustache", "person", "Person.fullName"])(
    "rejects unsafe or malformed path %s",
    (path) => {
      expect(() => parseSchema(withFaker(path))).toThrow(/invalid faker path/);
    },
  );
});

describe("table names", () => {
  it.each(["../evil", "a/b", "a.b", "", "1abc", "with space"])("rejects %j (they become file names)", (name) => {
    expect(() => parseSchema({ tables: { [name]: { rows: 1, columns: { id: { type: "integer" } } } } })).toThrow(SchemaError);
  });
});

describe("within (bounded gap after another date)", () => {
  const DAY = 86_400_000;
  const gapped = (within: unknown) => ({
    seed: 3,
    tables: {
      stays: {
        rows: 200,
        columns: {
          id: { type: "integer", primaryKey: true },
          start: { type: "date", min: "2020-01-01", max: "2024-12-31" },
          end: { type: "date", after: "start", within },
        },
      },
    },
  });

  it("keeps every value between the source date and source + N days", () => {
    const { stays } = generate(parseSchema(gapped(7)), { seed: 3 });
    for (const r of stays!) {
      const gap = (Date.parse(String(r.end)) - Date.parse(String(r.start))) / DAY;
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(gap).toBeLessThanOrEqual(7);
    }
    expect(new Set(stays!.map((r) => r.end)).size).toBeGreaterThan(50);
  });

  it("works through a foreign key and combined with an explicit max", () => {
    const s = parseSchema({
      seed: 1,
      tables: {
        visits: { rows: 10, columns: { id: { type: "integer", primaryKey: true }, day: { type: "date", min: "2024-01-01", max: "2024-03-01" } } },
        events: {
          rows: 100,
          columns: {
            id: { type: "integer", primaryKey: true },
            visit_id: { type: "integer", ref: "visits.id" },
            at: { type: "date", after: "visit_id.day", within: 30, max: "2024-03-10" },
          },
        },
      },
    });
    const { visits, events } = generate(s, { seed: 1 });
    const day = new Map(visits!.map((v) => [v.id, Date.parse(String(v.day))]));
    for (const e of events!) {
      const t = Date.parse(String(e.at));
      expect(t).toBeGreaterThanOrEqual(day.get(e.visit_id)!);
      expect(t - day.get(e.visit_id)!).toBeLessThanOrEqual(30 * DAY);
      expect(t).toBeLessThanOrEqual(Date.parse("2024-03-10"));
    }
  });

  it("is rejected without after, on non-date columns, and for non-positive values", () => {
    const col = (c: object) => ({ seed: 1, tables: { t: { rows: 1, columns: { id: { type: "integer", primaryKey: true }, d: { type: "date" }, x: c } } } });
    expect(() => parseSchema(col({ type: "date", within: 5 }))).toThrow(/within.*after/);
    expect(() => parseSchema(col({ type: "integer", after: "d", within: 5 }))).toThrow(SchemaError);
    expect(() => parseSchema(col({ type: "date", after: "d", within: 0 }))).toThrow();
  });
});

describe("schema errors", () => {
  it("names the rule for an invalid table name, not just the record key", () => {
    expect(() => parseSchema({ tables: { "bad name": { rows: 1, columns: { id: { type: "integer" } } } } })).toThrow(
      /tables\.bad name: table names may use letters, digits, _ and -/,
    );
  });
});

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

  // Balanced uniform fan-out: counts per parent (zeros included), sorted.
  const fanout = (rows: { user_id?: unknown }[], parents: number): number[] => {
    const counts = new Array<number>(parents).fill(0);
    for (const row of rows) if (row.user_id !== null && row.user_id !== undefined) counts[(row.user_id as number) - 1]!++;
    return counts.sort((a, b) => a - b);
  };

  it("uniform foreign keys give every parent floor/ceil children, deterministically", () => {
    // 23 children over 10 parents: three parents get 3, the rest 2 — iid picks
    // would routinely leave a parent at 0 and another at 5+.
    expect(fanout(generate(rel({ distribution: "uniform" }, 10, 23)).profiles!, 10)).toEqual([2, 2, 2, 2, 2, 2, 2, 3, 3, 3]);
    // Fewer children than parents: distinct parents, the rest at zero.
    expect(fanout(generate(rel({}, 10, 7)).profiles!, 10)).toEqual([0, 0, 0, 1, 1, 1, 1, 1, 1, 1]);
    // Same seed, same assignment; the order is shuffled, not round-robin.
    const a = generate(rel({}, 10, 23)).profiles!.map((p) => p.user_id);
    expect(generate(rel({}, 10, 23)).profiles!.map((p) => p.user_id)).toEqual(a);
    expect(a).not.toEqual([...a].sort((x, y) => (x as number) - (y as number)));
  });

  it("balanced fan-out respects maxPerParent and unique caps, spilling to null only at capacity", () => {
    expect(fanout(generate(rel({ maxPerParent: 3 }, 5, 13)).profiles!, 5)).toEqual([2, 2, 3, 3, 3]);
    const capped = generate(rel({ maxPerParent: 2, nullable: true, nullRate: 0 }, 5, 11)).profiles!;
    expect(fanout(capped, 5)).toEqual([2, 2, 2, 2, 2]);
    expect(capped.filter((p) => p.user_id === null)).toHaveLength(1);
    expect(fanout(generate(rel({ unique: true }, 10, 6)).profiles!, 10)).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 1, 1]);
    // A nullable unique key gets exact nulls too, and stays one-to-one.
    const nullableUnique = generate(rel({ unique: true, nullable: true, nullRate: 0.5 }, 5, 10)).profiles!;
    expect(nullableUnique.filter((p) => p.user_id === null)).toHaveLength(5);
    expect(fanout(nullableUnique, 5)).toEqual([1, 1, 1, 1, 1]);
  });

  it("balanced fan-out applies to the non-null rows of a nullable foreign key", () => {
    const rows = generate(rel({ nullable: true, nullRate: 0.2 }, 10, 100)).profiles!;
    expect(rows.filter((p) => p.user_id === null)).toHaveLength(20); // exact null count, as before
    expect(fanout(rows, 10)).toEqual(new Array<number>(10).fill(8)); // 80 non-null over 10 parents
  });

  it("balanced fan-out builds on the minPerParent prefix", () => {
    // Prefix gives every parent 2; the 15 discretionary rows add 3 or 4 each.
    expect(fanout(generate(rel({ minPerParent: 2 }, 4, 23)).profiles!, 4)).toEqual([5, 6, 6, 6]);
    // Minimum equal to the cap: no discretionary row can be placed.
    const rows = generate(rel({ minPerParent: 2, maxPerParent: 2, nullable: true, nullRate: 0 }, 4, 10)).profiles!;
    expect(fanout(rows, 4)).toEqual([2, 2, 2, 2]);
    expect(rows.filter((p) => p.user_id === null)).toHaveLength(2);
    // Nullable discretionary rows past the prefix: exact nulls, balanced rest.
    const nullable = generate(rel({ minPerParent: 1, nullable: true, nullRate: 0.5 }, 4, 12)).profiles!;
    expect(nullable.filter((p) => p.user_id === null)).toHaveLength(4); // half of the 8 discretionary rows
    expect(fanout(nullable, 4)).toEqual([2, 2, 2, 2]); // 1 required + 1 discretionary each
  });

  it("a primary-key foreign key is a permutation of the parents", () => {
    const schema = {
      seed: 3,
      tables: {
        users: { rows: 10, columns: { id: { type: "integer", primaryKey: true } } },
        profiles: { rows: 10, columns: { user_id: { type: "integer", primaryKey: true, ref: "users.id" } } },
      },
    };
    expect(new Set(generate(schema).profiles!.map((p) => p.user_id))).toEqual(new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
  });

  it("deferred cycle foreign keys are balanced too", () => {
    const data = generate({
      seed: 5,
      tables: {
        teams: { rows: 4, columns: { id: { type: "integer", primaryKey: true }, lead_id: { type: "integer", ref: "members.id", nullable: true, nullRate: 0 } } },
        members: { rows: 10, columns: { id: { type: "integer", primaryKey: true }, team_id: { type: "integer", ref: "teams.id" } } },
      },
    });
    // lead_id is deferred to break the cycle: 4 leads over 10 members, all distinct.
    expect(new Set(data.teams!.map((t) => t.lead_id)).size).toBe(4);
    // And the ordinary direction is floor/ceil: 10 members over 4 teams.
    const counts = new Array<number>(4).fill(0);
    for (const m of data.members!) counts[(m.team_id as number) - 1]!++;
    expect(counts.sort((a, b) => a - b)).toEqual([2, 2, 3, 3]);
  });

  it("maxPerParent caps children even under heavy zipf skew", () => {
    const counts = new Map<unknown, number>();
    for (const p of generate(rel({ maxPerParent: 3, distribution: "zipf" }, 5, 12)).profiles!) {
      counts.set(p.user_id, (counts.get(p.user_id) ?? 0) + 1);
    }
    expect(Math.max(...counts.values())).toBeLessThanOrEqual(3);
  });

  it("zipf fan-out decays with parent order, including the last parent", () => {
    // Stratified Zipf: realised counts track the 1/(i+1) shares, so the decay
    // survives at child counts where independent draws would drown it in noise.
    const counts = new Array<number>(30).fill(0);
    for (const p of generate(rel({ distribution: "zipf" }, 30, 300)).profiles!) counts[(p.user_id as number) - 1]!++;
    expect(counts[0]!).toBeGreaterThan(counts[1]!);
    expect(counts[1]!).toBeGreaterThan(counts[4]!);
    expect(counts[4]!).toBeGreaterThan(counts[29]!);
    expect(counts[29]!).toBeGreaterThan(0); // the old floor(n^u)-1 sampler never picked the last parent
    // No tail parent outdraws the head's neighbourhood by chance.
    expect(Math.max(...counts.slice(10))).toBeLessThan(counts[2]!);
  });

  it("zipf respects minPerParent as a floor under the skewed total", () => {
    const counts = new Array<number>(30).fill(0);
    for (const p of generate(rel({ distribution: "zipf", minPerParent: 2 }, 30, 300)).profiles!) counts[(p.user_id as number) - 1]!++;
    expect(Math.min(...counts)).toBeGreaterThanOrEqual(2);
    expect(counts[0]!).toBeGreaterThan(counts[29]! * 4);
  });

  it("zipf self reference only points at earlier rows and favours them", () => {
    const data = generate({
      seed: 42,
      tables: {
        employees: {
          rows: 100,
          columns: {
            id: { type: "integer", primaryKey: true },
            manager_id: { type: "integer", ref: "employees.id", nullable: true, nullRate: 0.1, distribution: "zipf" },
          },
        },
      },
    });
    const counts = new Array<number>(100).fill(0);
    data.employees!.forEach((row, i) => {
      if (row.manager_id !== null) {
        expect(row.manager_id as number).toBeLessThanOrEqual(i);
        counts[(row.manager_id as number) - 1]!++;
      }
    });
    expect(counts[0]!).toBeGreaterThan(counts[50]!);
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

describe("stratified enum and null sampling", () => {
  const counts = (rows: Record<string, unknown>[], col: string) => {
    const m = new Map<unknown, number>();
    for (const r of rows) m.set(r[col], (m.get(r[col]) ?? 0) + 1);
    return m;
  };

  it("gives exact weighted enum counts, shuffled deterministically", () => {
    const input = { seed: 11, tables: { orders: { rows: 1000, columns: { status: { type: "string", enum: ["new", "paid"], enumWeights: [9, 1] } } } } };
    const rows = generate(input).orders!;
    expect(counts(rows, "status")).toEqual(new Map([["new", 900], ["paid", 100]]));
    expect(generate(input)).toEqual(generate(input));
    // A different seed keeps the counts but changes the order.
    const other = generate(input, { seed: 12 }).orders!;
    expect(counts(other, "status")).toEqual(counts(rows, "status"));
    expect(other.map((r) => r.status)).not.toEqual(rows.map((r) => r.status));
  });

  it("apportions small tables by largest remainder, zero weights excluded", () => {
    const input = { seed: 4, tables: { t: { rows: 10, columns: { s: { type: "string", enum: ["a", "b", "c", "never"], enumWeights: [1, 1, 1, 0] } } } } };
    const m = counts(generate(input).t!, "s");
    expect([...m.values()].sort()).toEqual([3, 3, 4]);
    expect(m.has("never")).toBe(false);
  });

  it("gives an exact null count and exact enum counts among non-null rows", () => {
    const input = {
      seed: 6,
      tables: { t: { rows: 100, columns: { s: { type: "string", enum: ["a", "b"], enumWeights: [3, 1], nullable: true, nullRate: 0.25 } } } },
    };
    // 25 nulls; of the 75 remaining, quotas are 56.25 / 18.75 -> 56 / 19.
    expect(counts(generate(input).t!, "s")).toEqual(new Map([[null, 25], ["a", 56], ["b", 19]]));
  });

  it("rounds null counts to nearest, with .5 ties not always rounding up", () => {
    const input = (rows: number) => ({ tables: { t: { rows, columns: { s: { type: "string", nullable: true, nullRate: 0.1 } } } } });
    expect(generate(input(10), { seed: 1 }).t!.filter((r) => r.s === null)).toHaveLength(1);
    const tieCounts = new Set<number>();
    for (let seed = 1; seed <= 40; seed++) tieCounts.add(generate(input(5), { seed }).t!.filter((r) => r.s === null).length);
    expect(tieCounts).toEqual(new Set([0, 1]));
  });

  it("gives nullable foreign keys exact nulls with valid parents elsewhere", () => {
    const input = {
      seed: 8,
      tables: {
        users: { rows: 10, columns: { id: { type: "integer", primaryKey: true } } },
        posts: { rows: 100, columns: { author_id: { type: "integer", ref: "users.id", nullable: true, nullRate: 0.2 } } },
      },
    };
    const rows = generate(input).posts!;
    expect(rows.filter((r) => r.author_id === null)).toHaveLength(20);
    for (const r of rows) if (r.author_id !== null) expect(r.author_id as number).toBeGreaterThanOrEqual(1);
  });

  it("counts the first row of a nullable self-reference among the nulls", () => {
    const input = {
      seed: 8,
      tables: { employees: { rows: 20, columns: { id: { type: "integer", primaryKey: true }, manager_id: { type: "integer", ref: "employees.id", nullable: true, nullRate: 0.25 } } } },
    };
    const rows = generate(input).employees!;
    expect(rows[0]!.manager_id).toBeNull();
    expect(rows.filter((r) => r.manager_id === null)).toHaveLength(5);
    rows.forEach((r, i) => {
      if (r.manager_id !== null) expect(r.manager_id as number).toBeLessThanOrEqual(i);
    });
  });

  it("keeps unique enum columns unique (not stratified)", () => {
    const input = { seed: 2, tables: { t: { rows: 3, columns: { s: { type: "string", enum: ["a", "b", "c"], unique: true } } } } };
    expect(new Set(generate(input).t!.map((r) => r.s))).toEqual(new Set(["a", "b", "c"]));
  });

  it("gives deferred cycle foreign keys exact nulls", () => {
    const input = {
      seed: 5,
      tables: {
        teams: { rows: 4, columns: { id: { type: "integer", primaryKey: true }, lead_id: { type: "integer", ref: "members.id", nullable: true, nullRate: 0.5 } } },
        members: { rows: 10, columns: { id: { type: "integer", primaryKey: true }, team_id: { type: "integer", ref: "teams.id" } } },
      },
    };
    const data = generate(input);
    expect(data.teams!.filter((t) => t.lead_id === null)).toHaveLength(2);
    const memberIds = new Set(data.members!.map((m) => m.id));
    for (const t of data.teams!) if (t.lead_id !== null) expect(memberIds.has(t.lead_id)).toBe(true);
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

describe("stratified after/within lags", () => {
  const DAY = 86_400_000;
  const lagDays = (rows: Record<string, unknown>[], from = "start", to = "end") =>
    rows.map((r) => (Date.parse(String(r[to])) - Date.parse(String(r[from]))) / DAY);
  const fixedStart = (rows: number, end: object, start: object = { type: "date", min: "2024-01-01", max: "2024-01-01" }) => ({
    seed: 3,
    tables: { stays: { rows, columns: { id: { type: "integer", primaryKey: true }, start, end } } },
  });

  it("gives every lag in a short within-window equal mass, endpoint day included", () => {
    // 800 rows over lags 0..7: stratification deals each lag exactly 100
    // rows. The old uniform-millisecond draw gave lag 7 (the endpoint day)
    // essentially zero mass, since only one instant lands on it.
    const lags = lagDays(generate(fixedStart(800, { type: "date", after: "start", within: 7 })).stays!);
    const counts = new Map<number, number>();
    for (const lag of lags) counts.set(lag, (counts.get(lag) ?? 0) + 1);
    expect([...counts.entries()].sort((a, b) => a[0] - b[0])).toEqual([
      [0, 100],
      [1, 100],
      [2, 100],
      [3, 100],
      [4, 100],
      [5, 100],
      [6, 100],
      [7, 100],
    ]);
  });

  it("spreads lags across the whole window on a small table, all distinct", () => {
    const lags = lagDays(generate(fixedStart(10, { type: "date", after: "start", within: 30 })).stays!);
    expect(new Set(lags).size).toBe(10);
    expect(Math.min(...lags)).toBeLessThanOrEqual(3); // bottom stratum of the window
    expect(Math.max(...lags)).toBeGreaterThanOrEqual(27); // top stratum, near the endpoint
    for (const lag of lags) {
      expect(lag).toBeGreaterThanOrEqual(0);
      expect(lag).toBeLessThanOrEqual(30);
    }
  });

  it("keeps the within invariant when the source varies and a max clips the window", () => {
    const input = {
      seed: 5,
      tables: {
        stays: {
          rows: 500,
          columns: {
            id: { type: "integer", primaryKey: true },
            start: { type: "date", min: "2024-01-01", max: "2024-02-01" },
            end: { type: "date", after: "start", within: 14, max: "2024-02-10" },
          },
        },
      },
    };
    const rows = generate(input).stays!;
    for (const lag of lagDays(rows)) {
      expect(lag).toBeGreaterThanOrEqual(0);
      expect(lag).toBeLessThanOrEqual(14);
    }
    for (const r of rows) expect(String(r.end) <= "2024-02-10").toBe(true);
    // The clipped endpoint day itself is reachable, not just approached.
    expect(rows.some((r) => r.end === "2024-02-10")).toBe(true);
  });

  it("stratifies nullable after columns over their non-null rows only", () => {
    const rows = generate(fixedStart(400, { type: "date", after: "start", within: 7, nullable: true, nullRate: 0.25 })).stays!;
    expect(rows.filter((r) => r.end === null)).toHaveLength(100);
    const lags = lagDays(rows.filter((r) => r.end !== null));
    const counts = new Map<number, number>();
    for (const lag of lags) counts.set(lag, (counts.get(lag) ?? 0) + 1);
    // 300 non-null rows over 8 lags: every lag, endpoint included, is well
    // represented instead of the nulls eating whole strata at random.
    expect([...counts.keys()].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    for (const count of counts.values()) expect(count).toBeGreaterThanOrEqual(30);
  });

  it("falls back cleanly when the after source itself is null", () => {
    const input = {
      seed: 5,
      tables: {
        stays: {
          rows: 200,
          columns: {
            id: { type: "integer", primaryKey: true },
            start: { type: "date", min: "2024-01-01", max: "2024-06-01", nullable: true, nullRate: 0.5 },
            end: { type: "date", after: "start", within: 7 },
          },
        },
      },
    };
    const rows = generate(input).stays!;
    expect(rows.every((r) => typeof r.end === "string")).toBe(true);
    for (const r of rows) {
      if (r.start === null) continue;
      const lag = (Date.parse(String(r.end)) - Date.parse(String(r.start))) / DAY;
      expect(lag).toBeGreaterThanOrEqual(0);
      expect(lag).toBeLessThanOrEqual(7);
    }
  });

  it("stratifies datetime lags continuously, keeping time-of-day spread", () => {
    const rows = generate(
      fixedStart(
        400,
        { type: "datetime", after: "start", within: 7 },
        { type: "datetime", min: "2024-01-01T00:00:00.000Z", max: "2024-01-01T00:00:00.000Z" },
      ),
    ).stays!;
    const lags = rows.map((r) => Date.parse(String(r.end)) - Date.parse(String(r.start)));
    for (const lag of lags) {
      expect(lag).toBeGreaterThanOrEqual(0);
      expect(lag).toBeLessThanOrEqual(7 * DAY);
    }
    expect(Math.min(...lags)).toBeLessThan(DAY);
    expect(Math.max(...lags)).toBeGreaterThan(6 * DAY);
    // Not collapsed onto whole days: times of day vary.
    expect(new Set(rows.map((r) => String(r.end).slice(11))).size).toBeGreaterThan(100);
  });

  it("is deterministic per seed, with seed changing assignment but not lag counts", () => {
    const input = fixedStart(800, { type: "date", after: "start", within: 7 });
    expect(generate(input)).toEqual(generate(input));
    const other = lagDays(generate(input, { seed: 4 }).stays!);
    expect(other).not.toEqual(lagDays(generate(input).stays!));
    expect(new Set(other).size).toBe(8);
  });

  it("keeps unique after columns unique with reachable lags", () => {
    const lags = lagDays(generate(fixedStart(20, { type: "date", after: "start", within: 30, unique: true })).stays!);
    expect(new Set(lags).size).toBe(20);
    for (const lag of lags) {
      expect(lag).toBeGreaterThanOrEqual(0);
      expect(lag).toBeLessThanOrEqual(30);
    }
  });
});

describe("schema errors", () => {
  it("names the rule for an invalid table name, not just the record key", () => {
    expect(() => parseSchema({ tables: { "bad name": { rows: 1, columns: { id: { type: "integer" } } } } })).toThrow(
      /tables\.bad name: table names may use letters, digits, _ and -/,
    );
  });
});

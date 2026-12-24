// A schema in plain words, plus the first rows it really produces: what `mockdata describe` prints, and what a page about
// a schema can show. Deterministic: the sample is the start of `generate` with the same seed, so it matches the CLI.
import { generate, llmColumns, type Row } from "./generate.js";
import type { Column, DataSchemaT } from "./schema.js";

export interface ColumnDescription {
  name: string;
  type: string;
  /** The column's rules in plain words, such as "primary key", "links to customers.id" or "after placed_at". */
  rules: string[];
}

export interface TableDescription {
  name: string;
  rows: number;
  columns: ColumnDescription[];
}

export interface TableSample {
  table: string;
  columns: string[];
  /** The table's first rows as generated. A model-written cell is `undefined` here (a sample never calls a model). */
  rows: Row[];
  /** Columns a language model writes, left empty in `rows`. */
  pending: string[];
}

const list = (values: unknown[], max = 6) => values.slice(0, max).map(String).join(", ") + (values.length > max ? `, … (${values.length} in all)` : "");

/** A column's rules in plain words, in the order a reader needs them. */
export function columnRules(c: Column): string[] {
  const rules: string[] = [];
  if (c.primaryKey) rules.push("primary key");
  if (c.ref) rules.push(c.unique ? `one-to-one link to ${c.ref}` : `links to ${c.ref}`);
  else if (c.unique && !c.primaryKey) rules.push("unique");
  if (c.ref && c.distribution === "zipf") rules.push("some parents get many more rows (zipf)");
  if (c.maxPerParent && c.maxPerParent === c.minPerParent) rules.push(`exactly ${c.maxPerParent} per parent`);
  else {
    if (c.maxPerParent) rules.push(`at most ${c.maxPerParent} per parent`);
    if (c.minPerParent) rules.push(`at least ${c.minPerParent} per parent`);
  }
  if (c.enum) rules.push(`one of ${list(c.enum)}${c.enumWeights ? " (weighted)" : ""}`);
  if (c.min !== undefined && c.max !== undefined) rules.push(`${c.min} to ${c.max}`);
  else if (c.min !== undefined) rules.push(`from ${c.min}`);
  else if (c.max !== undefined) rules.push(`up to ${c.max}`);
  if (c.after) rules.push(c.within ? `after ${c.after}, within ${c.within} day${c.within === 1 ? "" : "s"}` : `after ${c.after}`);
  if (c.pattern) rules.push(`matches ${c.pattern}`);
  if (c.faker) rules.push(`faker ${c.faker}`);
  if (c.llm) rules.push("written by a language model");
  if (c.nullable) rules.push(c.nullRate !== undefined ? `can be empty (${Math.round(c.nullRate * 100)}%)` : "can be empty");
  return rules;
}

/** Every table with its row count and every column with its type and rules, in schema order. */
export function describeSchema(schema: DataSchemaT): TableDescription[] {
  return Object.entries(schema.tables).map(([name, t]) => ({
    name,
    rows: t.rows,
    columns: Object.entries(t.columns).map(([col, c]) => ({ name: col, type: c.type, rules: columnRules(c) })),
  }));
}

/**
 * The first `rows` rows of every table (or of `tables`), from a full deterministic run with the schema's seed (or
 * `seed`), so they are exactly the start of what `generate` writes. Columns a model writes stay empty and are listed in
 * `pending`. The whole dataset is generated, so check its size first (the CLI's `assertRowBudget`).
 */
export function sampleSchema(schema: DataSchemaT, opts: { rows?: number; seed?: number; tables?: string[] } = {}): TableSample[] {
  const n = opts.rows ?? 5;
  const data = generate(schema, { parsed: schema, seed: opts.seed, deferLlm: true });
  const model = llmColumns(schema);
  return Object.keys(schema.tables)
    .filter((t) => !opts.tables || opts.tables.includes(t))
    .map((table) => ({
      table,
      columns: Object.keys(schema.tables[table]!.columns),
      rows: (data[table] ?? []).slice(0, n),
      pending: model.filter((c) => c.table === table).map((c) => c.column),
    }));
}

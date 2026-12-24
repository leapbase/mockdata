// `mockdata describe <schema>`: the tables, their columns with each rule in plain words, and the first rows the schema
// really produces (the start of `mockdata generate` with the same seed). Model-written columns are shown empty: describe
// never calls a model.
import { parseArgs } from "node:util";
import { describeSchema, parseSchema, sampleSchema, type TableSample } from "@mockdata/core";
import { assertRowBudget } from "./confined.js";
import type { IO } from "./cli.js";
import { loadSchemaFile } from "./cli.js";

export const DESCRIBE_HELP = `mockdata describe - a schema in plain words, with sample rows

Usage:
  mockdata describe <schema.(yaml|yml|json)> [options]

Options:
  -n, --rows <n>    sample rows per table, 0 to 100 (default: 5; 0 = no sample)
  -s, --seed <n>    override the schema seed for the sample
      --json        print {seed, tables, samples} as JSON
  -h, --help        show this help

The sample rows are the first rows of "mockdata generate" with the same seed.
Columns a language model writes are left empty: describe never calls a model.
`;

const CELL_MAX = 32;

/**
 * A schema can come from anyone (a shared library entry), and its names, enum values and generated text go straight to
 * a terminal: show control characters and bidirectional overrides as visible \uXXXX codes, never as escape sequences.
 */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
export const terminalSafe = (s: string): string => s.replace(UNSAFE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);

function cellText(v: unknown, pending: boolean): string {
  if (pending) return "(model)";
  if (v === null || v === undefined) return "null";
  const s = String(v).replace(/[ \t\r\n]+/g, " ");
  return s.length > CELL_MAX ? `${s.slice(0, CELL_MAX - 1)}…` : s;
}

/** Left-aligned columns separated by two spaces. */
function grid(raw: string[][]): string {
  const rows = raw.map((r) => r.map(terminalSafe));
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => "  " + r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join("  ").trimEnd()).join("\n") + "\n";
}

function sampleText(s: TableSample): string {
  if (s.rows.length === 0) return `${terminalSafe(s.table)}: no rows\n`;
  const header = s.columns;
  const body = s.rows.map((r) => s.columns.map((c) => cellText(r[c], s.pending.includes(c))));
  return `${terminalSafe(s.table)}\n${grid([header, ...body])}`;
}

export async function runDescribe(argv: string[], io: IO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        rows: { type: "string", short: "n", default: "5" },
        seed: { type: "string", short: "s" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (e) {
    io.err(`${(e as Error).message}\n\n${DESCRIBE_HELP}`);
    return 1;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    io.out(DESCRIBE_HELP);
    return 0;
  }
  const file = positionals[0];
  if (!file || positionals.length > 1) {
    io.err(`Expected exactly one schema file\n\n${DESCRIBE_HELP}`);
    return 1;
  }
  const rows = Number(values.rows);
  if (!Number.isInteger(rows) || rows < 0 || rows > 100) {
    io.err(`Invalid --rows "${values.rows}" (expected an integer from 0 to 100)\n`);
    return 1;
  }
  let seed: number | undefined;
  if (values.seed !== undefined) {
    seed = Number(values.seed);
    if (!Number.isInteger(seed)) {
      io.err(`Invalid --seed "${values.seed}" (expected an integer)\n`);
      return 1;
    }
  }

  try {
    const schema = parseSchema(loadSchemaFile(file));
    const tables = describeSchema(schema);
    let samples: TableSample[] = [];
    if (rows > 0) {
      // The sample is the start of a full run, so the full run must fit.
      assertRowBudget(schema);
      samples = sampleSchema(schema, { rows, seed });
    }
    const usedSeed = seed ?? schema.seed ?? 1;
    if (values.json) {
      // A model-written cell is undefined in the sample; null keeps its key in JSON.
      const clean = samples.map((s) => ({ ...s, rows: s.rows.map((r) => Object.fromEntries(s.columns.map((c) => [c, r[c] === undefined ? null : r[c]]))) }));
      io.out(JSON.stringify({ seed: usedSeed, tables, samples: clean }, null, 2) + "\n");
      return 0;
    }
    let text = "";
    for (const t of tables) {
      text += `${terminalSafe(t.name)}: ${t.rows} row${t.rows === 1 ? "" : "s"}\n`;
      text += grid(t.columns.map((c) => [c.name, c.type, c.rules.join("; ")]));
      text += "\n";
    }
    if (samples.length > 0) {
      text += `First ${rows} row${rows === 1 ? "" : "s"} of each table (seed ${usedSeed}):\n\n`;
      text += samples.map(sampleText).join("\n");
    }
    io.out(text);
    return 0;
  } catch (e) {
    const err = e as Error;
    io.err(`${err.name === "Error" ? "" : err.name + ": "}${err.message}\n`);
    return 1;
  }
}

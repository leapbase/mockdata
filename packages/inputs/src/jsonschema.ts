import { compilePattern } from "@mockdata/core";
import {
  breakRefCycles,
  DEFAULT_ROWS,
  fakerHint,
  finalize,
  foreignKeyBase,
  guessParent,
  nameTokens,
  singularTokens,
  InferError,
  safeColumnName,
  safeTableName,
  uniqueName,
  type ColumnDoc,
  type InferOptions,
  type InferResult,
  type KeyInfo,
  type SchemaDoc,
} from "./common.js";

type Json = Record<string, any>;

/** Resolve a local "#/a/b" JSON pointer. */
function resolveRef(doc: Json, ref: string): Json {
  if (!ref.startsWith("#/")) throw new InferError(`Only local $refs are supported (got "${ref}")`);
  let node: any = doc;
  for (const part of ref.slice(2).split("/")) {
    node = node?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  if (node === undefined || typeof node !== "object") throw new InferError(`Unresolvable $ref "${ref}"`);
  return node;
}

const MAX_EXPANSIONS = 200_000;
/** flatten() calls spent per document. */
const expansions = new WeakMap<Json, number>();

/** Follow $ref chains and merge allOf into one schema with combined properties/required. */
function flatten(doc: Json, schema: Json, depth = 0): Json {
  if (depth > 20) throw new InferError("$ref/allOf nesting is too deep (cycle?)");
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) throw new InferError("A schema in the document is not an object");
  // The depth limit bounds how deep this goes, not how much work it does: nine levels of allOf with eight $refs
  // each (under 2 KB) is 134 million expansions.
  const spent = (expansions.get(doc) ?? 0) + 1;
  if (spent > MAX_EXPANSIONS) throw new InferError("The document expands $ref/allOf too many times to process");
  expansions.set(doc, spent);
  if (schema.$ref) return flatten(doc, { ...resolveRef(doc, schema.$ref), ...omit(schema, "$ref") }, depth + 1);
  if (!Array.isArray(schema.allOf)) return schema;
  const merged: Json = { ...omit(schema, "allOf"), properties: { ...schema.properties }, required: Array.isArray(schema.required) ? [...schema.required] : [] };
  for (const part of schema.allOf) {
    const p = flatten(doc, part, depth + 1);
    Object.assign(merged.properties, p.properties);
    if (Array.isArray(p.required)) merged.required.push(...p.required);
    for (const [k, v] of Object.entries(p)) if (!["properties", "required", "allOf"].includes(k) && merged[k] === undefined) merged[k] = v;
  }
  return merged;
}

function patternSupported(pattern: string): boolean {
  if (pattern.length > 200) return false;
  try {
    compilePattern(pattern);
    return true;
  } catch {
    return false;
  }
}

function omit(o: Json, key: string): Json {
  const { [key]: _drop, ...rest } = o;
  return rest;
}

const isObjectSchema = (s: Json) => (s.type === "object" || s.properties !== undefined) && s.properties && Object.keys(s.properties).length > 0;

interface Converted {
  column?: ColumnDoc;
  nullable: boolean;
  skipReason?: string;
}

/** Convert one property schema into a column (or explain why it was skipped). */
function convertProperty(doc: Json, prop: Json): Converted {
  let s = flatten(doc, prop);
  let nullable = s.nullable === true;

  // anyOf/oneOf with null (Pydantic Optional[X], OpenAPI 3.1): peel null off.
  for (const key of ["anyOf", "oneOf"] as const) {
    if (!Array.isArray(s[key])) continue;
    const parts = s[key].map((p: Json) => flatten(doc, p));
    const nonNull = parts.filter((p: Json) => p.type !== "null");
    if (nonNull.length !== parts.length) nullable = true;
    if (nonNull.length !== 1) return { nullable, skipReason: `${key} with ${nonNull.length} alternatives` };
    s = { ...omit(omit(s, key), "nullable"), ...nonNull[0] };
  }

  let type = s.type;
  if (Array.isArray(type)) {
    if (type.includes("null")) nullable = true;
    const rest = type.filter((t: string) => t !== "null");
    if (rest.length !== 1) return { nullable, skipReason: `union type [${type.join(", ")}]` };
    type = rest[0];
  }

  if (s.const !== undefined) s = { ...s, enum: [s.const] };
  if (Array.isArray(s.enum)) {
    const values = s.enum.filter((v: unknown) => v !== null);
    if (values.length !== s.enum.length) nullable = true;
    if (values.length > 0 && values.every((v: unknown) => ["string", "number", "boolean"].includes(typeof v))) {
      const allInts = values.every((v: unknown) => Number.isInteger(v));
      const t = typeof values[0] === "string" ? "string" : typeof values[0] === "boolean" ? "boolean" : allInts ? "integer" : "float";
      return { nullable, column: { type: t, enum: values } };
    }
  }

  if (type === "array" || type === "object" || s.properties) {
    return { nullable, skipReason: type === "array" ? "array" : "nested object" };
  }
  if (type === undefined) return { nullable, skipReason: "no type" };

  const column: ColumnDoc = { type: "string" };
  switch (type) {
    case "integer":
      column.type = "integer";
      break;
    case "number":
      column.type = "float";
      break;
    case "boolean":
      column.type = "boolean";
      break;
    case "string": {
      const fmt = s.format;
      if (fmt === "date") column.type = "date";
      else if (fmt === "date-time") column.type = "datetime";
      else if (fmt === "uuid") column.type = "uuid";
      else if (fmt === "email") column.type = "email";
      break;
    }
    default:
      return { nullable, skipReason: `type "${String(type)}"` };
  }
  if ((column.type === "integer" || column.type === "float") && typeof s.minimum === "number") column.min = s.minimum;
  if ((column.type === "integer" || column.type === "float") && typeof s.maximum === "number") column.max = s.maximum;
  if (column.type === "string" && typeof s.pattern === "string") {
    // The generator builds strings from the regex body; anchors are implied.
    column.pattern = s.pattern.replace(/^\^/, "").replace(/\$$/, "");
  }
  if (typeof s["x-mockdata-ref"] === "string") column.ref = s["x-mockdata-ref"];
  return { nullable, column };
}

/**
 * Turn a JSON Schema document (including Pydantic's model_json_schema output)
 * or an OpenAPI 3.x / Swagger 2 spec into a mockdata schema. Every object
 * schema with properties becomes a table.
 *
 * Relationships are inferred (JSON Schema has no foreign keys): a property
 * named `<thing>_id` / `<thing>Id` becomes a foreign key to the table named
 * <thing> (or its plural) when that table has a same-typed `id`. Add
 * `x-mockdata-ref: "table.column"` on a property to be explicit, and `x-rows`
 * on a schema to choose its row count.
 */
export function fromJsonSchema(doc: Json, opts: InferOptions = {}): InferResult {
  if (doc === null || typeof doc !== "object") throw new InferError("Expected a JSON Schema or OpenAPI document (an object)");
  expansions.set(doc, 0);
  try {
    return convertDocument(doc, opts);
  } catch (e) {
    // A document with the wrong shape somewhere (`required: 5`, a null definition) is bad input, not a crash.
    if (e instanceof TypeError || e instanceof RangeError) throw new InferError("The document is not a well-formed JSON Schema or OpenAPI document");
    throw e;
  }
}

function convertDocument(doc: Json, opts: InferOptions): InferResult {
  const warnings: string[] = [];

  // Collect candidate table schemas by name.
  const candidates: [string, Json][] = [];
  if (doc.openapi || doc.swagger) {
    const defs = doc.components?.schemas ?? doc.definitions;
    if (!defs) throw new InferError("OpenAPI document has no components.schemas");
    candidates.push(...Object.entries<Json>(defs));
  } else {
    for (const [name, s] of Object.entries<Json>({ ...doc.definitions, ...doc.$defs })) candidates.push([name, s]);
    if (isObjectSchema(flatten(doc, doc))) candidates.unshift([doc.title ?? "root", omit(omit(doc, "$defs"), "definitions")]);
  }

  const schema: SchemaDoc = { tables: {} };
  const tableNames = new Set<string>();
  const required = new Map<string, Set<string>>();
  for (const [rawName, raw] of candidates) {
    const flat = flatten(doc, raw);
    if (!isObjectSchema(flat)) continue;
    const tname = uniqueName(safeTableName(rawName), tableNames);
    const req = new Set<string>(Array.isArray(flat.required) ? flat.required : []);
    required.set(tname, req);
    const columns: Record<string, ColumnDoc> = {};
    const colNames = new Set<string>();
    for (const [rawCol, prop] of Object.entries<Json>(flat.properties)) {
      const conv = convertProperty(doc, prop);
      if (!conv.column) {
        warnings.push(`${tname}.${rawCol}: skipped (${conv.skipReason})`);
        continue;
      }
      const cname = uniqueName(safeColumnName(rawCol), colNames);
      const col = conv.column;
      if (typeof col.pattern === "string" && !patternSupported(col.pattern)) {
        warnings.push(`${tname}.${rawCol}: pattern "${col.pattern.slice(0, 60)}" uses regex syntax the generator cannot produce; dropped`);
        delete col.pattern;
      }
      const isKey = rawCol.toLowerCase() === "id" && ["integer", "uuid", "string"].includes(col.type) && !col.enum;
      if (isKey) {
        col.primaryKey = true;
        delete col.min;
        delete col.max;
        delete col.pattern;
      } else if (conv.nullable || !req.has(rawCol)) {
        col.nullable = true;
      }
      columns[cname] = col;
    }
    if (Object.keys(columns).length === 0) continue;
    schema.tables[tname] = { rows: Number.isInteger(flat["x-rows"]) ? flat["x-rows"] : (opts.rows ?? DEFAULT_ROWS), columns };
  }
  if (Object.keys(schema.tables).length === 0) throw new InferError("No object schemas with properties found");

  // Primary keys beyond a bare `id`: person_id on Person, measurement_id on
  // MeasurementHba1c. A candidate another table name-claims (user_id on
  // UserProfile, with a User table present) is a foreign key, not a key.
  const provisionalKeys = new Map<string, KeyInfo>();
  for (const [tname, t] of Object.entries(schema.tables)) {
    const pk = Object.entries(t.columns).find(([, c]) => c.primaryKey);
    provisionalKeys.set(tname, { key: pk ? { column: pk[0], type: pk[1].type } : undefined });
  }
  for (const [tname, t] of Object.entries(schema.tables)) {
    if (Object.values(t.columns).some((c) => c.primaryKey)) continue;
    const tableTokens = singularTokens(tname);
    let best: { column: string; score: number } | undefined;
    let position = 0;
    for (const [cname, col] of Object.entries(t.columns)) {
      position++;
      if (!["integer", "uuid", "string"].includes(col.type) || col.enum || col.ref || col.nullable) continue;
      const base = foreignKeyBase(cname);
      const baseTokens = base ? nameTokens(base) : [];
      let score = 0;
      if (base && baseTokens.join("_") === tableTokens.join("_")) score = 95;
      else if (base && baseTokens.length > 0 && tableTokens.some((_, i) => baseTokens.every((tok, j) => tableTokens[i + j] === tok))) score = 60;
      else if (["pk", "key", "uid", "guid", "uuid", "row_id", "record_id"].includes(cname.toLowerCase())) score = 55;
      else if (base && position === 1) score = 40;
      if (score === 0) continue;
      if (guessParent(cname, col.type, tname, provisionalKeys)) continue;
      if (!best || score > best.score) best = { column: cname, score };
    }
    if (best) {
      const col = t.columns[best.column]!;
      col.primaryKey = true;
      delete col.min;
      delete col.max;
      delete col.pattern;
      delete col.enum;
    }
  }

  // Faker hints for plain string columns.
  for (const [tname, t] of Object.entries(schema.tables)) {
    for (const [cname, col] of Object.entries(t.columns)) {
      if (col.type === "string" && !col.enum && !col.pattern && !col.ref && !col.primaryKey) {
        const hint = fakerHint(tname, cname);
        if (hint) col.faker = hint;
      }
    }
  }

  // Foreign keys from naming conventions.
  const keys = new Map<string, KeyInfo>();
  for (const [tname, t] of Object.entries(schema.tables)) {
    const pk = Object.entries(t.columns).find(([, c]) => c.primaryKey);
    keys.set(tname, { key: pk ? { column: pk[0], type: pk[1].type } : undefined });
  }
  for (const [tname, t] of Object.entries(schema.tables)) {
    for (const [cname, col] of Object.entries(t.columns)) {
      if (col.primaryKey) continue;
      if (!col.ref) {
        const parent = guessParent(cname, col.type, tname, keys);
        if (parent) col.ref = `${parent.table}.${parent.column}`;
      }
      if (col.ref) {
        delete col.min;
        delete col.max;
        delete col.enum;
        delete col.faker;
        delete col.pattern;
      }
      if (typeof col.ref === "string" && col.ref.split(".")[0] === tname && !col.nullable) {
        col.nullable = true;
        warnings.push(`${tname}.${cname}: self-referencing foreign key made nullable (the first row has no parent)`);
      }
    }
  }
  breakRefCycles(schema, warnings);
  return finalize(schema, warnings);
}

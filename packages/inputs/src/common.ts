import { CycleError, parseSchema, planGeneration, SchemaError } from "@mockdata/core";

/** A schema as plain data, ready to serialise to YAML/JSON. */
export type SchemaDoc = { tables: Record<string, TableDoc> };
export type TableDoc = { rows: number; columns: Record<string, ColumnDoc> };
export type ColumnDoc = Record<string, unknown> & { type: string };

export interface InferResult {
  schema: SchemaDoc;
  /** Things that were skipped, guessed or approximated; worth a human look. */
  warnings: string[];
}

export interface InferOptions {
  /** Rows per table in the generated schema (default: 100, or the sample size for sample data). */
  rows?: number;
}

export class InferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InferError";
  }
}

export const DEFAULT_ROWS = 100;

/** Table names double as file names; force them into the core alphabet. */
export function safeTableName(raw: string): string {
  let s = raw.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  if (s === "") s = "table";
  if (!/^[A-Za-z_]/.test(s)) s = `t_${s}`;
  return s;
}

/** Column names may not contain "." (refs and `after` split on it) or whitespace. */
export function safeColumnName(raw: string): string {
  const s = raw.trim().replace(/[.\s]+/g, "_");
  return s === "" ? "column" : s;
}

/** Make names unique by suffixing _2, _3, ... */
export function uniqueName(name: string, taken: Set<string>): string {
  let out = name;
  for (let i = 2; taken.has(out); i++) out = `${name}_${i}`;
  taken.add(out);
  return out;
}

export const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

const IRREGULAR_SINGULARS: Record<string, string> = {
  people: "person",
  men: "man",
  women: "woman",
  children: "child",
  feet: "foot",
  teeth: "tooth",
  geese: "goose",
  mice: "mouse",
  analyses: "analysis",
  crises: "crisis",
  diagnoses: "diagnosis",
  indices: "index",
  matrices: "matrix",
  vertices: "vertex",
  criteria: "criterion",
  phenomena: "phenomenon",
  statuses: "status",
  buses: "bus",
  aliases: "alias",
  biases: "bias",
  canvases: "canvas",
  atlases: "atlas",
  lenses: "lens",
  gases: "gas",
  heroes: "hero",
  potatoes: "potato",
  tomatoes: "tomato",
  leaves: "leaf",
  shelves: "shelf",
  wolves: "wolf",
  halves: "half",
  calves: "calf",
  selves: "self",
  lives: "life",
  wives: "wife",
  knives: "knife",
};

/** Words that end in "s" but are already singular (or uncountable). */
const SINGULAR_S_WORDS = new Set([
  "status", "bus", "alias", "bias", "canvas", "atlas", "lens", "gas", "analysis", "crisis", "diagnosis",
  "series", "species", "news", "equipment", "information", "metadata", "data",
]);

function singularWord(word: string): string {
  if (IRREGULAR_SINGULARS[word]) return IRREGULAR_SINGULARS[word]!;
  if (SINGULAR_S_WORDS.has(word)) return word;
  // studies -> study, categories -> category (but not "series"/"species", above)
  if (word.endsWith("ies") && word.length > 3) return word.slice(0, -3) + "y";
  // classes/boxes/churches/dishes -> class/box/church/dish: the stem itself
  // ends in a sibilant, so the plural added "es". Crucially this is NOT the
  // rule for cases/responses/licenses, whose stem ends in "e" and which only
  // added "s" (case/response/license) — the old /(ses|...)$/ rule turned
  // "cases" into "cas" and lost every case_id foreign key.
  if (/(ss|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 1) return word.slice(0, -1);
  return word;
}

/** Split a table/column name into lowercase word tokens ("rawMaterial_lots" -> ["raw", "material", "lots"]). */
export function nameTokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Singular form, applied to the last word: "cases" -> "case", "raw_material_lots" -> "raw_material_lot". */
export function singular(name: string): string {
  const tokens = nameTokens(name);
  if (tokens.length === 0) return name.toLowerCase();
  tokens[tokens.length - 1] = singularWord(tokens[tokens.length - 1]!);
  return tokens.join("_");
}

/** Tokens of a table name with the last one singularised: "stability_studies" -> ["stability", "study"]. */
export function singularTokens(name: string): string[] {
  const tokens = nameTokens(name);
  if (tokens.length > 0) tokens[tokens.length - 1] = singularWord(tokens[tokens.length - 1]!);
  return tokens;
}

/** "customer_id" / "customerId" / "CustomerID" / "customer_key" -> "customer". */
export function foreignKeyBase(column: string): string | undefined {
  const m = /^(.+?)(?:_id|_uuid|_key|_ref|_fk|Id|ID|Uuid|UUID|Key|Ref)$/.exec(column);
  return m ? m[1] : undefined;
}

export interface KeyInfo {
  /** Primary-key (or unique) column other tables may reference, and its type. */
  key?: { column: string; type: string };
  /** Every referencable (primary-key or unique) column, when the caller knows them. */
  keys?: { column: string; type: string }[];
}

/** Bases that name a hierarchy link within the same entity: parent_id, predecessor_id, ... */
export const SELF_REF_BASES = new Set(["parent", "predecessor", "successor", "ancestor", "reports_to", "reportsto"]);
/** Roles whose holder is a person in the same population when the column sits on a person table. */
export const HIERARCHY_ROLES = new Set(["manager", "supervisor", "mentor", "boss", "head", "chief"]);
/** Roles that point at some person table (employees/users/...) when there is no name-matched table. */
export const PERSON_ROLES = new Set([
  ...HIERARCHY_ROLES,
  "owner", "author", "creator", "assignee", "approver", "reviewer", "editor", "reporter",
  "requester", "submitter", "handler", "operator", "prescriber", "attending", "clinician",
]);
/** Singular table-name words that hold people. */
export const PERSON_TABLE_WORDS = new Set([
  "employee", "user", "person", "staff", "member", "contact", "author", "owner", "client", "customer",
  "patient", "student", "teacher", "profile", "account", "provider", "doctor", "physician", "worker",
  "participant", "subject", "vendor", "supplier",
]);

export function isPersonTable(table: string): boolean {
  const tokens = singularTokens(table);
  return tokens.length > 0 && PERSON_TABLE_WORDS.has(tokens[tokens.length - 1]!);
}

/** Common naming variants for the same entity; a <thing>_id may use any of them. */
const SYNONYM_GROUPS: string[][] = [
  ["customer", "client"],
  ["employee", "staff", "worker"],
  ["user", "member"],
  ["doctor", "physician", "clinician", "provider", "practitioner", "prescriber", "attending"],
  ["subject", "participant", "patient"],
  ["vendor", "supplier"],
  ["company", "organization", "organisation", "firm", "business"],
  ["department", "division", "team", "unit"],
  ["site", "location", "facility", "branch", "store"],
  ["author", "writer"],
  ["study", "trial", "protocol"],
  ["case", "incident", "ticket"],
  ["product", "item"],
  ["category", "group"],
  ["country", "nation"],
];

function synonymsOf(word: string): Set<string> {
  const out = new Set<string>();
  for (const group of SYNONYM_GROUPS) if (group.includes(word)) for (const w of group) if (w !== word) out.add(w);
  return out;
}

const tokensEqual = (a: string[], b: string[]) => a.length === b.length && a.every((t, i) => t === b[i]);
const isSuffix = (suffix: string[], of: string[]) =>
  suffix.length > 0 && suffix.length < of.length && tokensEqual(suffix, of.slice(of.length - suffix.length));

export interface ParentGuess {
  table: string;
  column: string;
  /** Lower is stronger name evidence: 0 exact, 1 shared key name, 2 suffix, 3 synonym, 4 self/role. */
  tier: number;
  /** Within the role tier, 0 for the population the role normally belongs to (a manager is an employee, not a user). */
  preference?: number;
}

/**
 * Rank the tables a column name points at, by name evidence alone (no values).
 * Tiers, strongest first: exact singular table name (customer_id -> customers,
 * case_id -> cases); the column shares the parent key's name (USUBJID ->
 * DM.USUBJID, person_id -> person.person_id); a token-suffix match either way
 * (lot_id -> raw_material_lots, billing_customer_id -> customers,
 * customer_code -> customers.code); a synonym (client_id -> customers); and
 * hierarchy/person roles (manager_id on employees -> itself, head_id on
 * departments -> the one person table). Callers with sample values should
 * re-rank these with value containment; name-only callers should take the
 * best tier only when it is unambiguous.
 */
export function parentCandidates(
  column: string,
  columnType: string,
  ownTable: string,
  tables: Map<string, KeyInfo>,
): ParentGuess[] {
  // A bare role column ("manager", "parent", "reports_to") is its own base.
  const bareRole = SELF_REF_BASES.has(nameTokens(column).join("_")) || PERSON_ROLES.has(nameTokens(column).at(-1) ?? "");
  const base = foreignKeyBase(column) ?? (bareRole ? column : undefined);
  const baseTokens = base ? nameTokens(base) : [];
  const columnTokens = nameTokens(column);
  const out: ParentGuess[] = [];
  const role = baseTokens.length > 0 ? baseTokens[baseTokens.length - 1]! : undefined;
  const joinedBase = baseTokens.join("_");

  for (const [name, info] of tables) {
    const keys = (info.keys ?? (info.key ? [info.key] : [])).filter((k) => k.type === columnType);
    if (keys.length === 0) continue;
    const tableTokens = singularTokens(name);
    const primary = keys.find((k) => info.key && k.column === info.key.column) ?? keys[0]!;
    const push = (tier: number, key = primary, preference?: number) => out.push({ table: name, column: key.column, tier, preference });

    if (name === ownTable) {
      // Self-reference by name: parent_id anywhere, manager_id/head_id on a
      // person table, or a qualified own name (parent_category_id on categories).
      if (base && SELF_REF_BASES.has(joinedBase)) push(4);
      else if (base && baseTokens.length === 1 && HIERARCHY_ROLES.has(role!) && isPersonTable(name)) push(4);
      else if (base && isSuffix(tableTokens, baseTokens)) push(2);
      continue;
    }
    if (base && tokensEqual(baseTokens, tableTokens)) {
      push(0);
      continue;
    }
    // Shared key column name: USUBJID in EX points at the table where USUBJID
    // is the key. Only for id-like names, so shared "name"/"status" never link.
    const shared = keys.find((k) => k.column === column);
    if (shared && (base || /^(sku|code|key|uuid)$/i.test(column))) {
      push(1, shared);
      continue;
    }
    if (base && (isSuffix(baseTokens, tableTokens) || isSuffix(tableTokens, baseTokens))) {
      push(2);
      continue;
    }
    // customer_code -> customers.code: column is <table>_<key column>.
    const byKeyName = keys.find((k) => {
      const keyTokens = nameTokens(k.column);
      return (
        keyTokens.length < columnTokens.length &&
        tokensEqual(keyTokens, columnTokens.slice(columnTokens.length - keyTokens.length)) &&
        (tokensEqual(columnTokens.slice(0, columnTokens.length - keyTokens.length), tableTokens) ||
          isSuffix(columnTokens.slice(0, columnTokens.length - keyTokens.length), tableTokens) ||
          isSuffix(tableTokens, columnTokens.slice(0, columnTokens.length - keyTokens.length)))
      );
    });
    if (byKeyName) {
      push(2, byKeyName);
      continue;
    }
    if (base && role && tableTokens.length > 0) {
      const lastTable = tableTokens[tableTokens.length - 1]!;
      const synonym = synonymsOf(role);
      // client_id -> customers; billing_client_id -> customers (last base token).
      if (synonym.has(lastTable) && (baseTokens.length === 1 || tableTokens.length === 1)) {
        push(3);
        continue;
      }
      if (PERSON_ROLES.has(role) && isPersonTable(name)) {
        const preferred =
          (["manager", "supervisor", "boss", "head", "chief"].includes(role) && ["employee", "staff", "worker"].includes(lastTable)) ||
          (role === "mentor" && ["employee", "staff", "teacher"].includes(lastTable)) ||
          (["prescriber", "attending", "clinician"].includes(role) && ["provider", "doctor", "physician", "clinician"].includes(lastTable));
        push(4, primary, preferred ? 0 : 1);
      }
    }
  }
  return out.sort((a, b) => a.tier - b.tier || (a.preference ?? 1) - (b.preference ?? 1));
}

/**
 * Find the table a `<thing>_id` column most likely points at, by name alone.
 * Returns a guess only when the strongest tier has exactly one candidate:
 * lot_id with both raw_material_lots and finished_lots present is ambiguous
 * without values to disambiguate, and a wrong ref is worse than none.
 */
export function guessParent(
  column: string,
  columnType: string,
  ownTable: string,
  tables: Map<string, KeyInfo>,
): { table: string; column: string } | undefined {
  const candidates = parentCandidates(column, columnType, ownTable, tables);
  if (candidates.length === 0) return undefined;
  const best = candidates[0]!;
  const rivals = candidates.filter((c) => c.tier === best.tier && c.table !== best.table);
  // A self-reference at the role tier beats other person tables at the same
  // tier (manager_id on employees is an employee, even if users also exist).
  if (rivals.length > 0 && best.tier === 4) {
    const self = candidates.find((c) => c.tier === 4 && c.table === ownTable);
    if (self) return { table: self.table, column: self.column };
    const preferred = candidates.filter((c) => c.tier === 4 && c.preference === 0);
    if (preferred.length === 1) return { table: preferred[0]!.table, column: preferred[0]!.column };
  }
  if (rivals.length > 0) return undefined;
  return { table: best.table, column: best.column };
}

/**
 * A cycle of non-nullable foreign keys cannot be generated in any order; the
 * original schema must have had one nullable edge (its sample may simply
 * contain no nulls, e.g. departments.head_id with nullRate 0). Make the most
 * plausibly-optional edge of each cycle nullable: hierarchy/role names first,
 * then edges from the smaller table into the larger.
 */
export function breakRefCycles(
  schema: SchemaDoc,
  warnings: string[],
  optionalScore?: (table: string, column: string, parentTable: string) => number,
): void {
  for (;;) {
    const edges: { table: string; column: string; parent: string }[] = [];
    for (const [tname, t] of Object.entries(schema.tables)) {
      for (const [cname, col] of Object.entries(t.columns)) {
        if (typeof col.ref !== "string" || col.nullable) continue;
        const parent = col.ref.split(".")[0]!;
        if (parent !== tname && schema.tables[parent]) edges.push({ table: tname, column: cname, parent });
      }
    }
    // Find one cycle by DFS over table -> parent edges.
    const byTable = new Map<string, typeof edges>();
    for (const e of edges) byTable.set(e.table, [...(byTable.get(e.table) ?? []), e]);
    let cycle: typeof edges | undefined;
    const state = new Map<string, "visiting" | "done">();
    const stack: typeof edges = [];
    const visit = (table: string): boolean => {
      state.set(table, "visiting");
      for (const e of byTable.get(table) ?? []) {
        if (state.get(e.parent) === "visiting") {
          const at = stack.findIndex((s) => s.table === e.parent);
          cycle = [...stack.slice(at < 0 ? 0 : at), e];
          return true;
        }
        if (!state.has(e.parent)) {
          stack.push(e);
          if (visit(e.parent)) return true;
          stack.pop();
        }
      }
      state.set(table, "done");
      return false;
    };
    for (const tname of Object.keys(schema.tables)) {
      if (!state.has(tname) && visit(tname)) break;
    }
    if (!cycle) return;
    const score = (e: (typeof edges)[number]) => {
      let s = optionalScore?.(e.table, e.column, e.parent) ?? 0;
      const base = foreignKeyBase(e.column);
      const role = base ? nameTokens(base).at(-1) : undefined;
      if (base && (SELF_REF_BASES.has(nameTokens(base).join("_")) || (role && PERSON_ROLES.has(role)))) s += 4;
      if ((schema.tables[e.table]?.rows ?? 0) < (schema.tables[e.parent]?.rows ?? 0)) s += 2;
      return s;
    };
    const chosen = [...cycle].sort((a, b) => score(b) - score(a))[0]!;
    const col = schema.tables[chosen.table]!.columns[chosen.column]!;
    col.nullable = true;
    if (typeof col.nullRate !== "number") col.nullRate = 0.01;
    warnings.push(
      `${chosen.table}.${chosen.column}: made nullable (its foreign key closes a cycle; the first rows have no parent yet)`,
    );
  }
}

const PERSON_TABLES = /^(customer|user|person|people|employee|contact|member|author|patient|student|teacher|owner|client|lead|account|profile)s?$/;

/** Faker path for common columns, by name. Returns undefined when there is no confident match. */
export function fakerHint(table: string, column: string): string | undefined {
  const c = normalize(column);
  const byName: Record<string, string> = {
    fullname: "person.fullName",
    firstname: "person.firstName",
    givenname: "person.firstName",
    lastname: "person.lastName",
    surname: "person.lastName",
    familyname: "person.lastName",
    jobtitle: "person.jobTitle",
    city: "location.city",
    country: "location.country",
    state: "location.state",
    zip: "location.zipCode",
    zipcode: "location.zipCode",
    postalcode: "location.zipCode",
    address: "location.streetAddress",
    streetaddress: "location.streetAddress",
    street: "location.streetAddress",
    phone: "phone.number",
    phonenumber: "phone.number",
    mobile: "phone.number",
    telephone: "phone.number",
    company: "company.name",
    companyname: "company.name",
    organization: "company.name",
    url: "internet.url",
    website: "internet.url",
    username: "internet.username",
    productname: "commerce.productName",
    description: "lorem.sentence",
    summary: "lorem.sentence",
    comment: "lorem.sentence",
    notes: "lorem.sentence",
    bio: "lorem.sentence",
  };
  if (byName[c]) return byName[c];
  if (c === "name" && PERSON_TABLES.test(normalize(table))) return "person.fullName";
  return undefined;
}

/**
 * Last step for every loader: confirm the result is a schema mockdata accepts
 * and can order, turning any problem into a warning so the user still gets
 * the file to fix by hand.
 */
export function finalize(schema: SchemaDoc, warnings: string[]): InferResult {
  try {
    const parsed = parseSchema(schema);
    planGeneration(parsed);
  } catch (e) {
    if (e instanceof SchemaError || e instanceof CycleError) {
      warnings.push(`The inferred schema does not validate as-is: ${e.message}`);
    } else {
      throw e;
    }
  }
  return { schema, warnings };
}

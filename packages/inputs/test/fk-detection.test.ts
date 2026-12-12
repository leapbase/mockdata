import { describe, expect, it } from "vitest";
import { generate } from "@mockdata/core";
import { fromJsonSchema, guessParent, inferFromSamples, singular, type KeyInfo } from "../src/index.js";

const rows = <T,>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));
const columns = (tables: Record<string, Record<string, unknown>[]>, table: string) =>
  inferFromSamples(tables).schema.tables[table]!.columns;

describe("singular", () => {
  it("handles -ses plurals whose stem ends in e, and sibilant plurals", () => {
    expect(singular("cases")).toBe("case");
    expect(singular("responses")).toBe("response");
    expect(singular("licenses")).toBe("license");
    expect(singular("classes")).toBe("class");
    expect(singular("batches")).toBe("batch");
    expect(singular("statuses")).toBe("status");
    expect(singular("studies")).toBe("study");
    expect(singular("pharmacies")).toBe("pharmacy");
    expect(singular("people")).toBe("person");
    expect(singular("equipment")).toBe("equipment");
    expect(singular("raw_material_lots")).toBe("raw_material_lot");
    expect(singular("stability_studies")).toBe("stability_study");
  });
});

describe("inferFromSamples: foreign keys beyond exact naming", () => {
  it("links case_id to cases, lot_id to raw_material_lots and study_id to stability_studies", () => {
    const c = columns(
      {
        cases: rows(60, (i) => ({ id: i + 1 })),
        reactions: rows(180, (i) => ({ id: i + 1, case_id: (i % 60) + 1 })),
        raw_material_lots: rows(20, (i) => ({ id: i + 1 })),
        batch_materials: rows(200, (i) => ({ id: i + 1, lot_id: (i % 20) + 1 })),
        stability_studies: rows(25, (i) => ({ id: i + 1 })),
        stability_results: rows(150, (i) => ({ id: i + 1, study_id: (i % 25) + 1 })),
      },
      "reactions",
    );
    expect(c.case_id).toMatchObject({ ref: "cases.id" });
    const tables = {
      raw_material_lots: rows(20, (i) => ({ id: i + 1 })),
      batch_materials: rows(200, (i) => ({ id: i + 1, lot_id: (i % 20) + 1 })),
      stability_studies: rows(25, (i) => ({ id: i + 1 })),
      stability_results: rows(150, (i) => ({ id: i + 1, study_id: (i % 25) + 1 })),
    };
    expect(columns(tables, "batch_materials").lot_id).toMatchObject({ ref: "raw_material_lots.id" });
    expect(columns(tables, "stability_results").study_id).toMatchObject({ ref: "stability_studies.id" });
  });

  it("disambiguates same-suffix parents by value coverage, and claims neither when truly ambiguous", () => {
    const usage = rows(200, (i) => ({ id: i + 1, lot_id: (i % 20) + 1 }));
    const clear = columns(
      { raw_material_lots: rows(20, (i) => ({ id: i + 1 })), finished_lots: rows(80, (i) => ({ id: i + 1 })), usage },
      "usage",
    );
    expect(clear.lot_id).toMatchObject({ ref: "raw_material_lots.id" });
    const ambiguous = columns(
      { raw_material_lots: rows(20, (i) => ({ id: i + 1 })), finished_lots: rows(20, (i) => ({ id: i + 1 })), usage },
      "usage",
    );
    expect(ambiguous.lot_id!.ref).toBeUndefined();
  });

  it("links shared key columns to their source table, not to a copy", () => {
    const tables = {
      DM: rows(40, (i) => ({ STUDYID: "ABC101", USUBJID: `ABC101-${1000000 + i}`, AGE: 30 + (i % 40) })),
      EX: rows(100, (i) => ({ USUBJID: `ABC101-${1000000 + (i % 40)}`, EXDOSE: 10 })),
      DS: rows(40, (i) => ({ USUBJID: `ABC101-${1000000 + i}`, DSDECOD: "COMPLETED" })),
      ADSL: rows(40, (i) => ({ USUBJID: `ABC101-${1000000 + i}`, SAFFL: "Y" })),
    };
    const { schema } = inferFromSamples(tables);
    expect(schema.tables.DM!.columns.USUBJID!.ref).toBeUndefined();
    expect(schema.tables.DM!.columns.USUBJID).toMatchObject({ unique: true });
    expect(schema.tables.EX!.columns.USUBJID).toMatchObject({ ref: "DM.USUBJID" });
    expect(schema.tables.DS!.columns.USUBJID).toMatchObject({ ref: "DM.USUBJID", unique: true });
    expect(schema.tables.ADSL!.columns.USUBJID).toMatchObject({ ref: "DM.USUBJID", unique: true });
  });

  it("does not link shared identifier columns whose values do not overlap", () => {
    const tables = {
      manufacturers: rows(30, (i) => ({ id: i + 1, gln: `1111111111${100 + i}` })),
      wholesalers: rows(30, (i) => ({ id: i + 1, gln: `2222222222${100 + i}` })),
      pharmacies: rows(30, (i) => ({ id: i + 1, gln: `3333333333${100 + i}` })),
    };
    const { schema } = inferFromSamples(tables);
    for (const t of Object.values(schema.tables)) expect(t.columns.gln!.ref).toBeUndefined();
  });

  it("finds self-references and role references, breaking the cycle on the optional edge", () => {
    const tables = {
      departments: rows(10, (i) => ({ id: i + 1, head_id: (i % 40) + 1 })),
      employees: rows(40, (i) => ({ id: i + 1, department_id: (i % 10) + 1, manager_id: i < 3 ? null : (i % 12) + 1 })),
      categories: rows(50, (i) => ({ id: i + 1, parent_id: i === 0 ? null : (i % 10) + 1 })),
    };
    const { schema } = inferFromSamples(tables);
    expect(schema.tables.employees!.columns.manager_id).toMatchObject({ ref: "employees.id", nullable: true });
    expect(schema.tables.categories!.columns.parent_id).toMatchObject({ ref: "categories.id", nullable: true });
    // head_id closes departments -> employees -> departments; it, not
    // department_id, is the edge that must be nullable to generate at all.
    expect(schema.tables.departments!.columns.head_id).toMatchObject({ ref: "employees.id", nullable: true });
    expect(schema.tables.employees!.columns.department_id!.nullable).toBeUndefined();
    expect(() => generate(schema)).not.toThrow();
  });

  it("uses value containment for name mismatches, with guards against coincidental integer ranges", () => {
    const tables = {
      providers: rows(30, (i) => ({ id: i + 1 })),
      patients: rows(300, (i) => ({ id: i + 1, age_years: 20 + (i % 60) })),
      prescriptions: rows(300, (i) => ({
        id: i + 1,
        prescriber_id: (i % 30) + 1,
        dose_mg: (i % 50) + 1,
        concept_id: 8500 + (i % 4),
        planned_months: [6, 12, 24, 36][i % 4],
      })),
    };
    const c = columns(tables, "prescriptions");
    expect(c.prescriber_id).toMatchObject({ ref: "providers.id" });
    expect(c.dose_mg!.ref).toBeUndefined();
    expect(c.concept_id!.ref).toBeUndefined();
    expect(c.planned_months!.ref).toBeUndefined();
    expect(columns(tables, "patients").age_years!.ref).toBeUndefined();
  });

  it("links qualified, synonym and key-column names", () => {
    const tables = {
      customers: rows(40, (i) => ({ id: i + 1, code: `CUST-${100 + i}` })),
      users: rows(50, (i) => ({ id: i + 1, email: `user${i}@example.com` })),
      orders: rows(160, (i) => ({ id: i + 1, billing_customer_id: (i % 40) + 1, client_id: (i % 40) + 1 })),
      invoices: rows(120, (i) => ({ id: i + 1, customer_code: `CUST-${100 + (i % 40)}` })),
      posts: rows(150, (i) => ({ id: i + 1, author_email: `user${i % 50}@example.com` })),
    };
    const { schema } = inferFromSamples(tables);
    expect(schema.tables.orders!.columns.billing_customer_id).toMatchObject({ ref: "customers.id" });
    expect(schema.tables.orders!.columns.client_id).toMatchObject({ ref: "customers.id" });
    expect(schema.tables.invoices!.columns.customer_code).toMatchObject({ ref: "customers.code" });
    expect(schema.tables.posts!.columns.author_email).toMatchObject({ ref: "users.email" });
  });

  it("claims neither parent when a role column fits two person tables equally well", () => {
    const tables = {
      users: rows(100, (i) => ({ id: i + 1 })),
      customers: rows(110, (i) => ({ id: i + 1 })),
      pets: rows(200, (i) => ({ id: i + 1, owner_id: (i % 95) + 1 })),
    };
    expect(columns(tables, "pets").owner_id!.ref).toBeUndefined();
  });
});

describe("inferFromSamples: primary keys beyond id/<table>_id", () => {
  it("recognises measurement_id in measurement_* tables and keeps visit_occurrence_id a foreign key", () => {
    const tables = {
      visit_occurrence: rows(120, (i) => ({ visit_occurrence_id: i + 1 })),
      measurement_hba1c: rows(80, (i) => ({ measurement_id: i + 1, visit_occurrence_id: (i % 120) + 1, value: 5 + (i % 10) })),
      measurement_bmi: rows(60, (i) => ({ measurement_id: i + 1, visit_occurrence_id: (i % 120) + 1, value: 20 + (i % 10) })),
    };
    const { schema } = inferFromSamples(tables);
    expect(schema.tables.measurement_hba1c!.columns.measurement_id).toMatchObject({ primaryKey: true });
    expect(schema.tables.measurement_bmi!.columns.measurement_id).toMatchObject({ primaryKey: true });
    expect(schema.tables.measurement_hba1c!.columns.visit_occurrence_id).toMatchObject({ ref: "visit_occurrence.visit_occurrence_id" });
    expect(() => generate(schema)).not.toThrow();
  });

  it("does not mistake a one-to-one foreign key for a primary key", () => {
    const tables = {
      users: rows(50, (i) => ({ id: i + 1 })),
      profiles: rows(50, (i) => ({ user_id: i + 1, bio: `bio ${i}` })),
      logs: rows(80, (i) => ({ entry_id: i + 1, user_id: (i % 50) + 1 })),
    };
    const { schema } = inferFromSamples(tables);
    expect(schema.tables.profiles!.columns.user_id).toMatchObject({ ref: "users.id", unique: true });
    expect(schema.tables.profiles!.columns.user_id!.primaryKey).toBeUndefined();
    expect(schema.tables.logs!.columns.entry_id).toMatchObject({ primaryKey: true });
  });
});

describe("guessParent (name-only)", () => {
  const key = (column = "id"): KeyInfo => ({ key: { column, type: "integer" } });
  it("matches suffix, qualified, synonym, self and role names", () => {
    const tables = new Map([
      ["cases", key()],
      ["raw_material_lots", key()],
      ["customers", key()],
      ["employees", key()],
      ["departments", key()],
    ]);
    expect(guessParent("case_id", "integer", "reactions", tables)).toEqual({ table: "cases", column: "id" });
    expect(guessParent("lot_id", "integer", "batch_materials", tables)).toEqual({ table: "raw_material_lots", column: "id" });
    expect(guessParent("billing_customer_id", "integer", "orders", tables)).toEqual({ table: "customers", column: "id" });
    expect(guessParent("client_id", "integer", "orders", tables)).toEqual({ table: "customers", column: "id" });
    expect(guessParent("manager_id", "integer", "employees", tables)).toEqual({ table: "employees", column: "id" });
    expect(guessParent("head_id", "integer", "departments", tables)).toEqual({ table: "employees", column: "id" });
    expect(guessParent("parent_id", "integer", "categories", new Map([["categories", key()]]))).toEqual({
      table: "categories",
      column: "id",
    });
  });

  it("returns nothing for ambiguous suffix matches", () => {
    const tables = new Map([
      ["raw_material_lots", key()],
      ["finished_lots", key()],
    ]);
    expect(guessParent("lot_id", "integer", "usage", tables)).toBeUndefined();
  });
});

describe("fromJsonSchema: keys and relationships", () => {
  it("infers named primary keys, suffix/role/self foreign keys and breaks cycles", () => {
    const doc = {
      $defs: {
        Department: {
          type: "object",
          required: ["department_id", "head_id"],
          properties: { department_id: { type: "integer" }, head_id: { type: "integer" }, name: { type: "string" } },
        },
        Employee: {
          type: "object",
          required: ["employee_id", "department_id"],
          properties: { employee_id: { type: "integer" }, department_id: { type: "integer" }, manager_id: { type: "integer" } },
        },
        MeasurementHba1c: {
          type: "object",
          required: ["measurement_id", "lot_id", "case_id"],
          properties: { measurement_id: { type: "integer" }, lot_id: { type: "integer" }, case_id: { type: "integer" } },
        },
        RawMaterialLot: { type: "object", required: ["id"], properties: { id: { type: "integer" } } },
        Case: { type: "object", required: ["id"], properties: { id: { type: "integer" } } },
        User: { type: "object", required: ["id"], properties: { id: { type: "integer" } } },
        UserProfile: { type: "object", required: ["user_id"], properties: { user_id: { type: "integer" }, bio: { type: "string" } } },
        Category: {
          type: "object",
          required: ["category_id"],
          properties: { category_id: { type: "integer" }, parent_id: { type: "integer" } },
        },
      },
    };
    const { schema } = fromJsonSchema(doc);
    expect(schema.tables.Department!.columns.department_id).toMatchObject({ primaryKey: true });
    expect(schema.tables.Department!.columns.head_id).toMatchObject({ ref: "Employee.employee_id", nullable: true });
    expect(schema.tables.Employee!.columns.manager_id).toMatchObject({ ref: "Employee.employee_id", nullable: true });
    expect(schema.tables.MeasurementHba1c!.columns.measurement_id).toMatchObject({ primaryKey: true });
    expect(schema.tables.MeasurementHba1c!.columns.lot_id).toMatchObject({ ref: "RawMaterialLot.id" });
    expect(schema.tables.MeasurementHba1c!.columns.case_id).toMatchObject({ ref: "Case.id" });
    expect(schema.tables.UserProfile!.columns.user_id).toMatchObject({ ref: "User.id" });
    expect(schema.tables.UserProfile!.columns.user_id!.primaryKey).toBeUndefined();
    expect(schema.tables.Category!.columns.parent_id).toMatchObject({ ref: "Category.category_id", nullable: true });
    expect(() => generate(schema)).not.toThrow();
  });
});

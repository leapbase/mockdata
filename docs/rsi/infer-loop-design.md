# RSI loop, second target: infer accuracy — design

Date: 2026-12-12. Status: grader + baseline built (branch `rsi/infer-loop`);
first run is run 4 overall. Companion to `docs/rsi-loop-design.md` (core
generation loop) and `docs/rsi/steps-and-findings.md` (narrative record).
Same rules: frozen grader, held-out outside the repo and withheld from
workers, promotion = human-reviewed PR, no auto-merge/deploy.

## 1. The infer surface (as found)

`@mockdata/inputs` is the infer package. Public entry points:

- `inferFromSamples(tables, opts)` (`src/sample.ts`) — schema from example
  rows (CSV/JSON/NDJSON via `parseSample`/`inferFromSampleFiles`). Infers
  types, numeric/date bounds, nullability + nullRate, small string enums,
  unique, primary keys (`id`/`<table>_id` integer/uuid), name-based foreign
  keys (`<thing>_id` → table `<thing>` with same-typed key), zipf
  distribution (top-20% parents > 60% of children), faker hints by column
  name, and `after` date rules that hold in every row. Documented contract:
  "Only shape is copied… Individual rows and free-text values are not."
- `fromJsonSchema(doc, opts)` (`src/jsonschema.ts`) — JSON Schema / OpenAPI
  3.x / Swagger 2 → schema: types/formats, enums, minimum/maximum, pattern
  (if generator-supported), nullable (incl. anyOf/oneOf null, type unions),
  `x-mockdata-ref`, `x-rows`, name-based FKs, faker hints.
- `catalogToSchema(rawTables, opts)` (`src/db/catalog.ts`) — reflected DB
  catalog (Postgres/MySQL/SQLite introspection in `src/db/`) → schema:
  type mapping, single-column PK/unique, nullability, enums, FKs, email
  detection by name.
- `inferFromSource(source, opts)` (`src/source.ts`) — dispatch by source kind.

What sample inference does **not** currently recover (measured, §4): string
`pattern`s, numeric/boolean enums, `enumWeights`, `within` lag bounds,
`maxPerParent`/`minPerParent`, FKs whose column name does not match the
parent table name (e.g. `case_id` → `cases`, `lot_id` → `raw_material_lots`,
`USUBJID` → `DM.USUBJID`, self-refs `manager_id`/`head_id`), primary keys not
named `id`/`<table>_id` (e.g. `measurement_id` in a `measurement_*` table),
and it over-claims `unique` on all-distinct sample columns (names, FK
columns that happen to be one-to-one in the sample) — which can make the
inferred schema fail to generate at all.

## 2. Objective

Improve round-trip infer fidelity — original schema → generated sample →
inferred schema ≈ original — plus direct-input fidelity (JSON Schema,
OpenAPI, CSV, DB catalog), without breaking the schema format, public API,
determinism, or the "shape only, no row copying" contract. Workers may only
touch `packages/inputs/src/**` and `packages/inputs/test/**` (no
`generate.ts` changes; the generator is the fixed measuring instrument).

## 3. Grader (`scripts/rsi/infer-grader.mjs`)

Deterministic, no new dependencies, `npm run rsi:grade-infer`. Same CLI
shape as the core grader (`--json --strict --seeds --seed-base --heldout`),
so the orchestrator drives it via `graderScript`/`buildCommands` config.

Benchmark: public `examples/*.yaml` round-tripped; held-out schemas from
`--heldout <dir>` (external, never committed). Sample size: schemas are
scaled by a common factor (≤10×) so the smallest non-empty table reaches
~60 rows — inference from 5 rows cannot fairly be scored on enums, null
rates, or date rules. If scaled generation fails (unique-pattern space,
`maxPerParent` caps), the factor is reduced. Three seeds, median per schema,
mean across schemas (weak schemas stay visible).

Hard gates per schema: original generates, infer succeeds, infer is
deterministic, inferred schema `parseSchema()`s. **Regeneration is scored,
not gated** (deviation from a naive gate design, deliberate): the baseline
inferred schema fails to generate on 2 of 12 public schemas (spurious
`unique`), so gating regeneration would abort the orchestrator at baseline
and hide the gradient. It carries weight 15 instead.

Categories (weights rationale):

| Category | Weight | What |
|---|---:|---|
| structure | 15 | table/column recovery F1, inferred row counts |
| types | 20 | type accuracy (partial credit for near types), primaryKey/unique recovery and spurious claims |
| constraints | 20 | enum set F1 + enumWeights TV, nullable/nullRate, numeric/date bounds closeness, pattern recovery, faker hint (small weight) |
| relationships | 20 | ref precision/recall, distribution (zipf vs uniform), max/minPerParent, after/within |
| regeneration | 15 | inferred schema generates + `validate()` passes; regenerated data fidelity (null rates, enum TV, numeric means vs sample) |
| robustness | 10 | built-in direct-input cases: empty/single-row/all-null/nested samples, CSV textual typing, JSON Schema, OpenAPI petstore, DB catalog, 20k-row sample |

Fairness limits (only declared semantics scored):

- `llm` columns are deferred/null in samples and excluded; always-null
  columns (`nullRate ≥ 0.99`) are excluded — there is nothing to infer from.
- Inferred bounds are sample extremes and sit inside the true range; bounds
  are scored on closeness, not equality. `after` columns are not scored on
  `max` (inference deletes it deliberately).
- Faker hints carry small weight: exact faker path is mostly not provable
  from values, only name-guessable.
- Pattern recovery gives partial credit for a non-exact inferred pattern;
  exact string equality is not the only good answer.
- Spurious `unique`/enum/ref claims are penalized (precision matters: a
  wrong `unique` can break regeneration), but less than missing a declared
  constraint of the same kind.

Known grader artifacts:

- Scaling changes FK fan-out ratios vs the authored schema; zipf detection
  thresholds interact with parent count.
- All-distinct-in-sample is genuinely ambiguous (unique vs coincidence);
  the grader scores it against the original, so conservative unique
  inference wins points but may under-claim on real data.
- Enum recovery at small distinct counts: a low-cardinality non-enum column
  (e.g. integer 0–3) looks like an enum; held-out schemas should include
  such traps.
- Regeneration fidelity compares against the sample, not the original
  distribution, so it rewards fitting the sample (bounded by the other
  categories scoring against the original).

## 4. Baseline (develop `34c5c1c`, two runs, identical)

**Total 89.0, gate failures 0.** Structure 100.0, types 96.8, constraints
81.1, relationships 80.1, regeneration 82.4, robustness 100.0 (9/9 direct
cases full pass). Deterministic grader: repeat runs are bit-identical
(no perf category).

Worst checks, by schema (seed hypotheses for run 4):

- `clinical-rwd-omop` constraints 55.7, regeneration **0** — numeric concept
  enums never inferred; spurious unique on `visit_occurrence_id` +
  unrecognized `measurement_id` PK breaks regeneration.
- `pharmacovigilance` relationships 36.6, regeneration **0** — `case_id` →
  `cases` FK missed (singularization), spurious unique breaks regeneration.
- `clinical-sdtm` relationships 18.9 — `USUBJID` → `DM.USUBJID` FKs missed
  (no `_id` suffix, PK not named `id`), knock-on `after` loss.
- `supply-chain` constraints 64.0 — patterns (`0[0-9]{13}` GTIN etc.) lost.
- `hr` relationships 69.5 — self-ref FKs (`manager_id`, `head_id`) missed.
- Everywhere: `within` and `maxPerParent` never inferred; spurious unique
  on all-distinct name columns.

## 5. Run protocol

Same orchestrator, config additions: `graderScript:
scripts/rsi/infer-grader.mjs`, `buildCommands` builds core + inputs,
`allowedPaths` = inputs src/test. Promotion bar: **≥ +2.0 median public
AND held-out**, 0 gate failures, no category regression > 1.0. (No perf
category, so no wider perf bar; repeats are deterministic and median
selection is belt-and-braces.) NO PROMOTION is a valid outcome.

Held-out schemas must cover the traps the public set underrepresents:
low-cardinality non-enum numerics, weighted enums, self-refs, FK names that
don't match table names, pattern variants, zipf vs uniform at several
parent counts. Rotate between runs, never during one.

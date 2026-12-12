# RSI grader (Phase 0)

Deterministic grader for the mockdata RSI loop. Design: `docs/rsi-loop-design.md`.

## Run

```bash
npm install
npx tsc -p packages/core   # grader imports the built core dist
npm run rsi:grade           # human-readable summary
node scripts/rsi/grader.mjs --json --strict
```

Flags: `--seeds N` (default 3), `--seed-base N`, `--heldout <dir>`,
`--perf-rows N` (default 100000), `--no-perf`, `--json`, `--strict`
(exit non-zero on any gate failure; without it, gate failures only report).

## What it scores

- Public dev schemas: `examples/*.yaml` (schemas with `llm` columns are
  generated with those columns deferred/null and excluded from checks;
  non-mockdata YAML such as the OpenAPI example is skipped with a reason).
- Held-out schemas: `--heldout <dir>` or `$MOCKDATA_RSI_HELDOUT_DIR`.
  **Held-out schemas/seeds must never be committed to this repo** (design §2);
  the grader only reads them from the external directory.
- Built-in edge schemas (robustness): empty/single tables, deep FK chain,
  tight unique-pattern space, min/maxPerParent, nullable extremes, self-ref,
  skewed enumWeights, tight after/within, large enum, degenerate ranges.
- Synthetic scale benchmark (performance): fixed 100k-row schema, median of
  3 runs, rows/s on a log scale (20k rows/s = 50, 200k rows/s = 90).
  Example schemas are not scaled up directly: unique-pattern spaces and
  `maxPerParent` caps make naive scaling invalid.

Hard gates per schema (fail = schema score 0): generate succeeds,
`validate()` passes, determinism (same seed twice = identical JSON),
row counts match.

Categories (weights): invariants 20, distribution fidelity 25
(enum/enumWeights balance, nullRate accuracy, zipf FK skew, numeric
range/mean), declared realism 15 (after/within lag non-degeneracy; neutral
75 and flagged when a schema declares none), diversity 10, performance 15,
robustness 15. Per-schema category scores are medians over seeds; global
categories are means across schemas (weak schemas stay visible). JSON output
includes each schema's worst checks per category, for Designer use.

Fairness rule: only declared semantics are scored. Zipf is scored as
"few parents dominate, earlier parents heavier" (Gini band + monotone
decay), not against the exact current zipf formula, so a better zipf
implementation can still win.

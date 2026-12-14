# RSI loop scripts (grader Phase 0, orchestrator Phase 2)

Deterministic grader + loop orchestrator for the mockdata RSI loop.
Design: `docs/rsi-loop-design.md`. Steps and findings:
`docs/rsi/steps-and-findings.md`. Skill cards: `docs/rsi/skill-cards/`.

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

## Orchestrator (Phase 2)

Runs one bounded loop run from a config file: grade baseline, run worker
commands in isolated git worktrees, grade nodes **sequentially** (parallel
grading corrupts the performance category), select, combine eligible nodes
by cherry-pick, re-grade finalists and the baseline repeatedly and rank by
**median** total (run 2: a single perf-noisy grade picked the wrong
winner), grade held-out for the baseline and **every** finalist, and write
`journal.jsonl` + `RUN-REPORT.md` in the work root (outside the repo).

```bash
cp scripts/rsi/task.example.yaml ~/rsi-task.yaml   # edit: goal, nodes, worker command
node scripts/rsi/orchestrator.mjs --config ~/rsi-task.yaml --dry-run
node scripts/rsi/orchestrator.mjs --config ~/rsi-task.yaml
```

Config (YAML or JSON; see `task.example.yaml` for the annotated schema):
`goal`, `baseRef`, `nodes[{id, hypothesis, workerCommand}]` (or top-level
`workerCommand`), `budgets{maxNodes, workerTimeoutMinutes,
wallClockMinutes, usdCap}` (usdCap is recorded only — generic worker spend
cannot be enforced), `promotionMargin` (default 2.0), `regressionBar`
(default 1.0; `performanceRegressionBar` default 5.0 because perf is
load-sensitive — identical code swung >3 points in e2e testing), `combineTop` (absent/`null` = all eligible nodes, `0`/`1` = off, `N>=2` =
cap), `combineAttempts` (default 4 cherry-pick orderings tried before
combine gives up with a coordinator-assembly handoff), `finalistRepeats`
(default 3; finalists + baseline graded that many times in total,
round-robin, ranked/verdicted by median public and held-out totals; any
repeat gate failure excludes), `workerParallelism` (default 1, capped 4;
workers overlap, grading never does), `allowedPaths`, `heldoutDir`
(external only), `workRoot` (default `~/mockdata-rsi-runs/<runId>`),
`graderArgs`.

Resume: if a run is killed (coordinator lifetime limit, crash, Ctrl-C),
continue it with
`node scripts/rsi/orchestrator.mjs --resume --work-root <workRoot>`
(`--run-id` or `--config` can locate the workRoot instead). State is
reconstructed from `journal.jsonl` + `config.snapshot.json` in the
workRoot; the snapshot's settings and baseSha are authoritative, so the
original config path is not needed. Completed baseline/nodes/grades/
repeats/held-out rounds are never redone. A node killed mid-worker
(`node_start` without `node_finish`) is journaled `node_interrupted`, its
partial worktree/branch is discarded, and the worker re-runs fresh —
partial commits are never treated as complete. The wall-clock budget
restarts on resume. Starting a fresh run over an existing journal is
refused; resuming a finished run is a no-op. Run long runs detached
(nohup/setsid).

Worker commands are arbitrary shell commands (Claude Code headless, another
agent CLI, or a plain script — see the example config for both). Placeholders
`{id} {hypothesis} {worktree} {baseRef} {branch}` are substituted
shell-quoted; env vars `RSI_NODE_ID`, `RSI_HYPOTHESIS`, `RSI_WORKTREE`,
`RSI_BASE_REF`, `RSI_BASE_SHA`, `RSI_BRANCH`, `RSI_RUN_ID`, `RSI_GOAL` are
set. The held-out location is deliberately not passed to workers. Workers
that leave uncommitted changes get them auto-committed on their node branch;
workers are killed (whole process group) on timeout.

Safety: the orchestrator never pushes or merges, refuses a workRoot or
held-out dir inside the repo, refuses a dirty base checkout
(`--allow-dirty` exists for orchestrator development), flags allowed-path
violations and excludes those nodes from selection, and never forces a
combine: it tries up to `combineAttempts` cherry-pick orderings (score
desc/asc, config order, smallest diff first), resets the combine worktree
clean between attempts, and on total conflict writes a
coordinator-assembly handoff (node branches/commits, conflicted files per
attempt, suggested order) into the journal and report. Promotion verdict requires
≥ margin on median public grading and median held-out grading (when
configured), zero gate failures across repeats, and no median category
regression beyond the bar. A promoted
candidate is a local branch `rsi/<runId>-<node>` (or `-combine`) for human
PR review.

Known limits: no sandbox isolation yet (held-out is withheld by env
omission, not by filesystem permissions), USD budget not enforced,
Designer/Reviewer/Memorize roles are still human/coordinator steps around
the run. Resume, parallel workers with sequential grading, and
conflict-aware combine landed 2026-12-13 (skill card:
`docs/rsi/skill-cards/workflow/orchestrator-hardening.md`).

## Infer loop (second target)

`scripts/rsi/infer-grader.mjs` grades infer accuracy by round-trip:
original schema -> seeded sample -> `inferFromSamples` -> score inferred vs
original, plus direct-input cases (JSON Schema/OpenAPI, CSV, DB catalog).
Design, categories, baseline, and fairness limits:
`docs/rsi/infer-loop-design.md`.

```bash
npx tsc -p packages/core && npx tsc -p packages/inputs
npm run rsi:grade-infer
node scripts/rsi/infer-grader.mjs --json --strict --heldout <external-dir>
```

The orchestrator drives either grader via config: `graderScript`
(repo-relative, default `scripts/rsi/grader.mjs`) and `buildCommands`
(array of argv arrays, default `[["npx","tsc","-p","packages/core"]]`).
For the infer loop set `graderScript: scripts/rsi/infer-grader.mjs`,
build core+inputs, and restrict `allowedPaths` to
`packages/inputs/src/**` + `packages/inputs/test/**`. See
`task.infer.example.yaml`.

# mockdata RSI loop — design

Date: 2026-12-11. Status: Phase 0 grader merged (PR #1); Phase 1 manual run done and winner merged (PR #2, baseline 94.6 → 97.2 public); Phase 2 orchestrator + skill cards in branch `rsi/phase2-orchestrator`.
Reference pattern: AIBuildAI LLM-Post-Train Agent (experiment tree + frozen grader + knowledge base + memorize; meta search later).

## 1. Objective (v1)

Improve `@mockdata/core` generation quality — distribution fidelity, realism within declared schema semantics, robustness, and scale performance — without breaking determinism, the public API, or the schema format.

Why core first: it is small (`generate.ts` ~26 KB, `schema.ts`, `graph.ts`, `pattern.ts`), deterministic and seedable, already has vitest suites including `perf-limits` and `scale`, and ships 13 example schemas (clinical-trial, OMOP RWD, SDTM, pharmacovigilance, claims, EHR, shop, HR, supply-chain, manufacturing, petstore). Every improvement flows to CLI, MCP, server, and eventually mockdata-cloud.

Out of scope v1: schema-format changes (additive features are a v2 decision), LLM string-column quality, new dependencies, mockdata-cloud / vendor submodule changes. Promotion is a PR to `develop` in leapbase/mockdata; the cloud submodule bump stays a separate, explicit decision.

## 2. Where it lives

Grader code lives in this repo (`scripts/rsi/`); public grader code is fine — AIBuildAI open-sources theirs too, and the scoring rules are not the secret. What must never be committed is the held-out benchmark: held-out schemas and their seeds/specs live outside the repo and the grader loads them from an external directory (`--heldout <dir>` or env `MOCKDATA_RSI_HELDOUT_DIR`). Run journals stay out of the public repo (work root outside the repo). Skill cards are public-safe by rule (no held-out contents) and live in `docs/rsi/skill-cards/` from Phase 2, so workers in any worktree can read them.

Critical: held-out cases must NOT be reachable from a worker's worktree. Workers get a worktree of mockdata `develop` only; the grader runs outside the worktree, read-only, with the held-out directory mounted only for the grader process, and workers see aggregate + per-category scores, never the held-out cases or seeds. This is the anti-reward-hacking boundary (PostTrainBench observed agents training on the test set when they could reach it).

## 3. Grader (build this first; it is the whole game)

Deterministic program, no LLM judge in v1. Inputs: a mockdata checkout. Outputs: score JSON.

Benchmark suite:
- Public dev set: the 13 `examples/*.yaml` schemas (workers may run these locally).
- Private held-out set: mutated variants (row counts, seeds, skew, `maxPerParent`, `nullRate`, chained date rules, unique-pattern pressure, FK fan-out) plus unseen schemas in the same families (oncology trial, claims variant, OMOP variant). Seeds rotate per run.

Hard gates (any failure = score 0):
- TypeScript build passes; existing vitest suite passes.
- Determinism: same schema + seed = byte-identical output, across two runs.
- Zero hard-constraint violations: FK integrity, min/max, enum membership, pattern match, unique, `after` date rules, `maxPerParent`, row counts.

Score (0–100), median over multiple seeds:
- Constraint/invariant quality beyond the gate (edge schemas): 20
- Distribution fidelity vs declared semantics (zipf skew shape, nullRate accuracy, enum balance, date-lag distribution): 25
- Realism where the private spec declares an expectation (e.g. severity↔serious correlation, onset→resolution lag): 15
- Diversity / non-degeneracy (unique-value ratio, duplicate-row rate, value entropy): 10
- Performance at scale (time + memory at 100k and 1M rows, relative to baseline on same machine): 15
- Robustness (hostile/edge schemas: empty tables, deep FK chains, tight unique space): 15
- Minus complexity penalty: diff size, new deps (deps need approval anyway), public-API surface change.

Fairness rule: the grader only scores expectations the schema/spec actually declares. Hidden realism expectations the schema cannot express are a product-spec decision for Yue, not a worker failure.

Baseline: score current `develop` first; a run only counts if the winner beats baseline by a pre-set margin (e.g. +2.0) with no gate failures and no category regression > 1.0.

## 4. Loop architecture

Components (Node/TypeScript, same stack as mockdata):

- `task.yaml` — goal, allowed paths (`packages/core/src/**`, new tests allowed, grader paths forbidden), budgets (wall clock, USD, max nodes), baseline commit, promotion margin.
- Designer agent — reads skill cards + baseline score profile, proposes N dissimilar hypotheses, each with predicted effect and risk. Dissimilarity is required; N variations of one idea is a failed design.
- Workers — one hypothesis each, isolated git worktree + branch `rsi/<run-id>/<node-id>`, timeboxed (30–45 min), may run public examples + tests, may not see grader or held-out data.
- Grader — scores each finished node after its session closes.
- Selector — keeps top 2, spawns children (mutations and combinations of winners), kills the rest. Max depth 3, ~12–18 nodes per run, 3–4 h wall clock.
- Reviewer agent — checks winning diff for grader-gaming, determinism risk, API breakage, and diff hygiene before it reaches Yue.
- Finalizer — run report (node table: hypothesis, score delta by category, perf, diff stat, verdict) + winning patch. No auto-PR, no auto-merge, no deploy. Yue approves PR creation.
- Memorize — drafts a skill card from the run (what worked, what failed, under what conditions). Yue approves before it enters the knowledge base.

Fixed tree search in v1. Meta search (agent writes the search topology, AIBuildAI-style) only after 5+ runs of journal data show which topologies actually pay.

## 5. Knowledge base (skill cards)

Plain Markdown files first, in `docs/rsi/skill-cards/` (public-safe only: no held-out schemas/seeds/case scores); MCP service only if file retrieval starts hurting. Categories, mirroring AIBuildAI's four corpora:
- `workflow/` — how a run proceeds, promotion rules.
- `strategies/` — generation techniques (stratified sampling, zipf calibration, constraint propagation, correlated sampling) with measured outcomes.
- `schema-semantics/` — what each schema feature promises (distribution, nullRate, after, maxPerParent, unique/pattern) and its known failure modes.
- `failures/` — approaches that scored worse or broke gates, with conditions. This category is the compounding asset.

Seed cards from existing knowledge: determinism/seedability contract, parents-first FK generation, cross-column rule enforcement, perf/scale limits from existing tests.

## 6. First run (concrete)

Target: distribution fidelity + scale performance.
Designer seed hypotheses (examples of the required dissimilarity):
1. Stratified enum sampling for exact balance at small row counts.
2. Zipf calibration so realized skew matches declared skew.
3. Exact-count nullRate instead of Bernoulli sampling.
4. Unique-pattern generation efficiency under tight pattern space.
5. FK fan-out distribution shaping (avoid uniform children-per-parent).
6. Date-`after` lag distribution (clustered lags instead of uniform).

Budget suggestion: 12 nodes, 4 h wall clock, USD cap set in task.yaml (start ~$25), run manually on studiom5 or gmk. Not during the Dec 17–Jan 18 trip; first supervised run before or after.

## 7. Phases

- Phase 0 — Grader only. Baseline current develop; verify score is stable across repeat runs (perf noise bounded). No agents.
- Phase 1 — Manual loop. One supervised run, human selector, prove a winner beats baseline or learn why not.
- Phase 2 — Orchestrator script: worktrees, journal (JSONL), budgets, report generation. (Resume and sandbox isolation deferred; held-out withheld by env omission, not filesystem permissions.)
- Phase 3 — Memorize + skill-card approval flow; weekly overnight cadence if Phase 1–2 earn trust.
- Phase 4 — Second loop target: `infer` accuracy (DB/OpenAPI/CSV → schema fidelity, also deterministically gradable). Meta search evaluation.

## 8. Risks

- Overfitting to example schemas → held-out mutations + unseen schemas + rotating seeds.
- Perf measurement noise → relative-to-baseline, median of runs, same machine.
- Determinism breakage → hard gate, byte-identical check.
- Held-out leakage into public repo → held-out schemas/seeds never committed, loaded from an external directory, workers never see held-out cases.
- Complexity creep → diff-size penalty, no new deps without approval, reviewer gate.
- Submodule blocker contamination → loop works only in leapbase/mockdata `develop`; mockdata-cloud vendor bump untouched.

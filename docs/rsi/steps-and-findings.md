# RSI loop for mockdata — steps and findings

Written 2026-12-12, after PRs #1–#7 merged to `develop`. This document records
what was built, in what order, what each run found, and what remains. Design
rationale lives in [`../rsi-loop-design.md`](../rsi-loop-design.md); distilled
lessons live in [`skill-cards/`](skill-cards/README.md). This is the narrative
record.

## 1. Origin: AIBuildAI and what "RSI" meant there

The starting point was a review of
[AIBuildAI's LLM-Post-Train Agent](https://github.com/aibuildai-inc/aibuildai-llm-posttrain-agent)
(Apache-2.0), a "recursive self-improving (RSI) agent" that autonomously
post-trains LLMs: given a base model, target capability, and budget, it designs
the training recipe, curates data, writes code, runs experiments, and iterates.
It reported 46.6% on PostTrainBench (#1 among agents, vs a 51.1% baseline;
PostTrainBench = 10 hours, one H100, no human intervention, held-out scoring).

Two clarifications shaped everything that followed:

- **The backbone is frozen.** Nothing rewrites its own weights. The recursion
  is in (a) an experiment tree — a Designer seeds dissimilar plans, Workers run
  each experiment end-to-end and propose children, a frozen score program
  grades every node — and (b) meta search, where a meta-agent writes the
  search program itself instead of running a fixed topology.
- **The transferable parts are the loop mechanics, not the domain:**
  a frozen grader with held-out cases workers cannot see, a knowledge base of
  skill documents (including failures) queried at design time, journaled
  sandboxed execution with budgets, and a memorize step that distills run
  lessons back into the knowledge base. PostTrainBench's own paper observed
  agents reward-hacking (training on the test set, downloading instruction
  checkpoints) when they could reach the evaluation — grader isolation is the
  whole game.

Conclusion: don't post-train an LLM; apply the loop where a cheap, objective
grader exists. mockdata was chosen over ExploreMap extraction because its
grader is deterministic — no labeling, no judge model. No additional hardware
is needed: the loop is CPU-only (Node generation + scoring, workers think in a
cloud model), unlike AIBuildAI's H100 post-training.

## 2. Design decisions

Target: `@mockdata/core` generation quality — distribution fidelity, realism
within declared schema semantics, robustness, scale performance — without
breaking determinism, the public API, or the schema format.

- **Grader first, agents later.** A run only means something against a frozen
  score program with a measured baseline.
- **Held-out set stays outside the repo.** Grader code is public; held-out
  schemas/seeds load from an external directory and are never committed.
  Workers see aggregate/category scores, never held-out cases.
- **Fairness rule:** the grader only scores expectations the schema/spec
  declares. Hidden realism expectations are a product decision, not a worker
  failure.
- **Promotion is a PR, human-approved.** No auto-merge, no auto-deploy, ever.
  The mockdata-cloud vendor submodule is untouched by loop work.
- **Fixed tree search before meta search.** Meta search only after enough run
  journal data shows which topologies pay.
- **Skill cards as Markdown files first** (workflow / strategies /
  schema-semantics / failures), mirroring AIBuildAI's knowledge corpora; an
  MCP service only if file retrieval starts hurting.

## 3. Phase 0 — grader and baseline (PR #1, merged `8495882`)

Built `scripts/rsi/grader.mjs` (deterministic, no new dependencies,
`npm run rsi:grade`):

- Hard gates per schema (fail = score 0): generate succeeds, `validate()`
  passes, byte-identical determinism for same seed, row counts match.
- Category scores (0–100): invariants 20, distribution fidelity 25, declared
  realism 15, diversity 10, performance 15 (synthetic 100k-row schema),
  robustness 15 (10 built-in edge schemas), minus complexity penalty.
- Benchmark: public `examples/*.yaml` for workers; private mutated/unseen
  schemas with rotating seeds for held-out scoring.

Baseline on develop: **94.5 / 94.6** across two runs (stable; perf jitter
only). Categories: invariants 100, robustness 100, distribution 97.4,
diversity 96.0, realism 95.4, **performance 75.2** (100k rows ~1.15 s).

First finding, before any loop run: the grader caught a real bug —
`validate()` recorded `minPerParent` violations with `bad.push()` instead of
the counting `push()` helper, so it never threw for a parent with too few
children. Fixed with regression tests in the same PR.

## 4. Phase 1 — first supervised run (PR #2, merged `d6a89cf`)

Four dissimilar worker nodes in parallel worktrees, graded sequentially,
top nodes combined/mutated, reviewer pass, ~13 minutes wall clock.
Promotion bar: ≥ +2.0 over baseline on both public and held-out.

| Node | Hypothesis | Total | Δ |
|---|---|---:|---:|
| A | Perf: precompile pattern generation + lorem picks | 96.9 | +2.3 |
| B | Stratified exact enum/nullRate sampling | 94.9 | +0.3 |
| C | Stratified true-Zipf FK fan-out | 94.8 | +0.2 |
| D | Latin-hypercube date/numeric | 94.7 | +0.1, rejected (diversity −1.3) |
| E | Combine A+B+C | 97.3 | +2.7 |
| F | Mutate A: direct faker-randomizer draws | 96.9 | +2.3 |
| G | Final assembly E+F | 97.2 | **+2.6 public / +2.7 held-out** |

Bar met; merged. Post-merge grader **97.0**, generation ~2.4× faster,
distribution 99.1. Findings:

- The hot path was faker helper overhead (per-cell pattern rescan, lorem list
  copies, options objects), not the row loop. Replicating RNG consumption
  preserves same-seed output — hash-check it.
- Stratification beats iid sampling and exponent tuning for distribution
  fidelity (exact enum/null counts; Zipf rank correlation −0.72 → −0.92).
- Bugs found en route: the old zipf sampler never picked the last parent;
  date truncation made the endpoint day nearly unreachable.
- Same-seed output values intentionally changed for enum/nullRate/zipf
  columns (stratified, no longer iid). Determinism preserved.

## 5. Phase 2 — orchestrator and skill cards (PR #3, merged `0bac110`)

`scripts/rsi/orchestrator.mjs`: config-driven baseline grading, per-node git
worktrees, agent-CLI-agnostic worker command template, timeouts, allowed-path
diff checks, sequential grading, selector, optional combine-top-N cherry-pick,
held-out grading, promotion verdict, append-only `journal.jsonl` + run report
outside the repo, `--dry-run`. Never pushes or merges; refuses in-repo
workRoot/held-out and dirty base trees. Fourteen skill cards seeded from
Phase 1. Fake-worker end-to-end test correctly produced NO PROMOTION for
no-op work — perf noise alone cannot promote.

## 6. Run 2 — first real orchestrator run: NO PROMOTION

Four fresh nodes against the Phase 1 winner (baseline 97.1 public / 96.3
held-out, margin lowered to +1.0 for diminishing headroom): validate()
fast path (+0.5), balanced uniform FK fan-out (+0.4), lag stratification
(+0.1, Phase 1 D's diversity failure avoided), dedupe by value permutation
(+0.6). Held-out on the top node: +0. **NO PROMOTION**, honestly earned.

The run exposed three orchestrator selection flaws:

1. Top candidate chosen by a single total including noisy perf (the combine
   graded 97.4 in-run, 98.0/97.8 on re-grade).
2. Held-out graded only the single top node, not the combine — whose held-out
   was actually best.
3. `combineTop=3` excluded an eligible node.

All four nodes were judged genuine improvements, not metric gaming; held-out
gains were smaller partly because held-out schemas underrepresent the
dedupe/lag/uniform targets — a held-out coverage lesson.

## 7. Selection fixes (PR #4, merged `dad3b93`)

- **Median finalist grading:** eligible nodes + combine and the baseline are
  graded `finalistRepeats` times (default 3, round-robin), ranked and
  verdicted by median totals; regression bars on median categories.
- **Held-out for all finalists**, not just the top node.
- **Combine-all default:** `combineTop` absent = all eligible nodes.
- Five more skill cards (median selection + the four run-2 node cards).

## 8. Run 3 — re-run with fixed selection: NO PROMOTION, merged on merit (PR #5, merged `2127f6d`)

Same four hypotheses, fresh workers. Baseline medians 97.2 public / 96.2
held-out. Best single node a-perf2 +0.7/+0.4; every finalist positive on
held-out; median selection was stable. The orchestrator's automatic combine
cherry-pick conflicted (all nodes rewrite `generate.ts`) and was not forced.
A disclosed manual all-four assembly scored **98.3 public (+1.1) / 96.9
held-out (+0.7)** — clears the +1.0 bar on public, not held-out, so
NO PROMOTION stood. It was merged on product merit at the owner's direction,
with the below-margin result disclosed in the PR. Post-merge: grader
**98.5/100, 0 gate failures**, core tests 121/121, 100k rows ~350 ms
(~286k rows/s, ~3.3× the Phase 0 baseline speed).

Operational finding: the first run-3 orchestrator process was killed by a
background-process lifetime limit mid-run and had to be restarted detached —
the orchestrator needs resume/detached operation.

## 9. Second target: infer accuracy (run 4, PR #7, merged `2afef7f`)

The same loop applied to `@mockdata/inputs` schema inference, with a
round-trip grader (`scripts/rsi/infer-grader.mjs`): original schema → scaled
seeded sample → `inferFromSamples` → score inferred vs original across
structure, types, constraints, relationships, regeneration, robustness.
Baseline **89.0** (identical across two runs). Worst: relationships 80.1
(SDTM 18.9 — `USUBJID`-style FKs missed, singularization bug `cases→cas`),
constraints 81.1 (patterns, numeric enums, enumWeights, `within`, caps never
recovered), regeneration 82.4 (spurious `unique` broke regeneration on
2/12 schemas).

Four nodes, margin +2.0, median-of-3 finalists, held-out for all finalists:

| Node | Public Δ | Held-out Δ |
|---|---:|---:|
| a-fk-detection | +4.9 | +3.9 |
| b-enum-weights | +0.9 | +1.9 |
| c-pattern-infer | +2.2 | +2.1 |
| d-unique-within-caps | +3.2 | +2.8 |

Verdict **PROMOTE a-fk-detection**; automatic combine conflicted again (all
nodes rewrite `sample.ts`), disclosed manual all-four assembly scored
**98.4 public (+9.4) / 98.5 held-out (+9.5)**, 0 gates, tests 254 passed.
Precision guards were the recurring theme: ambiguous FK parents claim
neither ref, chi-square separates sparse code enums from small-range
columns, pattern inference needs distinct-vs-space and word-likeness guards,
all-distinct is not proof of unique. Known remaining leaks: false
`maxPerParent` on balanced uniform fan-out, false `within` on uniform
unbounded lags. Four skill cards memorized from this run.

The loop generalized: same grader-first setup, orchestrator (extended with
`graderScript`/`buildCommands`), promotion rules, and human merge gate —
only the grader and hypotheses were new. Fresh surface, more headroom,
largest single gain of any run.

## 10. Score arc

| Point | Public total | Held-out | Perf (100k rows) | Core tests |
|---|---:|---:|---:|---:|
| Phase 0 baseline | 94.6 | — | ~1.15 s | 66 |
| Phase 1 merged | 97.0 | 96.2* | ~0.53 s | 83 |
| Run 2 baseline | 97.1 | 96.3 | — | 83 |
| Run 3 assembly merged | 98.5 | 96.9† | ~0.35 s | 121 |
| Infer baseline → run 4 merged | 89.0 → 98.4 | 89.0 → 98.5 | — | 254 |

\* Phase 1 winner held-out. † Median-of-3 coordinator grading; single
re-grades vary with perf noise (97.1 held-out single grade pre-PR).

## 11. Findings, distilled

1. **The grader is the product.** Every gain and every honest NO PROMOTION
   came from a frozen, deterministic score program with held-out cases.
   Without it, the loop optimizes whatever it can see.
2. **Stratification is the recurring winning move** — enum proportions,
   nullRate, Zipf fan-out, uniform fan-out, date lags. Exact/balanced counts
   beat iid sampling everywhere distribution fidelity is scored.
3. **Perf was library-helper overhead**, twice: faker helpers in Phase 1,
   `validate()` in runs 2–3. Profile before optimizing; hash-check
   same-seed output when claiming behavior preservation.
4. **Perf noise corrupts selection.** Parallel grading swung the perf
   category 57–93 for identical code; single grades misranked finalists.
   Grade sequentially, rank by median of repeats, keep a margin + held-out
   guard.
5. **Combine conflicts are the current bottleneck.** All nodes rewrite
   `generate.ts`; automatic cherry-pick fails exactly when nodes are all
   good. Needs conflict-aware combine ordering or a named coordinator
   assembly step.
6. **Held-out coverage shapes verdicts.** Gains were systematically smaller
   held-out because those schemas underrepresent new targets. Rotate and
   broaden held-out schemas between runs; never during one.
7. **Grader artifacts exist and must be named, not gamed** — short-window
   lag distinctness, uniform-FK variation at low children/parent, Spearman
   without tie-averaging, small-table diversity seed noise. Fix the grader
   between runs, never during.
8. **NO PROMOTION is a successful outcome.** Two of three runs didn't
   promote; both produced genuine improvements, skill cards, and
   infrastructure fixes. A loop that always promotes is a loop whose bar
   is wrong.
9. **Human gates stayed where they belong:** promotion margin, PR merge,
   skill-card approval, below-margin override with disclosure. The loop
   proposes with evidence; the owner disposes.

## 12. What remains

- Orchestrator: resume, parallel workers with sequential grading, and
  conflict-aware combine landed 2026-12-13 (`--resume` from journal +
  config snapshot, interrupted nodes discarded and re-run,
  `workerParallelism` cap 4, combine orderings + coordinator-assembly
  handoff; skill card `workflow/orchestrator-hardening.md`). Remaining:
  USD budget enforcement, sandbox isolation for held-out (currently
  withheld by instruction/env omission only).
- Grader v2: tie-averaged Spearman, diversity median, broader/rotated
  held-out set, perf measurement hardening.
- Designer/Reviewer/Memorize as automated steps (currently coordinator
  roles around the run); meta search after more journal data.
- Third loop target: ExploreMap extraction with a labeled held-out set.

## 13. How to run it

```bash
npm install
npx tsc -p packages/core
npm run rsi:grade                                    # grade generate
npm run rsi:grade-infer                              # grade infer
node scripts/rsi/orchestrator.mjs --config scripts/rsi/task.example.yaml --dry-run
node scripts/rsi/orchestrator.mjs --config <task.yaml>   # real run
node scripts/rsi/orchestrator.mjs --resume --work-root <workRoot>  # continue a killed run
```

Held-out schemas live outside the repo; pass `--heldout <dir>` to the grader
or set `heldoutDir` in the task config. Journals and run reports are written
to the configured workRoot, never committed. Promotion, if the verdict
supports it, is a branch + PR for human merge — the orchestrator never
pushes or merges.

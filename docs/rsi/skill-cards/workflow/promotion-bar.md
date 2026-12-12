# Promotion bar

A candidate is PR-worthy only if all hold, vs same-run baseline:

- Total ≥ baseline + 2.0 on public grading AND held-out grading (if held-out
  is configured).
- Zero gate failures (generate, validate, determinism, row counts).
- No category regression > 1.0 (performance: > 5.0 — identical code swung
  >3 perf points under load in Phase 2 e2e testing; the total margin
  still guards against a real perf loss).
- Diff only in allowed paths; no grader/design/example edits.

Phase 1 winner cleared it: +2.6 public, +2.7 held-out, worst category
delta −0.1. Node D (+0.1 total, realism up) was correctly rejected on a
−1.3 diversity regression. The bar exists to reject plausible-looking
noise; do not lower it mid-run, and do not force a promotion to justify
a run. A run that promotes nothing but records why is a successful run.

Promotion is always a human-reviewed PR. The loop never pushes or merges.

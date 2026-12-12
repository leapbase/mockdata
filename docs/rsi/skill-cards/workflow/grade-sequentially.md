# Grade sequentially, on a quiet machine

Claim: parallel workers destroy performance measurement. In Phase 1, grading
under worker contention swung the performance category 57–93 for identical
code; sequential grading was stable (repeat totals within 0.2).

Rules:

- Workers may run in parallel; grading never does.
- Non-performance categories are load-invariant and can be trusted from a
  contended run; performance cannot.
- For close perf A/B decisions, a warm interleaved bench beats the grader's
  single perf number (Phase 1 node F vs A: grader tied, warm bench +10%).
- Baseline and candidates are graded same session, same machine; deltas are
  the unit, not absolute scores across days.

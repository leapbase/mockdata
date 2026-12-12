# Grader artifacts (fix between runs, never mid-run)

Known measurement artifacts from Phase 0/1:

- Spearman correlation without tie-averaging understates sparse zipf
  columns (true rho −0.93 scored −0.47). Use tie-averaged ranks.
- Small-table diversity is seed-noise dominated; a −1.3 category move can
  be noise (node D). Use a multi-seed median for diversity.
- Performance category is load-sensitive; see workflow/grade-sequentially.

Rule: grader changes land between runs with a re-baseline, never during a
run — mid-run grader edits invalidate every delta in that run. Workers
never edit the grader; allowed-path violations exclude a node.

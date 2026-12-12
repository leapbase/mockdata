# Enum proportions and nullRate

Promise: `enum` (uniform or `enumWeights`) and `nullRate` declare
proportions. Since Phase 1 they are exact counts (largest-remainder,
shuffled), not Bernoulli/uniform draws — realized proportions match the
declaration at any row count, including small tables.

Failure modes:

- Zero-weight enum values must never appear, including after rounding
  allocation at tiny row counts.
- Nullable FK columns: required minPerParent children are not null;
  nulls come from the extra rows only. Exact null counts must respect
  that ordering (Phase 1 test: 4 parents × min 2, nullRate 1 on extras).
- Exact proportions make small-table duplicate/diversity metrics
  seed-sensitive; see failures/grader-artifacts.

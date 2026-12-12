# Determinism / seedability contract

Promise: same schema + same seed = byte-identical output, every run.
The grader hard-gates this (generate twice, compare JSON).

Implications for changes:

- RNG consumption order is part of the contract. A refactor that adds,
  removes, or reorders draws changes same-seed values even if distribution
  is unchanged — that is a behavior change, flag it in the PR.
- Behavior-preserving optimizations must hash-check same-seed output
  (Phase 1 node A did; nodes B/C intentionally changed values and said so).
- No Date.now/Math.random/iteration-order dependence in generation paths.
  Map/Set iteration is insertion-ordered; sorting must be stable and total.

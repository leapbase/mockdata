# after / within date rules

Promise: `after: <col>` (same row or `fkCol.col` on the parent) means the
value is never before that date; `within: N` bounds the gap to at most N
days. Parents generate before children so cross-table rules resolve.

Known failure modes:

- Date truncation made the declared max/within endpoint day unreachable
  (found by Phase 1 node D, fix not yet merged): when a lag is drawn in
  milliseconds and truncated to a day, the final day has near-zero mass.
  Test endpoint reachability explicitly.
- Realism scoring only applies where after/within is declared; schemas
  without it get a neutral realism score (fairness rule, design §3).
- Lag distribution shape (uniform vs clustered) is currently undeclared
  semantics — changing it is a product decision, not a worker choice.

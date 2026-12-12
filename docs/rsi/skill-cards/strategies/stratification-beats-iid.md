# Stratification beats iid sampling for distribution fidelity

Phase 1 nodes B and C: exact-count enum/enumWeights + nullRate
(largest-remainder allocation, shuffled) raised distribution 97.4 → 98.7;
virtual-time stratified Zipf moved FK skew Spearman rho −0.72 → −0.92 at
realistic counts. Tuning iid sampler parameters (e.g. Zipf exponent) does
not move these metrics comparably — variance, not bias, is the error term
at schema row counts.

Rules:

- When the schema declares proportions, allocate exact counts and shuffle;
  don't draw iid and hope.
- Stratified columns are no longer iid: proportions are exact, rows are
  negatively correlated, and same-seed output changes vs iid. Say so in
  the PR; regenerate golden fixtures.
- Stratification interacts with caps (maxPerParent/minPerParent) and
  nullable columns — required children are allocated first, extras after.

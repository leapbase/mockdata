# Bugs found en route (Phase 1)

Loop runs surface latent bugs; record them even when out of node scope:

- Old zipf sampler `floor(n^u) − 1` never picked the last parent
  (fixed by node C's stratified Zipf; see schema-semantics/zipf-fk).
- Date truncation made declared max/within endpoint day unreachable
  (node D, fix not yet merged; see schema-semantics/after-within-dates).
- validate() minPerParent violations swallowed (Phase 0 grader;
  see failures/validate-minperparent).

Next-run candidates from Phase 1: validate() overhead (~17% after perf
nodes), GC/row construction, node D re-test, grader v2 artifacts.

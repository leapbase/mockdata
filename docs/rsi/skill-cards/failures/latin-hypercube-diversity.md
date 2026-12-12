# Node D: Latin-hypercube date/numeric — rejected on diversity

Phase 1 node D stratified integer/float/date draws (Latin hypercube) and
fixed endpoint-day reachability. Total +0.1, realism 95.4 → 95.9,
distribution up — but diversity fell 96.0 → 94.7 (−1.3), breaching the
>1.0 regression bar, so it was not selected.

Analysis: the drop was small-table duplicate-rate seed noise (simulation
says stratification lowers expected duplicates). The idea remains
promising; re-test with more grader seeds / multi-seed diversity median
before judging. Do not resurrect it by lowering the bar — re-measure
properly in a later run. Endpoint-day fix is independently correct and
should land with or without the stratification.

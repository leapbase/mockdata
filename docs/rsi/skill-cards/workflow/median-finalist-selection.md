# Rank finalists by median of repeats, held-out for all of them

Claim: a single grader total includes a load-sensitive performance
category, so max-single-total selection can pick the wrong winner.

Evidence (run 2, 2026-12-11): the combine candidate graded once at
perf 88.7 (total 97.4) and lost the top-candidate slot to node D (97.7);
re-grades were 98.0/97.8 public and 96.8 held-out — the combine was
actually best. Held-out was graded only for the single top node, and
combineTop=3 excluded an eligible node. Verdict was still NO PROMOTION
at margin 1.0 even corrected (+0.9 public / +0.5 held-out), but
selection must not depend on one perf sample.

Fix (orchestrator, rsi/orchestrator-selection-fix): finalists (eligible
nodes + combine) and the baseline are graded `finalistRepeats` times
(default 3, round-robin) and ranked/verdicted by median public and
median held-out totals; held-out is graded for every finalist;
`combineTop` absent/null combines all eligible nodes. Any repeat gate
failure excludes; regression bars apply to median categories.

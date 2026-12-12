# Dedupe by permutation: diversity without distribution change

Claim: duplicate content rows in small-domain tables can be repaired
by permuting one column's values between rows, preserving every
column multiset exactly — distribution unchanged by construction.

Evidence (run 2 node D): pairwise swap + 3-row rotation, strict
eligibility gates, domain-exhausted stops at the floor, bounded
candidate budget. Diversity 96.2 -> 98.6, distribution flat 99.1,
total +0.6 (best single node); duplicate rows in equipment/reviews/
diagnoses -> 0% on grader seeds.

Caveats: no opt-out for schemas that intend duplicates (that needs a
schema change); same-seed output changes only where repairable
duplicates existed.

# Uniform FK means balanced fan-out

Claim: uniform foreign keys should give every parent floor/ceil
children (counts differ by <= 1), not iid uniform picks whose
total-variation error is large when children/parent is small.

Evidence (run 2 node B): stratified queue with seeded shuffle, on top
of the minPerParent prefix, capped by max/unique, nullable exact-count
aware, deferred FKs included. Excluded: zipf, self-ref, primaryKey FK
in table generation, llm FK. Distribution 99.1 -> 99.5, diversity
96.2 -> 96.7, total +0.4.

Same-seed output changes for uniform FK columns; negative correlation
between parents is the same stance as enum/null/zipf stratification.

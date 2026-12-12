# Infer FK detection: name tiers + value containment

Name-only FK guessing misses singularization bugs (cases->cas), suffix
matches (lot_id -> raw_material_lots), shared key columns (USUBJID),
self-refs (manager_id), and role names (head_id -> employees). Tier name
evidence, then score value containment/coverage/distinct-fit; ambiguous
parents claim neither ref. Precision first: a spurious ref is worse than
a missed one. Run 4 node A: relationships 80.1 -> 92.5 alone.

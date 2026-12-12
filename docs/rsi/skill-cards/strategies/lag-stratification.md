# Stratify after/within lags, endpoint reachable

Claim: after/within date lags should be Latin-hypercube quantiles over
the window, and the endpoint day must have real mass.

Evidence (run 2 node C): lag quantiles for after columns only (plain
numeric/date untouched — Phase 1 node D diversity failure avoided:
diversity flat 96.2, realism 95.3 -> 95.9, total +0.1). Date targets
pick a whole day uniformly in the window: endpoint day reachable (was
~zero mass), distinct-lag ratio 0.863 -> 0.983 on examples.

Still open: plain date columns have an unreachable declared-max day.
Datetime endpoints have no whole-day mass by design.

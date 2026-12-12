# All-distinct is not proof of unique

Spurious unique breaks regeneration (baseline: 2/12 schemas). Keep unique
only for identifier-like columns; FK one-to-one needs >=80% parent
coverage. within/maxPerParent: claim only on pile-up/uniform-lag
evidence, estimate >= observed max, capacity-check caps. False caps on
balanced uniform fan-out are the known remaining leak.

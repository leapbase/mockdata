# RSI skill cards

Distilled lessons from RSI loop runs, read by the Designer before proposing
hypotheses and by workers before implementing. Design: `docs/rsi-loop-design.md` §5.

Categories:

- `workflow/` — how a run proceeds, grading and promotion rules.
- `strategies/` — generation techniques with measured outcomes.
- `schema-semantics/` — what each schema feature promises and its failure modes.
- `failures/` — approaches that scored worse, bugs found, grader artifacts.
  This category is the compounding asset; record failures with conditions.

Rules: cards are public-safe (no held-out schemas, seeds, or scores per
held-out case). A card states the claim, the evidence (run, node, numbers),
and when it applies. Memorize drafts cards after a run; a human approves
before they land here.

Seeded 2026-12-11 from Phase 0 (grader) and Phase 1 (first loop run,
baseline 94.6 → winner 97.2 public / 96.2 held-out, merged as PR #2).
Run 2 cards added 2026-12-12 (baseline 97.1, NO PROMOTION at margin 1.0;
all four nodes genuine, combine best on re-grade).

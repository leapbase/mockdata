# Direct randomizer draws

faker `number.int`/`float` allocate and validate an options object per
draw (~14 draws/row, ~15% of runtime + GC in Phase 1). Drawing directly
from faker's underlying randomizer, replicating the v10 formulas including
the no-draw collapsed-range case, is draw-for-draw identical and ~10%
faster warm (node F).

Rules:

- Untyped library internals need a runtime fallback to the public API path
  plus tests that fail loudly if the internal moves.
- Draw-for-draw identity must be tested interleaved against the public API,
  not just by final-output hash on one schema.
- Thread one draw abstraction (`next`) through all generation helpers so
  future mechanism changes touch one seam (see workflow/combine-winners).

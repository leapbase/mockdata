# Perf hot path is faker helpers, not the row loop

Phase 1 profiling (node A): `fromRegExp` re-scanning the pattern and
rebuilding char classes per cell (22.7%), `helpers.multiple` (19.2%), and
`lorem.words` copying the 999-word list per pick dominated; the row loop
itself was not the bottleneck. Precompiling pattern generation per column
and picking lorem words directly took performance 75.9 → 90.8 category
points (~2.4× rows/s in the final assembly).

Rules:

- Profile before optimizing; helper-library overhead per cell is the usual
  suspect in generation code.
- Precompile per column, not per cell, anything derived from the schema.
- Replicating the library's RNG consumption order preserves same-seed
  output exactly — always hash-check same-seed output before/after a
  "behavior-preserving" optimization.
- Pin replicated library behavior with a test so a faker upgrade fails
  loudly instead of silently changing output.

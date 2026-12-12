# Combining winners

Combining disjoint-concern winners stacks gains (Phase 1: A perf + B
distribution + C zipf combined cleanly, distribution 98.7 → 99.1, total
97.3 vs best single 96.9). Conflicts concentrate where mechanisms touch the
same draw sites (B/C stratified logic vs F fast draws: 5 conflicts in
generate.ts).

Rules:

- Cherry-pick in node order; never force a conflicted combine — record it
  and let a human or a dedicated child node resolve.
- When resolving, keep the semantics of the distribution change and thread
  the faster mechanism through it (one `next` draw abstraction through all
  helpers is the clean seam).
- Re-grade the assembly; combined same-seed output may need test pins
  re-pinned when semantics intentionally changed (enum/zipf/null values).
- A mutation child of the best node (Phase 1 F) is as valuable as a combine;
  budget for both.

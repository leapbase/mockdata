# validate() fast path

Claim: after Phase 1, validate() was ~22% of generate() self-time and
most of it was column-constant work repeated per row.

Evidence (run 2 node A): hoist column-constant work, plain for loop,
skip columns where no check can fire, count children only when
cap/minPerParent reads them. Violation messages/order/counts
byte-identical; same-seed hash preserved. Interleaved A/B: validate
-43..-48%, generate -11..-17%; grader perf 89.2 -> 92.3, total +0.5.

Next hot spots: row construction / generateCell dispatch, pattern
drawChars + GC, pickZipf heap.

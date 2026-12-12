# Zipf foreign keys

Promise: `distribution: zipf` on a ref column means a few parents enrol
most children, earlier parents heavier. The grader scores the declared
semantics (Gini band + monotone decay), not a specific formula, so a
better Zipf implementation can win.

Known failure modes:

- The pre-Phase-1 sampler `floor(n^u) − 1` never picked the last parent
  (2 parents ⇒ always parent 0). Boundary parents are the first thing to
  test in any fan-out sampler.
- Caps interact: maxPerParent truncates the head, minPerParent lifts the
  tail; realized skew at small parent counts is dominated by caps, not
  the sampler.
- Stratified (virtual-time) assignment beats iid draws for realized skew
  at realistic counts; see strategies/stratification-beats-iid.

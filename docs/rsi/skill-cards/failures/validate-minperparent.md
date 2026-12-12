# Bug: validate() swallowed minPerParent violations

Found by the Phase 0 grader, which checks minPerParent independently.
`validate()` recorded violations with `bad.push(...)` instead of the local
`push(...)` helper, so they never incremented the violation total (and
bypassed the 100-entry cap): validate() never threw for a parent with too
few children. Fixed in PR #1 with regression tests (single violation
count/message; 150 violations report total 150, kept list capped at 100).

Lesson: an independent grader finds bugs the product's own validator
shares assumptions with. When adding a violation type to validate(), use
the counting helper and test the total, not just the message.

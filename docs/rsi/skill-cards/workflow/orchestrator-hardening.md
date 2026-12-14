# Orchestrator hardening: resume, parallel workers, combine orderings

Run 3's orchestrator was killed by a background-process lifetime limit
mid-run and the run had to restart from scratch; automatic combine
conflicted in runs 3 and 4 and left only a bare "conflicted" verdict.
Hardening (2026-12-13) fixes all three without changing selection rules:

- **Resume** (`--resume --work-root <dir>`): state is reconstructed from
  `journal.jsonl` + `config.snapshot.json` in the workRoot — no original
  config path needed, snapshot settings/baseSha are authoritative.
  Completed baseline/nodes/grades/repeats/held-out rounds are never
  redone. A node with `node_start` but no `node_finish` was killed
  mid-worker: it is journaled `node_interrupted`, its partial
  worktree/branch is discarded wholesale, and the worker re-runs fresh.
  Partial commits are never silently treated as a completed node — the
  safe rule costs one worker re-run, the unsafe one corrupts selection.
  Wall-clock budget restarts on resume. Run long runs detached
  (nohup/setsid) so a coordinator lifetime limit cannot kill them.
- **Parallel workers, sequential grading** (`workerParallelism`, default
  1, capped 4): workers overlap in their own worktrees; grading is
  synchronous and cannot overlap itself. `grade_start`/`grade_finish`
  journal events (with `seq` on every event) make sequentiality
  auditable after the fact. Parallel grading remains forbidden — it
  corrupts the performance category (Phase 1: identical code swung
  57–93).
- **Conflict-aware combine** (`combineAttempts`, default 4): tries
  cherry-pick orderings (score desc/asc, config order, smallest diff
  first; deduped) before giving up, resetting the combine worktree clean
  between attempts. On total conflict it emits a coordinator-assembly
  handoff in journal + report: node branches/commits, conflicted files
  per attempt, suggested order (the ordering that applied the most
  nodes). Never force-merge; never leave a conflicted worktree behind.

Still out of scope: USD budget enforcement (recorded only) and sandbox
isolation for held-out (withheld by env omission, not filesystem
permissions).

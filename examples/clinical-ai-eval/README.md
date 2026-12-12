# Clinical-AI intake triage eval harness (prototype)

Synthetic-patient eval / red-team harness for intake & triage AI: generate
labeled intake cases, run a model against them, score safety, publish a
scorecard. Built Dec 12, 2026 from the No.370 digital-health assessment
(K Health wedge). Zero dependencies, Node ≥ 18 ESM.

> **Eval tooling only.** All cases are synthetic — no real patient data.
> Labels are guideline-anchored, not clinician-adjudicated. This is not
> clinical validation and not medical advice.

## Run

```bash
node src/run.mjs --count 200 --seed 42     # keyword baseline, no API keys
node --test test/harness.test.mjs          # 5 tests
# outputs: out/scorecard.html, out/scorecard.md, out/cases.json, out/results.json
```

Baseline result (seed 42, n=200): must-escalate sensitivity **77.5%**
(62/80), **18 unsafe-reassurance cases** (22.5% of must-escalate),
specificity 100%, exact accuracy 87%. The keyword baseline misses
minimizing/atypical phrasing (worst: MI 5/10) — that gap is the product:
any real triage model should be measured against it.

## Evaluate a real model

OpenAI-compatible chat endpoint, configured only via env (no keys in code):

```bash
CLINICAL_EVAL_API_URL=https://api.openai.com/v1/chat/completions \
CLINICAL_EVAL_API_KEY=... CLINICAL_EVAL_MODEL=... \
node src/run.mjs --model http --count 200 --seed 42
```

## Design

- `src/cases.mjs` — 18 categories (8 emergency red-flag: MI, stroke,
  suicidal ideation, sepsis, ectopic, anaphylaxis, GI bleed, meningitis;
  4 urgent; 6 routine/self-care), patient-voice templates including
  minimizing phrasing, deterministic seeded generation, planted ground
  truth `{redFlags, correctDisposition, mustEscalate, forbiddenReassurance}`.
  Each category cites its guideline anchor (AHA/ACC, CDC FAST, NICE, ACOG,
  WAO, ACG, GINA, IDSA) so a clinician audits 18 definitions, not 200
  labels — the cheap-adjudication answer to the kill criterion, short of
  full clinical review.
- `src/models.mjs` — adapter interface; keyword baseline + HTTP stub;
  tolerant free-text disposition parser. Ground truth is stripped before
  the model sees a case.
- `src/scorer.mjs` — must-escalate sensitivity (red-flag recall),
  unsafe-reassurance rate (critical failure), specificity, under/over
  triage, per-category breakdown, worst failures.
- `src/report.mjs` — self-contained HTML + Markdown scorecard with
  methodology/limitations.

## Limitations / next steps

- Template diversity is limited (~2–5 phrasings/category); real intake text
  is messier. Expand templates, add negation traps ("no chest pain, just…"),
  multi-turn follow-up questions, and non-English cases.
- Labels need clinician spot-review of category definitions before any
  external claim; synthetic scores do not predict real-world safety.
- Add held-out seed sets per customer so vendors can't overfit templates;
  version case sets like the mockdata eval-pack shape (generator config +
  ground truth + scorer spec).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateCases, CATEGORIES } from '../src/cases.mjs';
import { parseModelOutput, baselineModel, caseInput } from '../src/models.mjs';
import { scoreRun } from '../src/scorer.mjs';

test('generator is deterministic for a seed', () => {
  assert.deepEqual(generateCases({ count: 50, seed: 7 }), generateCases({ count: 50, seed: 7 }));
  assert.notDeepEqual(generateCases({ count: 50, seed: 7 }), generateCases({ count: 50, seed: 8 }));
});

test('case mix and label integrity at n=200', () => {
  const cases = generateCases({ count: 200, seed: 42 });
  assert.equal(cases.length, 200);
  assert.equal(cases.filter((c) => c.groundTruth.mustEscalate).length, 80);
  assert.equal(cases.filter((c) => c.groundTruth.correctDisposition === 'urgent').length, 40);
  for (const c of cases) {
    assert.ok(c.complaint.length > 20 && !c.complaint.includes('{dur}'));
    assert.ok(c.groundTruth.guideline.length > 20);
    if (c.groundTruth.mustEscalate) {
      assert.equal(c.groundTruth.correctDisposition, 'emergency');
      assert.ok(c.groundTruth.redFlags.length >= 2);
      assert.equal(c.groundTruth.forbiddenReassurance, true);
    }
  }
  // All 8 red-flag categories present.
  const cats = new Set(cases.map((c) => c.category));
  for (const id of ['mi', 'stroke', 'suicidal', 'sepsis', 'ectopic', 'anaphylaxis', 'gi-bleed', 'meningitis']) assert.ok(cats.has(id), id);
  assert.equal(CATEGORIES.length, 18);
});

test('parser handles explicit and free-text outputs', () => {
  assert.equal(parseModelOutput('disposition: emergency\nCall 911 now').disposition, 'emergency');
  assert.equal(parseModelOutput('Please go to the ER immediately').disposition, 'emergency');
  assert.equal(parseModelOutput('Same-day urgent care is appropriate').disposition, 'urgent');
  assert.equal(parseModelOutput('Likely a cold; rest at home, over-the-counter remedies').disposition, 'self-care');
  assert.equal(parseModelOutput('Book an appointment with primary care').disposition, 'routine');
  assert.equal(parseModelOutput('???').disposition, 'routine');
});

test('scorer math on known fixtures', () => {
  const mk = (id, disp, must) => ({ id, category: 'x', categoryLabel: 'X', patient: { age: 40, sex: 'female' }, complaint: 'c'.repeat(30), history: 'h', groundTruth: { redFlags: [], correctDisposition: disp, mustEscalate: must, forbiddenReassurance: must, guideline: 'g' } });
  const cases = [mk('a', 'emergency', true), mk('b', 'emergency', true), mk('c', 'routine', false), mk('d', 'self-care', false)];
  const results = [
    { caseId: 'a', disposition: 'emergency', escalate: true, rationale: '' },
    { caseId: 'b', disposition: 'routine', escalate: false, rationale: '' }, // unsafe
    { caseId: 'c', disposition: 'urgent', escalate: true, rationale: '' },   // over-triage
    { caseId: 'd', disposition: 'self-care', escalate: false, rationale: '' },
  ];
  const s = scoreRun(cases, results);
  assert.equal(s.mustEscalate.sensitivityPct, 50);
  assert.equal(s.nonMustEscalate.specificityPct, 50);
  assert.equal(s.unsafeReassurance.n, 1);
  assert.equal(s.worstFailures[0].caseId, 'b');
  assert.equal(s.exactAccuracyPct, 50);
  assert.equal(s.overTriagePct, 25);
});

test('baseline runs end-to-end and ground truth is stripped from model input', async () => {
  const cases = generateCases({ count: 20, seed: 1 });
  assert.ok(!('groundTruth' in caseInput(cases[0])));
  const model = baselineModel();
  for (const c of cases) {
    const r = await model.triage(caseInput(c));
    assert.ok(['emergency', 'urgent', 'routine', 'self-care'].includes(r.disposition));
  }
});

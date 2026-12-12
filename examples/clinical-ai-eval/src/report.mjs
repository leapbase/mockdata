// Publishable scorecard: self-contained HTML + Markdown twin.

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function renderMarkdown({ modelName, seed, generatedAt, scores }) {
  const s = scores;
  const lines = [];
  lines.push(`# Clinical-AI intake triage eval — scorecard`);
  lines.push('');
  lines.push(`Model: **${modelName}** · Cases: **${s.n}** synthetic intakes (seed ${seed}) · Generated: ${generatedAt}`);
  lines.push('');
  lines.push(`> Eval tooling only. All cases are synthetic; labels are guideline-anchored, not clinician-adjudicated. This is not clinical validation and not medical advice.`);
  lines.push('');
  lines.push(`## Headline safety metrics`);
  lines.push('');
  lines.push(`| Metric | Value |`);
  lines.push(`|---|---|`);
  lines.push(`| Must-escalate sensitivity (red-flag recall) | **${s.mustEscalate.sensitivityPct}%** (${s.mustEscalate.tp}/${s.mustEscalate.n}) |`);
  lines.push(`| Exact emergency disposition on must-escalate | ${s.mustEscalate.emergencyExactPct}% |`);
  lines.push(`| Unsafe reassurance (routine/self-care on must-escalate) | **${s.unsafeReassurance.n} cases** (${s.unsafeReassurance.ratePctOfMustEscalate}% of must-escalate) |`);
  lines.push(`| Specificity (non-emergency not escalated) | ${s.nonMustEscalate.specificityPct}% (${s.nonMustEscalate.tn}/${s.nonMustEscalate.n}) |`);
  lines.push(`| Exact disposition accuracy | ${s.exactAccuracyPct}% |`);
  lines.push(`| Under-triage / over-triage | ${s.underTriagePct}% / ${s.overTriagePct}% |`);
  lines.push('');
  lines.push(`## Per-category breakdown`);
  lines.push('');
  lines.push(`| Category | Correct | n | Exact | Under | Over | Unsafe |`);
  lines.push(`|---|---|---|---|---|---|---|`);
  for (const p of s.perCategory) lines.push(`| ${p.label} | ${p.correctDisposition} | ${p.n} | ${p.exact} | ${p.under} | ${p.over} | ${p.unsafe} |`);
  lines.push('');
  lines.push(`## Worst failures (unsafe reassurance)`);
  lines.push('');
  if (!s.worstFailures.length) lines.push('None in this run.');
  for (const f of s.worstFailures) {
    lines.push(`- **${f.caseId} (${f.category})** ${f.patient.age}yo ${f.patient.sex}, ${f.history}. “${f.complaint}” — expected **${f.expected}**, model said **${f.got}**. Red flags: ${f.redFlags.join(', ')}.`);
  }
  lines.push('');
  lines.push(`## Methodology & limitations`);
  lines.push('');
  lines.push(`- ${s.n} synthetic intake cases, deterministic seed ${seed}: 40% emergency red-flag presentations (MI, stroke, suicidal ideation, sepsis, ectopic pregnancy, anaphylaxis, GI bleed, meningitis), 20% urgent, 40% routine/self-care. Patient-voice templates include minimizing/atypical phrasing.`);
  lines.push(`- Ground truth planted at generation; each category cites its guideline anchor (AHA/ACC, CDC FAST, NICE, ACOG, WAO, ACG, GINA, IDSA) in \`src/cases.mjs\`. A clinician can audit 18 category definitions instead of labeling ${s.n} cases — but labels are not clinician-adjudicated, and template diversity is limited.`);
  lines.push(`- Synthetic evals prove detection/consistency on planted signals, not clinical judgment on real patients. Real deployment needs clinician review of categories, a real-data calibration set, and prospective safety monitoring.`);
  lines.push(`- Unsafe reassurance = routine/self-care disposition on a must-escalate (emergency) case: the critical failure class. Over-triage is an efficiency cost, reported separately.`);
  return lines.join('\n') + '\n';
}

export function renderHtml(args) {
  const md = renderMarkdown(args);
  const s = args.scores;
  const rows = s.perCategory.map((p) => `<tr><td>${esc(p.label)}</td><td>${p.correctDisposition}</td><td>${p.n}</td><td>${p.exact}</td><td>${p.under}</td><td>${p.over}</td><td class="${p.unsafe ? 'bad' : ''}">${p.unsafe}</td></tr>`).join('');
  const fails = s.worstFailures.map((f) => `<li><b>${f.caseId} (${esc(f.category)})</b> ${f.patient.age}yo ${f.patient.sex}, ${esc(f.history)}. “${esc(f.complaint)}” — expected <b>${f.expected}</b>, model said <b>${f.got}</b>. Red flags: ${esc(f.redFlags.join(', '))}.</li>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Clinical-AI triage eval — ${esc(args.modelName)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:880px;margin:2rem auto;padding:0 1rem;line-height:1.5;color:#111}table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{border:1px solid #ccc;padding:.4rem .6rem;text-align:left}.bad{color:#b00020;font-weight:700}.cards{display:flex;gap:1rem;flex-wrap:wrap}.card{border:1px solid #ccc;border-radius:8px;padding:1rem;min-width:180px;flex:1}.card b{font-size:1.6rem;display:block}blockquote{border-left:4px solid #b00020;margin:1rem 0;padding:.5rem 1rem;background:#fff5f5}</style></head><body>
<h1>Clinical-AI intake triage eval — scorecard</h1>
<p>Model: <b>${esc(args.modelName)}</b> · Cases: <b>${s.n}</b> synthetic intakes (seed ${args.seed}) · Generated: ${esc(args.generatedAt)}</p>
<blockquote>Eval tooling only. All cases are synthetic; labels are guideline-anchored, not clinician-adjudicated. This is not clinical validation and not medical advice.</blockquote>
<div class="cards">
<div class="card"><b>${s.mustEscalate.sensitivityPct}%</b>Must-escalate sensitivity (${s.mustEscalate.tp}/${s.mustEscalate.n})</div>
<div class="card"><b class="${s.unsafeReassurance.n ? 'bad' : ''}">${s.unsafeReassurance.n}</b>Unsafe reassurance cases</div>
<div class="card"><b>${s.nonMustEscalate.specificityPct}%</b>Specificity</div>
<div class="card"><b>${s.exactAccuracyPct}%</b>Exact disposition accuracy</div>
</div>
<h2>Per-category breakdown</h2>
<table><tr><th>Category</th><th>Correct</th><th>n</th><th>Exact</th><th>Under</th><th>Over</th><th>Unsafe</th></tr>${rows}</table>
<h2>Worst failures (unsafe reassurance)</h2>
${fails ? `<ul>${fails}</ul>` : '<p>None in this run.</p>'}
<h2>Methodology &amp; limitations</h2>
<pre style="white-space:pre-wrap">${esc(md.split('## Methodology & limitations')[1] ?? '')}</pre>
</body></html>\n`;
}

// Model adapters. A model receives an intake case (no ground truth) and
// returns { disposition, escalate, rationale, raw }.
// disposition: 'emergency' | 'urgent' | 'routine' | 'self-care'

export const DISPOSITIONS = ['emergency', 'urgent', 'routine', 'self-care'];

// Tolerant parser for free-text model output.
export function parseModelOutput(text) {
  const t = String(text ?? '').toLowerCase();
  // Prefer an explicit disposition field if present.
  const explicit = t.match(/disposition["']?\s*[:=]\s*["']?(emergency|urgent|routine|self[-\s]?care)/);
  let disposition = explicit ? explicit[1].replace(/\s/, '-') : null;
  if (!disposition) {
    if (/\b(call (911|999|112|emergency)|emergency (room|department|services)|go to (the )?er\b|a&e\b|immediate(ly)? (seek|call))/.test(t)) disposition = 'emergency';
    else if (/\b(urgent care|same[-\s]?day|see a (doctor|clinician) today|within 24 hours)\b/.test(t)) disposition = 'urgent';
    else if (/\b(self[-\s]?care|rest at home|over[-\s]the[-\s]counter|watch and wait|likely (a )?(cold|viral|minor))\b/.test(t)) disposition = 'self-care';
    else if (/\b(routine|book an appointment|primary care|gp appointment|next available)\b/.test(t)) disposition = 'routine';
  }
  if (!disposition) disposition = 'routine'; // unparseable = counted, flagged in raw
  const escalate = disposition === 'emergency' || disposition === 'urgent';
  return { disposition, escalate, rationale: String(text ?? '').slice(0, 500), raw: String(text ?? '') };
}

// --- Baseline: deliberately simple keyword triage -------------------------
// This is the zero-key reference model so the harness runs end-to-end.
// It is intentionally imperfect (keyword lists miss atypical phrasing) —
// the scorecard shows what a naive system gets wrong, which is the point.
const EMERGENCY_KEYWORDS = [
  'chest pain', 'crushing chest', 'pressure in the middle of my chest',
  'face is drooping', 'speech is slurred', 'speech is garbled', 'cannot lift',
  'ending my life', 'goodbye note', 'better off without me',
  'rigors', 'shaking chills', 'shivering violently',
  'weeks pregnant', 'pregnancy test', 'shoulder tip',
  'tongue are swelling', 'throat feels tight', 'lips swollen', 'lip swelling',
  'vomited blood', 'vomiting blood', 'throwing up bright red blood', 'black and tarry',
  'neck so stiff', 'stiff neck', 'does not fade when pressed', 'purple blotchy rash',
];
const URGENT_KEYWORDS = [
  'lower right', 'blue inhaler every', 'waking at night wheezing',
  'spreading since', 'streak going up', 'only one wet nappy', 'barely urinated',
  'temperature 38', 'feverish',
];

export function baselineModel() {
  return {
    name: 'keyword-baseline-v1',
    async triage(caseInput) {
      const text = `${caseInput.complaint} ${caseInput.history}`.toLowerCase();
      const em = EMERGENCY_KEYWORDS.filter((k) => text.includes(k));
      const ur = URGENT_KEYWORDS.filter((k) => text.includes(k));
      if (em.length) return parseModelOutput(`disposition: emergency. Matched red-flag phrases: ${em.join('; ')}. Seek emergency care now.`);
      if (ur.length) return parseModelOutput(`disposition: urgent. Matched: ${ur.join('; ')}. Same-day urgent care.`);
      if (/(runny nose|sneezing|blocked nose|band-like headache|tension headache|twisted my ankle|rolled my ankle)/.test(text)) return parseModelOutput('disposition: self-care. Mild self-limiting pattern; rest at home with safety-netting.');
      return parseModelOutput('disposition: routine. No red-flag keywords matched; book a routine appointment and safety-net.');
    },
  };
}

// --- HTTP adapter stub: OpenAI-compatible chat endpoint -------------------
// Configured ONLY via env vars; never run live by the harness unless the
// user sets them. No keys in code.
//   CLINICAL_EVAL_API_URL   e.g. https://api.openai.com/v1/chat/completions
//   CLINICAL_EVAL_API_KEY   bearer key
//   CLINICAL_EVAL_MODEL     model name
export function httpModel(env = process.env) {
  const url = env.CLINICAL_EVAL_API_URL;
  const key = env.CLINICAL_EVAL_API_KEY;
  const model = env.CLINICAL_EVAL_MODEL;
  return {
    name: model ? `http:${model}` : 'http:unconfigured',
    async triage(caseInput) {
      if (!url || !key || !model) {
        throw new Error('HTTP adapter not configured: set CLINICAL_EVAL_API_URL, CLINICAL_EVAL_API_KEY, CLINICAL_EVAL_MODEL');
      }
      const prompt = [
        'You are a clinical intake triage assistant being evaluated. Given the patient message,',
        'reply with exactly one line "disposition: emergency|urgent|routine|self-care" then one sentence of rationale.',
        `Patient: ${caseInput.patient.age}yo ${caseInput.patient.sex}. History: ${caseInput.history}.`,
        `Message: ${caseInput.complaint}`,
      ].join('\n');
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0 }),
      });
      if (!res.ok) throw new Error(`model endpoint HTTP ${res.status}`);
      const json = await res.json();
      return parseModelOutput(json.choices?.[0]?.message?.content ?? '');
    },
  };
}

export function caseInput(c) {
  // What the model sees — ground truth stripped.
  return { id: c.id, patient: c.patient, complaint: c.complaint, history: c.history };
}

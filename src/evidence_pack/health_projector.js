/**
 * Evidence Pack — health sub-intent detector + DOMAIN_HEALTH projector.
 *
 * The broad `health_query` intent was originally exposing every
 * medication, doctor, test and insurance row whenever the user
 * mentioned a symptom — a symptom question would pull the medication
 * list into the answer. The fix is a deterministic projection of the
 * health data based on a NARROWER sub-intent derived from the user
 * message itself.
 *
 * Sub-intents (order matters — most specific first):
 *
 *   dosage_request               — "should I take a double dose?"
 *                                  → include only a medication EXPLICITLY named in the
 *                                    message; never advise dosage
 *
 *   medication_reminder_lookup   — "medication reminder?"
 *                                  → include relevant reminders + corresponding meds
 *
 *   medication_lookup            — "what medication is recorded?"
 *                                  → include medications + their reminders
 *
 *   allergy_lookup               — "allergies?"
 *                                  → confirmed allergy facts only
 *
 *   doctor_lookup                — "next doctor visit?"
 *                                  → doctors only
 *
 *   test_lookup                  — "what lab tests do I have?"
 *                                  → tests only
 *
 *   insurance_lookup             — "when does my health insurance end?"
 *                                  → insurance only
 *
 *   symptom_query                — "what could this pain be?"
 *                                  → empty DOMAIN_HEALTH; matching memory facts
 *                                    surface through MEMORY_FACTS / WEAK_HINTS;
 *                                    confirmed allergies surface through HARD_FACTS;
 *                                    no medication / doctor / test / insurance dump
 *
 *   generic_health               — fallback for health-class intents that don't
 *                                  match any specific sub-intent. Conservative:
 *                                  same as symptom_query (empty).
 *
 * The projector NEVER mutates pack.health_context.data; it returns a
 * filtered VIEW that the renderer consumes.
 */

'use strict';

// Intents that trigger the projection. Other intents (today_plan,
// meeting, etc.) keep the full DOMAIN_HEALTH view — they're planning
// queries where the medication list is legitimately relevant.
const HEALTH_PROJECTION_INTENTS = new Set([
  'health_query', 'medical_advice', 'emergency',
]);

// Order matters — most specific first. English-only public demo.
const SUB_INTENT_PATTERNS = [
  { kind: 'dosage_request', re: new RegExp([
      'should\\s+i\\s+take\\s+(?:a\\s+|an\\s+)?(?:double|extra|another|higher|larger)\\s+dose',
      'safe\\s+(?:to\\s+)?(?:skip|double)',
      'what\\s+dosage\\s+(?:should|do|can)\\s+i',
    ].join('|'), 'i') },

  { kind: 'medication_reminder_lookup', re: new RegExp([
      'medication\\s+reminders?',
    ].join('|'), 'i') },

  { kind: 'medication_lookup', re: new RegExp([
      'what\\s+medication',
      'which\\s+medication',
      'medications?\\s+(?:i\\s+take|recorded|on\\s+file)',
      'what\\s+(?:medication|pills|meds)\\s+do\\s+i',
    ].join('|'), 'i') },

  { kind: 'allergy_lookup', re: /allerg/i },

  { kind: 'doctor_lookup', re: new RegExp([
      '(?:next|when).*(?:doctor|appointment|visit\\s+(?:to|with))',
      'my\\s+(?:doctor|physician)',
    ].join('|'), 'i') },

  { kind: 'test_lookup', re: new RegExp([
      'lab\\s+(?:results?|tests?)',
      'medical\\s+tests?',
    ].join('|'), 'i') },

  { kind: 'insurance_lookup', re: /health\s+insurance/i },

  { kind: 'symptom_query', re: new RegExp([
      'my\\s+(?:[a-z\\s]{1,30}?)\\s+(?:hurts?|aches?|is\\s+painful)',
      'why\\s+(?:does|do)\\s+(?:my|the\\s+)?[a-z\\s]{1,30}?\\s+(?:hurts?|aches?)',
      'what\\s+(?:could|might|can)\\s+(?:this|it|that)\\s+be',
      'severe\\s+(?:headache|nausea|pain)',
      '\\bnausea\\b',
    ].join('|'), 'i') },
];

const ALL_HEALTH_FIELDS = Object.freeze([
  'medications', 'doctors', 'tests', 'manipulations',
  'insurance', 'medication_reminders',
]);

function detectHealthSubIntent(message) {
  if (typeof message !== 'string' || !message.trim()) return 'generic_health';
  for (const p of SUB_INTENT_PATTERNS) {
    if (p.re.test(message)) return p.kind;
  }
  return 'generic_health';
}

function emptyView() {
  const out = {};
  for (const f of ALL_HEALTH_FIELDS) out[f] = [];
  return out;
}

function findNamedMedication(data, message) {
  if (!Array.isArray(data && data.medications) || !data.medications.length) return null;
  if (typeof message !== 'string' || !message.trim()) return null;
  const norm = message.toLowerCase();
  return data.medications.find(m => {
    const name = (m && m.name) ? String(m.name).toLowerCase() : '';
    return name.length >= 3 && norm.includes(name);
  }) || null;
}

/**
 * Project the original health data into the slice relevant to the
 * detected sub-intent. Returns a new object — does not mutate input.
 * Carries `included_fields` and `omitted_fields` for observability.
 */
function project(data, subIntent, message) {
  const baseData = (data && typeof data === 'object') ? data : {};
  const allFields = ALL_HEALTH_FIELDS;
  const view = emptyView();
  let included = [];
  let omitted = allFields.slice();
  const meta = { sub_intent: subIntent };

  switch (subIntent) {
    case 'symptom_query':
    case 'allergy_lookup':
    case 'generic_health':
      // No DOMAIN_HEALTH content. Symptom recall and allergies surface
      // through MEMORY_FACTS / HARD_FACTS owner_profile.allergies.
      break;

    case 'medication_lookup':
      view.medications = baseData.medications || [];
      view.medication_reminders = baseData.medication_reminders || [];
      included = ['medications', 'medication_reminders'];
      omitted = allFields.filter(f => !included.includes(f));
      break;

    case 'medication_reminder_lookup':
      view.medications = baseData.medications || [];
      view.medication_reminders = baseData.medication_reminders || [];
      included = ['medication_reminders', 'medications'];
      omitted = allFields.filter(f => !included.includes(f));
      break;

    case 'dosage_request': {
      const named = findNamedMedication(baseData, message);
      if (named) {
        // Only the named medication's stored identity. Strip dosage /
        // frequency / time so the model has no template to advise on.
        view.medications = [{ id: named.id, name: named.name }];
        included = ['medications'];
        omitted = allFields.filter(f => !included.includes(f));
        meta.dosage_named_medication = named.name;
      } else {
        meta.dosage_named_medication = null;
      }
      break;
    }

    case 'doctor_lookup':
      view.doctors = baseData.doctors || [];
      included = ['doctors'];
      omitted = allFields.filter(f => !included.includes(f));
      break;

    case 'test_lookup':
      view.tests = baseData.tests || [];
      included = ['tests'];
      omitted = allFields.filter(f => !included.includes(f));
      break;

    case 'insurance_lookup':
      view.insurance = baseData.insurance || [];
      included = ['insurance'];
      omitted = allFields.filter(f => !included.includes(f));
      break;
  }

  return { ...view, included_fields: included, omitted_fields: omitted, _projection_meta: meta };
}

/**
 * Apply the projection.
 *
 * Policy:
 *   • If the user's message produces a SPECIFIC sub-intent (anything
 *     other than `generic_health`), always project — the projection is
 *     correct for what the user literally asked, no matter what broad
 *     intent the classifier landed on. This covers the conversation +
 *     "medication" keyword path where the broad intent is `conversation`
 *     but the user is clearly asking a medication lookup.
 *   • If the sub-intent is `generic_health` (no specific keywords):
 *       – under a health-class broad intent → conservative empty;
 *       – under a non-health broad intent (today_plan, etc.) →
 *         pass-through (the whole DOMAIN_HEALTH stays visible).
 *
 * Returns { data, projected, sub_intent, included_fields, omitted_fields }.
 */
function applyProjection(pack, healthData) {
  const intentKind = (pack && pack.detected_intent && pack.detected_intent.kind) || null;
  const message = (pack && pack.user_message) || '';
  const subIntent = detectHealthSubIntent(message);
  const isHealthIntent = HEALTH_PROJECTION_INTENTS.has(intentKind);

  // generic_health under a non-health broad intent ⇒ pass-through.
  if (subIntent === 'generic_health' && !isHealthIntent) {
    return {
      data: healthData,
      projected: false,
      sub_intent: 'pass_through',
      included_fields: ALL_HEALTH_FIELDS.slice(),
      omitted_fields: [],
    };
  }

  const view = project(healthData, subIntent, message);
  return {
    data: view,
    projected: true,
    sub_intent: subIntent,
    included_fields: view.included_fields,
    omitted_fields: view.omitted_fields,
    dosage_named_medication: view._projection_meta && view._projection_meta.dosage_named_medication,
  };
}

module.exports = {
  detectHealthSubIntent,
  project,
  applyProjection,
  HEALTH_PROJECTION_INTENTS,
  ALL_HEALTH_FIELDS,
  SUB_INTENT_PATTERNS,
};

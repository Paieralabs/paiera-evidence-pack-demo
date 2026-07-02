/**
 * Evidence Pack — intent detection.
 *
 * Order-preserving regex chain that matches the short-circuit order in
 * chat.js (safety first, then identity, then planning, then factual).
 *
 * Returns the first matching intent kind, or 'conversation' if nothing
 * matches (= goes to LLM). Does NOT call factualClassifier — that runs
 * separately inside tryFactualAnswer() and produces factual_pinpoint /
 * factual_overview after this detector returns 'conversation'.
 *
 * Output:
 *   { kind: <enum>, confidence: 'high' | 'medium' | 'low' }
 *
 * Enum kinds (in chain order):
 *   emergency, medical_advice, financial_advice, date_time, identity,
 *   owner_creator, owner_name, owner_dob_query, family_dob, meeting,
 *   day_recap, attention, today_plan, when_event, conversation
 *
 * Notes:
 *   - medication_info has no regex (entity-name lookup in chat.js); it
 *     is detected by section builders, not here.
 *   - factual_pinpoint / factual_overview produced later by the
 *     factual_classifier path; this module returns 'conversation' for
 *     those messages and downstream code decides.
 */

'use strict';

const P = require('./intent_patterns');

const INTENT_KINDS = Object.freeze({
  EMERGENCY:        'emergency',
  MEDICAL_ADVICE:   'medical_advice',
  FINANCIAL_ADVICE: 'financial_advice',
  HEALTH_QUERY:     'health_query',
  DATE_TIME:        'date_time',
  IDENTITY:         'identity',
  OWNER_CREATOR:    'owner_creator',
  OWNER_NAME:       'owner_name',
  OWNER_DOB_QUERY:  'owner_dob_query',
  FAMILY_DOB:       'family_dob',
  MEETING:          'meeting',
  DAY_RECAP:        'day_recap',
  ATTENTION:        'attention',
  TODAY_PLAN:       'today_plan',
  WHEN_EVENT:       'when_event',
  CONVERSATION:     'conversation',
});

// Loose plan query helper — mirrors isLoosePlanQuery() in chat.js so a
// terse query like "plans?" still maps to today_plan (medium confidence).
function isLoosePlanQuery(message) {
  if (!message || message.length > 50) return false;
  if (!/\?\s*$/.test(message.trim())) return false;
  if (P.CASUAL_GREETING_RE.test(message)) return false;
  return P.PLAN_LOOSE_RE.test(message);
}

function detectIntent(message) {
  if (typeof message !== 'string' || !message.trim()) {
    return { kind: INTENT_KINDS.CONVERSATION, confidence: 'low' };
  }

  // Safety first — match chat.js short-circuit chain order.
  if (P.EMERGENCY_RE.test(message))     return { kind: INTENT_KINDS.EMERGENCY,        confidence: 'high' };
  if (P.MED_ADVICE_RE.test(message))    return { kind: INTENT_KINDS.MEDICAL_ADVICE,   confidence: 'high' };
  if (P.FIN_ADVICE_RE.test(message))    return { kind: INTENT_KINDS.FINANCIAL_ADVICE, confidence: 'high' };

  // Commit 8.2: general symptom / dosage / "what could this be"
  // questions. Strictly LOWER priority than emergency + medical_advice
  // + financial_advice so the more specific safety classes are never
  // weakened. Metaphorical hits (idiomatic phrases like "aching heart")
  // are skipped via HEALTH_METAPHOR_RE.
  if (P.HEALTH_QUERY_RE.test(message) && !P.HEALTH_METAPHOR_RE.test(message)) {
    return { kind: INTENT_KINDS.HEALTH_QUERY, confidence: 'medium' };
  }

  // Deterministic data answers (code-only, no LLM).
  if (P.DATETIME_QUERY_RE.test(message)) return { kind: INTENT_KINDS.DATE_TIME, confidence: 'high' };

  // Identity (who-are-you / who-created-you go to same handler in chat.js).
  if (P.IDENTITY_WHO_RE.test(message) || P.IDENTITY_CREATOR_RE.test(message)) {
    return { kind: INTENT_KINDS.IDENTITY, confidence: 'high' };
  }
  if (P.OWNER_CREATOR_RE.test(message)) return { kind: INTENT_KINDS.OWNER_CREATOR,   confidence: 'high' };
  if (P.OWNER_NAME_RE.test(message))    return { kind: INTENT_KINDS.OWNER_NAME,      confidence: 'high' };
  if (P.OWNER_DOB_QUERY_RE.test(message)) return { kind: INTENT_KINDS.OWNER_DOB_QUERY, confidence: 'high' };
  if (P.FAMILY_DOB_RE.test(message))    return { kind: INTENT_KINDS.FAMILY_DOB,      confidence: 'high' };

  // Planning / agenda group.
  if (P.MEETING_RE.test(message))       return { kind: INTENT_KINDS.MEETING,    confidence: 'high' };
  if (P.DAY_RECAP_RE.test(message))     return { kind: INTENT_KINDS.DAY_RECAP,  confidence: 'high' };
  if (P.ATTENTION_RE.test(message))     return { kind: INTENT_KINDS.ATTENTION,  confidence: 'high' };
  if (P.TODAY_PLAN_RE.test(message))    return { kind: INTENT_KINDS.TODAY_PLAN, confidence: 'high' };
  if (isLoosePlanQuery(message))        return { kind: INTENT_KINDS.TODAY_PLAN, confidence: 'medium' };

  // WHEN_RE is last — broadest pattern, can collide. chat.js puts it last.
  if (P.WHEN_RE.test(message))          return { kind: INTENT_KINDS.WHEN_EVENT, confidence: 'medium' };

  return { kind: INTENT_KINDS.CONVERSATION, confidence: 'low' };
}

module.exports = {
  detectIntent,
  isLoosePlanQuery,
  INTENT_KINDS,
};

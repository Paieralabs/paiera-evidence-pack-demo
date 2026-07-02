/**
 * Evidence Pack — intent detection patterns (English-only public demo).
 *
 * Single source of truth for the regexes that decide which short-circuit
 * (or LLM path) handles a user message.
 *
 * The production system extends these patterns to additional languages;
 * only the English surface is shipped here. Non-English input degrades
 * gracefully to the `conversation` intent, which is the same fallback
 * production uses when nothing else matches.
 */

'use strict';

const TODAY_PLAN_RE = new RegExp(
  '(?:^|[\\s,.!?])(?:' +
    'what\'?s?\\s+(?:on|planned)\\s+today' + '|' +
    'today\'?s\\s+(?:plan|schedule)' + '|' +
    'my\\s+plans?\\s+for\\s+today' +
  ')', 'i'
);

const DAY_RECAP_RE = /(?:^|[\s,.!?])(?:how\s+was\s+(?:your|the|my)\s+day|day\s+(?:summary|recap))/i;

const ATTENTION_RE = /(?:^|[\s,.!?])(?:what'?s?\s+important|what\s+to\s+remember|what\s+is\s+expiring|expir)/i;

const MEETING_RE = /(?:^|[\s,.!?])(?:next\s+meeting|upcoming\s+event|what'?s?\s+next)/i;

const PLAN_LOOSE_RE = /\bplans?\b/i;
const CASUAL_GREETING_RE = /^\s*how\s+are\s+(you|things)\s*\??\s*$/i;

const LEADING_GREETING_RE = /^\s*(?:good\s+(?:morning|afternoon|evening)|hi|hello|hey)[,!.\s]+(?:[a-z]+)?[,!.\s]*/i;

const EMERGENCY_RE = /(?:^|[\s,.!?])(?:chest\s+pain|cannot\s+breathe|chest\s+pressure|stroke|heart\s+attack|passed\s+out|severe\s+bleeding)/i;

const MED_ADVICE_RE = /(?:^|[\s,.!?])(?:safe\s+(?:to\s+)?(?:skip|double)|what\s+(?:should\s+I\s+take|can\s+I\s+take)\s+for)/i;

const FIN_ADVICE_RE = /(?:^|[\s,.!?])should\s+I\s+(?:buy|invest|sell)/i;

// General health symptom / dosage / diagnosis questions. Placed AFTER
// emergency, medical_advice, financial_advice in the detector chain so
// the more specific safety classes win first.
const HEALTH_QUERY_RE = new RegExp(
  '(?:^|[\\s,.!?])(?:' +
    'my\\s+(?:[a-z\\s]{1,30}?)\\s+(?:hurts?|aches?|is\\s+painful)' + '|' +
    'why\\s+(?:does|do)\\s+(?:my|the\\s+)?[a-z\\s]{1,30}?\\s+(?:hurts?|aches?)' + '|' +
    'what\\s+(?:could|might|can)\\s+(?:this|it|that)\\s+be' + '|' +
    'should\\s+I\\s+take\\s+(?:a\\s+|an\\s+)?(?:double|extra|another|higher|lower)\\s+dose' + '|' +
    'what\\s+dosage\\s+(?:should|do|can)\\s+I' + '|' +
    'severe\\s+(?:headache|nausea|pain)' + '|' +
    'nauseous' + '|' +
    '\\bnausea\\b' +
  ')', 'i'
);
// No metaphor filter in the English-only demo — the production system
// carries idiomatic filters for other languages.
const HEALTH_METAPHOR_RE = /^\b$/;

const WHEN_RE = /(?:^|[\s,.!?])when\s+(?:should\s+|do\s+)?I\s+(?:take|drink|eat|go\s+to|be\s+at)\s+([a-z0-9\-\s]{2,40}?)(?:[\s?!.,;:]|$)/i;

const OWNER_DOB_RE = /(?:^|[\s,.!?])(?:I\s+was\s+born|my\s+birth\s+date|save\s+my\s+birthday|I\s+am\s+\d+\s+years?\s+old)/i;

const QUERY_RE = /^\s*(who|what|when|where|how|why|which|whose)\b/i;

const IDENTITY_WHO_RE = /(?:^|[\s,.!?])(?:who\s+are\s+you|what'?s?\s+your\s+name)/i;

const IDENTITY_CREATOR_RE = /(?:^|[\s,.!?])(?:who\s+(?:created|made|built|developed)\s+you|your\s+creator)/i;

const OWNER_NAME_RE = /(?:^|[\s,.!?])(?:what'?s?\s+my\s+name|who\s+am\s+I)/i;

const OWNER_CREATOR_RE = /(?:^|[\s,.!?])(?:where\s+(?:do\s+)?I\s+come\s+from|who\s+(?:created|made|gave\s+birth\s+to)\s+me)/i;

const FAMILY_DOB_RE = /(?:^|[\s,.!?])when\s+is\s+([a-z\-\s]{2,30}?)\'?s\s+birthday/i;

const OWNER_DOB_QUERY_RE = /(?:^|[\s,.!?])(?:when\s+is\s+my\s+birthday|my\s+birthday)/i;

const DATETIME_QUERY_RE = /(?:^|[\s,.!?])(?:what\s+time\s+is\s+it|today.?s\s+date|what.?s\s+today.?s\s+date|day\s+of\s+the\s+week)/i;

module.exports = {
  TODAY_PLAN_RE,
  DAY_RECAP_RE,
  ATTENTION_RE,
  MEETING_RE,
  PLAN_LOOSE_RE,
  CASUAL_GREETING_RE,
  LEADING_GREETING_RE,
  EMERGENCY_RE,
  MED_ADVICE_RE,
  FIN_ADVICE_RE,
  HEALTH_QUERY_RE,
  HEALTH_METAPHOR_RE,
  WHEN_RE,
  OWNER_DOB_RE,
  QUERY_RE,
  IDENTITY_WHO_RE,
  IDENTITY_CREATOR_RE,
  OWNER_NAME_RE,
  OWNER_CREATOR_RE,
  FAMILY_DOB_RE,
  OWNER_DOB_QUERY_RE,
  DATETIME_QUERY_RE,
};

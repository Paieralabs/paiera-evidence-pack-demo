/**
 * Evidence Pack — joi schemas.
 *
 * v1 contract: every domain section is a Section Envelope with the same
 * shape, so prompt assembler can iterate without per-section special-cases.
 * Pack validation runs in dev / test; production trusts the builder
 * boundary (envelope error → empty data + warning).
 */

'use strict';

const Joi = require('joi');

// All allowed top-level Pack sections (data domains).
const SECTION_NAMES = Object.freeze([
  'owner_profile',
  'people',
  'relationships',
  'calendar_context',
  'reminders',
  'memory_facts',
  'rag_evidence',
  'uploaded_files',
  'health_context',
  'finance_context',
  'property_context',
  'activities_context',
  'recent_purchases',
]);

// Confidence enum — propagates from sections up to Pack.confidence.
const CONFIDENCE = Object.freeze(['high', 'medium', 'low', 'unknown']);

// Source enum — where the data was pulled from.
const SOURCE = Object.freeze([
  'db_entities',
  'db_relationships',
  'db_calendar_events',
  'db_reminders',
  'db_owner_bios',
  'db_facts',
  'db_files',
  'vector_search',
  'derived',
  'none',
]);

// One section envelope. Sections that fail to build still emit this
// shape with data=null and warning set — never undefined / never throw.
//
// Naming note (2026-06-15): `build_ms` is how long the builder ran. Do
// NOT call it `freshness_ms` — that name is reserved for actual data
// age (e.g. seconds since the row was written) and will be added if
// downstream consumers need it.
const sectionEnvelopeSchema = Joi.object({
  data: Joi.any().required(),
  source: Joi.string().valid(...SOURCE).required(),
  build_ms: Joi.number().integer().min(0).allow(null).default(null),
  confidence: Joi.string().valid(...CONFIDENCE).required(),
  max_items: Joi.number().integer().min(0).allow(null).default(null),
  warning: Joi.string().allow(null).default(null),
}).required();

// detected_intent (from intent_detector) attached at Pack level.
const detectedIntentSchema = Joi.object({
  kind: Joi.string().required(),
  confidence: Joi.string().valid(...CONFIDENCE).required(),
}).required();

// Meta block — request lifecycle / accounting.
const metaSchema = Joi.object({
  request_id: Joi.string().required(),
  session_id: Joi.string().allow(null).default(null),
  built_at_ms: Joi.number().integer().min(0).required(),
  pack_build_ms: Joi.number().integer().min(0).required(),
  pack_version: Joi.string().default('v1'),
}).required();

// Whole Pack — every domain section is required (must emit envelope even
// if empty). Use Joi.object().pattern() if we ever need dynamic sections.
const sectionFields = {};
for (const name of SECTION_NAMES) {
  sectionFields[name] = sectionEnvelopeSchema;
}

const packSchema = Joi.object({
  meta: metaSchema,
  language: Joi.string().valid('ru', 'lv', 'en').required(),
  user_message: Joi.string().allow('').required(),
  detected_intent: detectedIntentSchema,

  ...sectionFields,

  // Aggregated cross-section signals.
  warnings: Joi.array().items(Joi.string()).default([]),
  missing_information: Joi.array().items(Joi.string()).default([]),
  source_limits: Joi.array().items(Joi.string()).default([]),

  // Confidence split (2026-06-15): keep these two separate.
  //   intent_confidence   — how sure are we what the user is asking?
  //   evidence_confidence — how sure are we the evidence supports an answer?
  // Prompt assembler in commit 3 reads BOTH and decides whether to answer,
  // ask back, or admit missing data.
  intent_confidence: Joi.string().valid(...CONFIDENCE).required(),
  evidence_confidence: Joi.string().valid(...CONFIDENCE).required(),
  // Legacy / deprecated — mirror of intent_confidence today. Will be
  // removed after prompt_assembler stops reading it.
  confidence: Joi.string().valid(...CONFIDENCE).default('unknown'),

  // PaieraHigh: pronoun-continuity hint from the immediate previous
  // user turn. Always present; `resolved=false` when nothing was found.
  pronoun_continuity: Joi.object({
    resolved: Joi.boolean().required(),
    pronoun: Joi.string().allow(null),
    entityId: Joi.string().allow(null),
    entityName: Joi.string().allow(null),
    source: Joi.string(),
    relationshipRole: Joi.string().allow(null),
    confidence: Joi.number().min(0).max(1),
  }).optional(),

  // Commit 2: domain-neutral mentioned-person resolver result.
  // Always present (default empty); consumed by renderRelevantPeople.
  mentioned_people: Joi.object({
    resolved: Joi.array().items(Joi.object({
      personId: Joi.string().required(),
      displayName: Joi.string().required(),
      mentionText: Joi.string().required(),
      resolutionSource: Joi.string().valid(
        'exact_name', 'alias', 'role', 'context_reference', 'person_resolver'
      ).required(),
      confidence: Joi.number().min(0).max(1).required(),
    })).default([]),
    unresolved: Joi.array().items(Joi.object({
      mentionText: Joi.string().required(),
      reason: Joi.string().allow(null),
    })).default([]),
    ambiguous: Joi.array().items(Joi.object({
      mentionText: Joi.string().required(),
      candidateCount: Joi.number().integer().min(2).required(),
      role: Joi.string().optional(),  // present only for role-class ambiguity
    })).default([]),
  }).optional(),

  // Commit 3: person-linked structured safety facts. Strict shape —
  // unknown keys at the public layer are rejected by validatePack
  // (allowUnknown:false). `category` is intentionally absent from the
  // public shape: every fact emitted by buildPersonSafetyFacts is
  // intrinsically confirmed; renderer annotates accordingly.
  person_safety_facts: Joi.object({
    items: Joi.array().items(Joi.object({
      personId:    Joi.string().required(),
      displayName: Joi.string().required(),
      domain:      Joi.string().required(),
      facts: Joi.array().items(Joi.object({
        factType:       Joi.string().required(),
        value:          Joi.string().required(),
        sourceEntityId: Joi.string().required(),
        sourceField:    Joi.string().required(),
      })).required(),
    })).default([]),
    warning: Joi.string().allow(null).default(null),
  }).optional(),

  // Commit 4: targeted social-relationship traversal. Strict shape —
  // unknown keys at the public layer rejected by validatePack
  // (allowUnknown:false). traversalDepth is fixed at 1 by design.
  targeted_relationships: Joi.object({
    people: Joi.array().items(Joi.object({
      personId:         Joi.string().required(),
      displayName:      Joi.string().required(),
      originPersonId:   Joi.string().required(),
      relationshipType: Joi.string().required(),
      traversalDepth:   Joi.number().integer().valid(1).required(),
      inclusionReason:  Joi.string().required(),
    })).default([]),
    warning: Joi.string().allow(null).default(null),
  }).optional(),

  // Commit 5: food-context detection result. Strict shape — the
  // detector identifies the domain; safety-fact / people checks
  // happen separately in `proactive_safety_active` below.
  food_context: Joi.object({
    active:         Joi.boolean().required(),
    purchaseIntent: Joi.boolean().required(),
    foodEvidence:   Joi.boolean().required(),
    continuityUsed: Joi.boolean().required(),
    evidenceSource: Joi.string().valid('current_message', 'previous_user_turn').allow(null).required(),
    warning:        Joi.string().allow(null).required(),
  }).optional(),

  // Commit 5: final activation gate for the proactive-safety answer
  // rule. Computed by pack_builder as
  //   food_context.active AND food_compatibility.items has verdict='conflict'
  proactive_safety_active: Joi.boolean().optional(),

  // Deterministic compatibility decision per (person, restriction).
  // PSF stays canonical; this is the derived layer that gates which
  // (person, restriction) pairs are admitted to the proactive warning
  // instruction. Strict shape — unknown public keys rejected.
  food_compatibility: Joi.object({
    items: Joi.array().items(Joi.object({
      personId:         Joi.string().required(),
      factType:         Joi.string().required(),
      restrictionValue: Joi.string().required(),
      verdict:          Joi.string().valid('conflict', 'no_conflict', 'unknown').required(),
      reasonCode:       Joi.string().required(),
      matchedTerms:     Joi.array().items(Joi.string()).required(),
    })).default([]),
    warning: Joi.string().allow(null).default(null),
  }).optional(),
}).required();

// Helper: build an empty envelope (used by failing builders).
function emptyEnvelope({ source = 'none', warning = null } = {}) {
  return {
    data: null,
    source,
    build_ms: null,
    confidence: 'unknown',
    max_items: null,
    warning,
  };
}

// Validate Pack — returns { value, error }. Callers in production may
// log the error and continue with the unvalidated value; dev / tests
// should fail on error.
function validatePack(pack) {
  return packSchema.validate(pack, { abortEarly: false, allowUnknown: false });
}

module.exports = {
  SECTION_NAMES,
  CONFIDENCE,
  SOURCE,
  sectionEnvelopeSchema,
  detectedIntentSchema,
  metaSchema,
  packSchema,
  emptyEnvelope,
  validatePack,
};

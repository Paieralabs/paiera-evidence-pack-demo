/**
 * Evidence Pack — orchestrator.
 *
 * Runs every section builder via Promise.allSettled so one failing
 * builder cannot crash the chat path. Assembles the Pack with meta,
 * language, detected_intent, all known sections (using emptyEnvelope
 * for any that aren't wired yet), and aggregated warnings /
 * missing_information / source_limits.
 *
 * Sections that aren't implemented yet (commit 2a wires owner_profile,
 * people, reminders only) still appear in the Pack with an envelope
 * marked `not_implemented_yet`. This keeps the schema stable for the
 * prompt assembler in commit 3 and lets validation pass.
 */

'use strict';

const { randomUUID } = require('crypto');
const { SECTION_NAMES, emptyEnvelope, validatePack } = require('./schema');
const { detectIntent } = require('./intent_detector');

// Public-demo variant: the production helper that derives today's
// date from the owner's stored timezone is intentionally NOT wired.
// The demo caller passes `ctx.todayStr` directly; if omitted, per-
// section builders emit their own missing_ctx warnings safely.

// Wired builders — every declared section has a real builder.
const BUILDERS = {
  owner_profile:      require('./sections/owner_profile'),
  people:             require('./sections/people'),
  relationships:      require('./sections/relationships'),
  calendar_context:   require('./sections/calendar_context'),
  reminders:          require('./sections/reminders'),
  memory_facts:       require('./sections/memory_facts'),
  rag_evidence:       require('./sections/rag_evidence'),
  uploaded_files:     require('./sections/uploaded_files'),
  health_context:     require('./sections/health_context'),
  finance_context:    require('./sections/finance_context'),
  property_context:   require('./sections/property_context'),
  activities_context: require('./sections/activities_context'),
  recent_purchases:   require('./sections/recent_purchases'),
};

const PLACEHOLDER_SOURCE = 'none';
const PLACEHOLDER_WARNING = 'not_implemented_yet';

const CONFIDENCE_ORDER = { unknown: 0, low: 1, medium: 2, high: 3 };
const CONFIDENCE_LABELS = ['unknown', 'low', 'medium', 'high'];

/**
 * Aggregate evidence_confidence across WIRED sections only.
 *   • min over wired sections — one weak section drags the whole down.
 *   • placeholders are ignored — they're scaffolding, not evidence.
 *   • no wired sections at all → 'unknown'.
 * This is distinct from intent_confidence (how sure we are what the
 * user is asking). Prompt assembler uses both signals separately.
 */
function aggregateEvidenceConfidence(wiredSections) {
  const entries = Object.entries(wiredSections);
  if (entries.length === 0) return 'unknown';
  let minLevel = CONFIDENCE_ORDER.high;
  for (const [, env] of entries) {
    const lvl = CONFIDENCE_ORDER[env.confidence] ?? CONFIDENCE_ORDER.unknown;
    if (lvl < minLevel) minLevel = lvl;
  }
  return CONFIDENCE_LABELS[minLevel];
}

function makePlaceholderSections() {
  const out = {};
  for (const name of SECTION_NAMES) {
    if (BUILDERS[name]) continue;
    out[name] = emptyEnvelope({ source: PLACEHOLDER_SOURCE, warning: PLACEHOLDER_WARNING });
  }
  return out;
}

async function runBuilder(name, builder, ctx) {
  try {
    const envelope = await builder.build(ctx);
    if (!envelope || typeof envelope !== 'object') {
      return emptyEnvelope({ source: PLACEHOLDER_SOURCE, warning: `${name}_returned_no_envelope` });
    }
    return envelope;
  } catch (e) {
    return emptyEnvelope({ source: PLACEHOLDER_SOURCE, warning: `${name}_threw: ${e.message}` });
  }
}

/**
 * Build an Evidence Pack.
 *
 * @param {object} ctx
 * @param {object} ctx.dal             — DAL instance (singleton or test).
 * @param {string} ctx.userMessage     — verbatim incoming user message.
 * @param {string} ctx.language        — 'ru' | 'lv' | 'en'.
 * @param {string} [ctx.sessionId]     — chat session id (nullable).
 * @param {string} [ctx.ownerId]       — owner profile id (optional; builders re-resolve).
 * @param {string} [ctx.todayStr]      — owner-local YYYY-MM-DD (optional; builders compute fallback).
 * @returns {Promise<object>} validated Pack
 */
async function buildEvidencePack(ctx) {
  const builtAtMs = Date.now();
  const requestId = ctx.requestId || randomUUID();

  if (!ctx || !ctx.dal) {
    throw new Error('buildEvidencePack: ctx.dal is required');
  }

  // Derive owner / today if not supplied — builders that need them check
  // and warn safely if still missing.
  let ownerId = ctx.ownerId || null;
  if (!ownerId) {
    try {
      const profile = ctx.dal.getOriginalOwnerProfile?.()
        || ctx.dal.db.prepare("SELECT id FROM profiles WHERE is_owner=1").get();
      ownerId = profile?.id || null;
    } catch (_) { /* swallow — builders will warn individually */ }
  }

  // Public-demo variant: no tz helper wired. Callers pass todayStr
  // directly; when they don't, section builders warn safely.
  const todayStr = ctx.todayStr || null;

  const enriched = { ...ctx, ownerId, todayStr };

  // Run all wired builders in parallel.
  const builderEntries = Object.entries(BUILDERS);
  const results = await Promise.all(
    builderEntries.map(async ([name, mod]) => [name, await runBuilder(name, mod, enriched)])
  );
  const wiredSections = Object.fromEntries(results);
  const placeholderSections = makePlaceholderSections();

  // Aggregate signals across sections.
  const warnings = [];
  const sourceLimits = [];
  for (const [name, env] of Object.entries(wiredSections)) {
    if (env.warning) warnings.push(`${name}:${env.warning}`);
    if (env.max_items != null && Array.isArray(env.data) && env.data.length >= env.max_items) {
      sourceLimits.push(`${name}:hit_max_items=${env.max_items}`);
    }
  }
  for (const [name, env] of Object.entries(placeholderSections)) {
    if (env.warning) warnings.push(`${name}:${env.warning}`);
  }

  const detectedIntent = detectIntent(ctx.userMessage || '');
  const evidenceConfidence = aggregateEvidenceConfidence(wiredSections);

  // PaieraHigh: resolve a 3rd-person pronoun in the current turn against
  // the immediately preceding USER turn(s). Pure read; never mutates
  // entities, relationships or memory. The hint is surfaced by the
  // prompt-assembler in HARD_FACTS.
  let pronounContinuity = { resolved: false, pronoun: null, entityId: null,
                            entityName: null, source: 'none',
                            relationshipRole: null, confidence: 0 };
  try {
    pronounContinuity = require('./pronoun_continuity').resolvePronounContinuity({
      currentMessage: ctx.userMessage || '',
      history: ctx.history || [],
      ownerId, dal: ctx.dal,
    });
  } catch (_) { /* keep default empty result */ }

  // Commit 2: mentioned-person resolver. Domain-neutral, deterministic.
  // Output is consumed by renderRelevantPeople in the prompt-assembler.
  // Read-only; never creates PERSONs, aliases or relationships.
  let mentionedPeople = { resolved: [], unresolved: [], ambiguous: [] };
  try {
    mentionedPeople = require('./mentioned_people').resolveMentionedPeople({
      currentMessage: ctx.userMessage || '',
      history: ctx.history || [],
      dal: ctx.dal,
      ownerId,
    });
  } catch (_) { /* keep default empty result */ }

  // Commit 3: person-linked structured safety facts. Strict whitelist,
  // strict read, never broadens beyond mentionedPeople.resolved. The
  // active `domain` arrives via ctx.domain — Commit 5 populates it
  // from the food-context detector; for now it stays null and the
  // builder returns an empty envelope. The block is gated optional
  // and not admitted by any intent yet.
  // Commit 5: food-context detection. Runs BEFORE the safety builder
  // so PSF can be evaluated under the correct domain. Strict contract:
  //   active = purchase_intent AND food_evidence
  // (relevant people + non-empty safety facts are checked separately
  // by proactive_safety_active below.)
  let foodContext = {
    active: false, purchaseIntent: false, foodEvidence: false,
    continuityUsed: false, evidenceSource: null, warning: null,
  };
  try {
    foodContext = require('./food_context').detectFoodContext({
      currentMessage: ctx.userMessage || '',
      history: ctx.history || [],
    });
  } catch (_) { /* keep default inactive result */ }
  const activeDomain = foodContext.active ? 'food' : (ctx.domain || null);

  // Commit 3 (initial pass): person-linked safety facts for the
  // already-resolved people. Will be REBUILT below for (resolved ∪
  // traversed) once Commit 4's targeted traversal runs.
  let personSafetyFacts = { items: [], warning: null };
  try {
    personSafetyFacts = require('./person_safety_facts').buildPersonSafetyFacts({
      dal: ctx.dal,
      mentionedPeople,
      domain: activeDomain,
      ownerId,
    });
  } catch (_) { /* keep default empty result */ }

  // Commit 6 — multi-turn continuity-anchor integration.
  //
  // Bounded food continuity (Commit 5) lets food_context inherit across
  // a single elliptical follow-up. But targeted traversal needs an
  // anchor (a resolved PERSON) to bind group references like "her
  // children" / "his partner" to. In a turn such as
  //   prev:    "Buy a cake for Clara."
  //   current: "And for her children too."
  // the current turn resolves NO names. Without an inherited anchor the
  // group reference can't bind and the children never reach PSF —
  // exactly the gap the audit surfaced.
  //
  // Strict gates (all must hold), one previous user turn ONLY:
  //   1. food_context.continuityUsed === true
  //   2. this turn's mentioned_people.resolved is empty
  //   3. the immediately preceding USER turn re-resolves to EXACTLY
  //      one person AND zero ambiguous mentions
  //   4. the candidate anchor actually binds to a group reference in
  //      the CURRENT message (verified via detectExpansionRequests)
  //
  // The synthetic anchor is used ONLY for traversal + the PSF union
  // rebuild. It does NOT appear in pack.mentioned_people, preserving
  // that block's contract as a pure view of THIS turn.
  let traversalMentioned = mentionedPeople;
  let continuityAnchor = null;
  if (foodContext.continuityUsed &&
      mentionedPeople && Array.isArray(mentionedPeople.resolved) &&
      mentionedPeople.resolved.length === 0) {
    try {
      const { resolveMentionedPeople } = require('./mentioned_people');
      const { detectExpansionRequests } = require('./targeted_social_traversal');
      // The immediately previous USER turn — and only that one. We do
      // not look further back per the spec ("maximum history depth
      // remains one previous user turn").
      let prevUserTurn = '';
      const hist = Array.isArray(ctx.history) ? ctx.history : [];
      for (let i = hist.length - 1; i >= 0; i--) {
        const m = hist[i];
        if (m && m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
          prevUserTurn = m.content;
          break;
        }
      }
      if (prevUserTurn) {
        const prevResolved = resolveMentionedPeople({
          currentMessage: prevUserTurn,
          history: [],                   // never recurse beyond one turn
          dal: ctx.dal, ownerId,
        });
        // Filter out the owner before the uniqueness check: the owner
        // is the speaker (resolved via first-person "I" / "me"), not a
        // guest anchor candidate. "I want to buy a cake for Clara"
        // must still inherit Clara cleanly.
        const guestCandidates = (prevResolved.resolved || []).filter(
          r => !ownerId || r.personId !== ownerId);
        // Strict: exactly ONE unique guest candidate, ZERO ambiguous.
        if (guestCandidates.length === 1 &&
            prevResolved.ambiguous.length === 0) {
          const candidate = guestCandidates[0];
          // Verify the CURRENT message has a group reference that
          // actually binds to this anchor (gender / name match etc.).
          // detectExpansionRequests already enforces the bounded
          // possessive + group-word patterns from Commit 4.
          const augmented = {
            resolved: [candidate],
            unresolved: [],
            ambiguous: [],
          };
          const reqs = detectExpansionRequests({
            currentMessage: ctx.userMessage || '',
            mentionedPeople: augmented,
            dal: ctx.dal,
          });
          if (reqs.length > 0) {
            traversalMentioned = augmented;
            continuityAnchor = {
              personId:    candidate.personId,
              displayName: candidate.displayName,
              source:      'previous_user_turn',
            };
          }
        }
      }
    } catch (_) { /* keep traversalMentioned = mentionedPeople */ }
  }

  // Commit 4: targeted social-relationship traversal. Depth 1. Starts
  // ONLY from mentionedPeople.resolved AND only when the current
  // message explicitly refers to a directly-connected group ("her
  // children" / "Alice's family"). Plain mentions yield no expansion.
  // Read-only; never widens to owner-wide family scan.
  //
  // When Commit 6's continuity-anchor inheritance fired,
  // traversalMentioned is an augmented view (with the inherited anchor)
  // used ONLY here and in the PSF union rebuild below. pack.mentioned_people
  // is the original — not the augmented one.
  let targetedRelationships = { people: [], warning: null };
  try {
    targetedRelationships = require('./targeted_social_traversal').runTargetedSocialTraversal({
      dal: ctx.dal,
      currentMessage: ctx.userMessage || '',
      mentionedPeople: traversalMentioned,
      ownerId,
    });
  } catch (_) { /* keep default empty result */ }

  // Commit 5 (critical integration fix): when the food route is active
  // AND targeted traversal returned people, REBUILD person_safety_facts
  // for the deduplicated union of resolved ∪ traversed. Without this,
  // traversed children / partners would be identified but their safety
  // facts would never reach the warning layer.
  //
  // Commit 6: the union now also picks up the synthetic continuity
  // anchor (when one was inherited) so the anchor's own safety facts
  // surface alongside the traversed people's. Matches the single-turn
  // pattern: "Buy a cake for Clara and her children." would have
  // surfaced Clara's facts; the bounded follow-up should not lose them.
  if (activeDomain && targetedRelationships.people && targetedRelationships.people.length > 0) {
    try {
      const { unionResolvedAndTraversed } = require('./food_context');
      // Person-continuity fix (PART B): if the anchor came from the
      // previous user turn via continuityAnchor (i.e. NOT explicitly
      // named in the current turn), the anchor is used FOR TRAVERSAL
      // ONLY and must not surface its own PSF in this turn. The
      // current turn's semantic targets are the traversed people;
      // the prior turn's target must not re-warn under a follow-up.
      // Same-turn case is unaffected: continuityAnchor is null, so
      // the directly-named anchor stays in the union via
      // traversalMentioned.
      const psfBase = continuityAnchor ? mentionedPeople : traversalMentioned;
      const unionPeople = unionResolvedAndTraversed(psfBase, targetedRelationships);
      personSafetyFacts = require('./person_safety_facts').buildPersonSafetyFacts({
        dal: ctx.dal,
        mentionedPeople: unionPeople,
        domain: activeDomain,
        ownerId,
      });
    } catch (_) { /* keep prior personSafetyFacts result */ }
  }

  // Compatibility matcher (deterministic, additive).
  //
  // PSF stays canonical and byte-identical. We compute a SEPARATE
  // derived envelope pack.food_compatibility holding one item per
  // (person, factType, restrictionValue) tuple with its matcher
  // verdict. The proactive answer rule then fires only when at least
  // one item carries verdict='conflict'.
  //
  // Iteration is deterministic: the input PSF is already deterministic
  // (Commit 3); we walk it in order and append in order.
  let foodCompatibility = { items: [], warning: null };
  if (foodContext.active &&
      personSafetyFacts && Array.isArray(personSafetyFacts.items) &&
      personSafetyFacts.items.length > 0) {
    try {
      const { matchFoodRestriction } = require('./food_compatibility');
      // Effective foodText for the matcher: current message alone in
      // the normal case; in the bounded-continuity case, prepend the
      // immediately preceding user turn so the matcher can see the
      // food noun from the elliptical origin turn (e.g. current is
      // "And for her children too." — the "cake" is in the prev turn).
      let effectiveFoodText = ctx.userMessage || '';
      if (foodContext.continuityUsed) {
        const hist = Array.isArray(ctx.history) ? ctx.history : [];
        for (let i = hist.length - 1; i >= 0; i--) {
          const m = hist[i];
          if (m && m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
            effectiveFoodText = m.content + ' ' + effectiveFoodText;
            break;
          }
        }
      }
      const userMessage = effectiveFoodText;
      for (const item of personSafetyFacts.items) {
        if (!item || !Array.isArray(item.facts)) continue;
        for (const fact of item.facts) {
          const m = matchFoodRestriction({
            foodText:         userMessage,
            factType:         fact.factType,
            restrictionValue: fact.value,
          });
          foodCompatibility.items.push({
            personId:         item.personId,
            factType:         fact.factType,
            restrictionValue: fact.value,
            verdict:          m.verdict,
            reasonCode:       m.reasonCode,
            matchedTerms:     m.matchedTerms,
          });
        }
      }
    } catch (_) { /* keep empty result */ }
  }

  // Commit 5 (post-matcher gate): proactive_safety_active fires only
  // when at least one compatibility item is a CONFLICT. Per the
  // matcher contract:
  //   conflict     → may produce one person-specific warning
  //   unknown      → must NOT trigger an automatic warning
  //   no_conflict  → no warning
  // Resolved/traversed-people count is implicit in food_compatibility:
  // items only exist when PSF had items, which only happens with
  // resolved or traversed people.
  const hasConflict = foodCompatibility.items.some(i => i.verdict === 'conflict');
  const proactiveSafetyActive = foodContext.active && hasConflict;

  const pack = {
    meta: {
      request_id: requestId,
      session_id: ctx.sessionId || null,
      built_at_ms: builtAtMs,
      pack_build_ms: Date.now() - builtAtMs,
      pack_version: 'v1',
    },
    language: ctx.language || 'ru',
    user_message: ctx.userMessage || '',
    detected_intent: detectedIntent,
    ...wiredSections,
    ...placeholderSections,
    warnings,
    missing_information: [],     // filled by prompt assembler in commit 3
    source_limits: sourceLimits,
    // Split confidence — prompt assembler (commit 3) reads both:
    //   • intent_confidence:   "how sure am I what the user is asking?"
    //   • evidence_confidence: "how sure am I the evidence supports an answer?"
    intent_confidence: detectedIntent.confidence,
    evidence_confidence: evidenceConfidence,
    // Legacy: mirrors intent_confidence today. Remove after prompt
    // assembler stops reading this field.
    confidence: detectedIntent.confidence,
    // PaieraHigh: 3rd-person pronoun → recent-turn referent hint.
    // Consumed by prompt_assembler.renderHardFacts. Never persisted.
    pronoun_continuity: pronounContinuity,
    // Commit 2: domain-neutral mentioned-person resolver output.
    // Consumed by prompt_assembler.renderRelevantPeople.
    mentioned_people: mentionedPeople,
    // Commit 3: person-linked structured safety facts (domain-gated).
    // Consumed by prompt_assembler.renderPersonSafetyFacts.
    person_safety_facts: personSafetyFacts,
    // Commit 4: targeted social-relationship traversal output.
    // Consumed by prompt_assembler.renderTargetedRelationships.
    targeted_relationships: targetedRelationships,
    // Commit 5: food-context detection + proactive-safety activation.
    // The assembler reads pack.food_context to admit the four narrow
    // blocks and pack.proactive_safety_active to inject the one extra
    // line into ANSWER_RULES.
    food_context: foodContext,
    proactive_safety_active: proactiveSafetyActive,
    // Derived deterministic compatibility decision per (person,
    // factType, restrictionValue). PSF stays canonical; this is the
    // decision layer the proactive rule consults to scope its warning
    // to conflict-matched pairs only.
    food_compatibility: foodCompatibility,
  };

  // Validate in dev / test. In production we still return the pack on
  // validation error and log — refusing to answer because of a schema
  // glitch is worse than answering with imperfect context.
  if (process.env.NODE_ENV !== 'production') {
    const { error } = validatePack(pack);
    if (error) {
      pack.warnings.push('pack_validation_failed: ' + error.details.map(d => d.message).join('; '));
    }
  }

  return pack;
}

module.exports = {
  buildEvidencePack,
  BUILDERS,
  SECTION_NAMES,
};

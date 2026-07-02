/**
 * Commit 5 — food / consumable-purchase context detector.
 * Stateless, read-only, deterministic.
 *
 * Activation contract (strict):
 *
 *   food_context.active =
 *     purchase_intent
 *     AND food_evidence
 *
 *   (relevant-people + non-empty safety facts are evaluated by the
 *    pack builder downstream as the separate `proactive_safety_active`
 *    flag — NOT here. The detector only identifies the domain.)
 *
 * Signal sources:
 *   purchase_intent ←
 *     a purchase verb in the current message;
 *     OR — for a tightly-bounded elliptical follow-up that has no
 *     purchase verb of its own — inherited from the immediately
 *     preceding user turn.
 *   food_evidence ←
 *     explicit food / product vocabulary in the current message;
 *     OR — for the same elliptical follow-up — inherited from the
 *     immediately preceding user turn.
 *
 * Elliptical-follow-up rule: continuity is admitted ONLY when the
 * current message has NO purchase verb of its own. The presence of a
 * fresh purchase verb signals a NEW product context and breaks the
 * food-domain carry-over even if the previous turn was food-related.
 *
 *   ✓ "Buy a cake for Clara." → "And for her children too." (carry)
 *   ✗ "Buy a cake for Clara." → "Now order a hammer for Alice."
 *     (new purchase verb → new context → no carry)
 *
 * The detector NEVER:
 *   • uses the "purchase verb + for + resolved-PERSON" pattern as
 *     food evidence (that misclassifies "Buy a hammer for Clara");
 *   • uses safety-facts presence to decide activation;
 *   • looks back further than ONE user turn;
 *   • applies model-based / fuzzy semantic detection.
 */

'use strict';

// ─────────────────────────────────────────────────────────────────────
// Vocabulary — generic food/meal/consumable terms + generic food-
// category nouns. Specific allergen-pointing terms (salmon, peanuts,
// shellfish, etc.) are deliberately excluded — they would couple the
// router to demo data.
// ─────────────────────────────────────────────────────────────────────

const FOOD_VOCAB_EN = Object.freeze([
  // meal / cooking actions
  'cook', 'cooks', 'cooking', 'cooked',
  'bake', 'bakes', 'baking', 'baked',
  'eat', 'eats', 'eating', 'eaten', 'ate',
  'serve', 'serves', 'serving', 'served',
  // meal nouns
  'dinner', 'dinners',
  'lunch', 'lunches',
  'breakfast', 'breakfasts',
  'meal', 'meals',
  'recipe', 'recipes',
  'food', 'foods',
  'grocery', 'groceries',
  'ingredient', 'ingredients',
  'menu', 'menus',
  'dish', 'dishes',
  'snack', 'snacks',
  'drink', 'drinks', 'beverage', 'beverages',
  // generic food-category nouns (NOT specific allergens; NOT brand names)
  'cake', 'cakes',
  'bread', 'breads',
  'milk',
  'cheese',
  'meat', 'meats',
  'fish', 'fishes',
  'soup', 'soups',
  'salad', 'salads',
  'pasta',
  'rice',
  'pizza', 'pizzas',
  'sandwich', 'sandwiches',
  'fruit', 'fruits',
  'vegetable', 'vegetables', 'veg', 'veggies',
  'wine', 'wines',
  'beer',
  'coffee',
  'tea',
  'juice',
]);

// English-only public demo. The production system extends these
// lists to additional languages; that vocabulary is not shipped here.
const FOOD_VOCAB_RU = Object.freeze([]);

// Continuation markers — signal that the current turn is an
// elliptical follow-up to the previous one ("also", "too", "and", "as
// well"). Used to gate food-domain carry-over so a topic switch
// ("What is the weather?") cannot inherit food context from a prior
// food purchase turn. Deliberately narrow.
const CONTINUATION_MARKERS_ANY = Object.freeze([
  'also', 'too', 'as well',
]);
const CONTINUATION_MARKERS_LEADING = Object.freeze([
  'and',
]);

// Purchase verbs — exactly the list the spec lays out + obvious
// morphological variants. "pick" is intentionally omitted (the spec
// did not include it and "pick" matches too many non-purchase senses).
const PURCHASE_VERBS_EN = Object.freeze([
  'buy', 'buys', 'buying', 'bought',
  'order', 'orders', 'ordering', 'ordered',
  'get', 'gets', 'getting', 'got',
  'choose', 'chooses', 'choosing', 'chose', 'chosen',
  'bring', 'brings', 'bringing', 'brought',
  'take', 'takes', 'taking', 'took', 'taken',
  'purchase', 'purchases', 'purchasing', 'purchased',
]);
const PURCHASE_VERBS_RU = Object.freeze([]);

// Word-boundary lookarounds. English-only public demo.
const NLB = '(?<![A-Za-z])';
const NLA = '(?![A-Za-z])';

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildVocabRegex(words) {
  if (!words || words.length === 0) return null;
  const alt = words.map(escapeRegex).join('|');
  return new RegExp(NLB + '(?:' + alt + ')' + NLA, 'i');
}

const FOOD_RE         = buildVocabRegex(FOOD_VOCAB_EN);
const PURCHASE_VERB_RE = buildVocabRegex(PURCHASE_VERBS_EN);

// ─────────────────────────────────────────────────────────────────────
// Signal detectors
// ─────────────────────────────────────────────────────────────────────

function hasFoodVocab(message) {
  if (typeof message !== 'string' || !message.trim()) return false;
  return FOOD_RE.test(message);
}

function hasPurchaseVerb(message) {
  if (typeof message !== 'string' || !message.trim()) return false;
  return PURCHASE_VERB_RE.test(message);
}

// Explicit continuation-marker gate. Only used to admit food-domain
// carry-over from the immediately preceding user turn. Deliberately
// bounded — this is not a general dialog-act classifier.
const CONTINUATION_ANY_RE  = buildVocabRegex(CONTINUATION_MARKERS_ANY);
function _leadingRe(words) {
  const alt = words.map(escapeRegex).join('|');
  return new RegExp('^\\s*(?:' + alt + ')' + NLA, 'i');
}
const CONTINUATION_LEADING_RE = _leadingRe(CONTINUATION_MARKERS_LEADING);

function isContinuationTurn(message) {
  if (typeof message !== 'string' || !message.trim()) return false;
  if (CONTINUATION_LEADING_RE.test(message)) return true;
  if (CONTINUATION_ANY_RE && CONTINUATION_ANY_RE.test(message)) return true;
  return false;
}

function previousUserMessage(history) {
  if (!Array.isArray(history)) return null;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m && m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
      return m.content;
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────
// Public detector
// ─────────────────────────────────────────────────────────────────────

/**
 * @param {object} args
 * @param {string} args.currentMessage
 * @param {Array}  [args.history]
 * @returns {{
 *   active:          boolean,
 *   purchaseIntent:  boolean,
 *   foodEvidence:    boolean,
 *   continuityUsed:  boolean,
 *   evidenceSource:  'current_message' | 'previous_user_turn' | null,
 *   warning:         null
 * }}
 */
function detectFoodContext({ currentMessage, history } = {}) {
  const cur = String(currentMessage || '');
  const curPurchase = hasPurchaseVerb(cur);
  const curFood     = hasFoodVocab(cur);
  const curCont     = isContinuationTurn(cur);

  const prev = previousUserMessage(history);
  const prevPurchase = prev ? hasPurchaseVerb(prev) : false;
  const prevFood     = prev ? hasFoodVocab(prev)    : false;
  const prevCarry    = !!(prev && prevPurchase && prevFood);

  // ── (A) Current turn has its own purchase verb.
  //        (a) With food noun in current → fresh food purchase.
  //        (b) Without food noun BUT current is a continuation ("Also
  //            buy some for Bob") AND prev turn was a food purchase
  //            → inherit food evidence from prev. Person targeting is
  //            done downstream from CURRENT-turn resolutions only.
  //        (c) Without food noun and NOT a continuation ("Now order a
  //            hammer for Alice") → new product context, no carry.
  if (curPurchase) {
    if (curFood) {
      return {
        active:         true,
        purchaseIntent: true,
        foodEvidence:   true,
        continuityUsed: false,
        evidenceSource: 'current_message',
        warning:        null,
      };
    }
    if (curCont && prevCarry) {
      return {
        active:         true,
        purchaseIntent: true,
        foodEvidence:   true,
        continuityUsed: true,
        evidenceSource: 'previous_user_turn',
        warning:        null,
      };
    }
    return {
      active:         false,
      purchaseIntent: true,
      foodEvidence:   false,
      continuityUsed: false,
      evidenceSource: null,
      warning:        null,
    };
  }

  // ── (B) Current turn has food vocab but no purchase verb. This is
  //        the "Clara likes cake" / "Tell me about milk" /
  //        "Alice ate fish" class — food domain *mentioned*, no
  //        purchase intent → inactive.
  if (curFood) {
    return {
      active:         false,
      purchaseIntent: false,
      foodEvidence:   true,
      continuityUsed: false,
      evidenceSource: null,
      warning:        null,
    };
  }

  // ── (C) Current turn has neither purchase verb nor food vocab.
  //        Inherit ONLY when the current turn is an explicit
  //        continuation ("And for her children too."). A pure topic
  //        switch ("What is the weather?") has no continuation marker
  //        and therefore does NOT carry the prior food context forward.
  if (curCont && prevCarry) {
    return {
      active:         true,
      purchaseIntent: true,
      foodEvidence:   true,
      continuityUsed: true,
      evidenceSource: 'previous_user_turn',
      warning:        null,
    };
  }

  return {
    active:         false,
    purchaseIntent: false,
    foodEvidence:   false,
    continuityUsed: false,
    evidenceSource: null,
    warning:        null,
  };
}

// ─────────────────────────────────────────────────────────────────────
// Union helper — used by pack_builder to rebuild person_safety_facts
// for (resolved ∪ traversed) so traversed children / partners get
// their safety facts surfaced too. Deterministic dedup by personId.
// ─────────────────────────────────────────────────────────────────────

function unionResolvedAndTraversed(mentionedPeople, targetedRelationships) {
  const resolved = (mentionedPeople && Array.isArray(mentionedPeople.resolved))
    ? mentionedPeople.resolved.slice() : [];
  const traversed = (targetedRelationships && Array.isArray(targetedRelationships.people))
    ? targetedRelationships.people : [];

  const seen = new Set(resolved.map(r => r && r.personId).filter(Boolean));
  for (const t of traversed) {
    if (!t || !t.personId || seen.has(t.personId)) continue;
    seen.add(t.personId);
    // Synthesize a resolved-shape entry so buildPersonSafetyFacts can
    // consume it without changes. resolutionSource='role' is the
    // closest enum value for "discovered via explicit group reference".
    resolved.push({
      personId:         t.personId,
      displayName:      t.displayName,
      mentionText:      t.displayName,
      resolutionSource: 'role',
      confidence:       0.85,
    });
  }
  return {
    resolved,
    unresolved: (mentionedPeople && mentionedPeople.unresolved) || [],
    ambiguous:  (mentionedPeople && mentionedPeople.ambiguous)  || [],
  };
}

module.exports = {
  detectFoodContext,
  unionResolvedAndTraversed,
  hasFoodVocab,
  hasPurchaseVerb,
  isContinuationTurn,
  FOOD_VOCAB_EN, FOOD_VOCAB_RU,
  PURCHASE_VERBS_EN, PURCHASE_VERBS_RU,
  CONTINUATION_MARKERS_ANY, CONTINUATION_MARKERS_LEADING,
};

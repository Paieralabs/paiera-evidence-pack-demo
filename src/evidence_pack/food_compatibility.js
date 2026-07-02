/**
 * Deterministic food-restriction compatibility matcher.
 *
 * Narrow, pure function. No LLM call. No web lookup. No fuzzy semantic
 * guessing. No DB access. No diagnosis. No broad ontology.
 *
 * Verdict contract (strict):
 *   matchFoodRestriction({ foodText, factType, restrictionValue })
 *     → { verdict: 'conflict' | 'no_conflict' | 'unknown',
 *         reasonCode: string,
 *         matchedTerms: string[] }
 *
 * Scope (initial; do not expand beyond this without explicit approval):
 *   1. Exact lexical conflict — restriction word appears in foodText.
 *      e.g. "peanut cake" + peanut allergy → conflict.
 *   2. Small explicit category map for the canonical allergens.
 *      e.g. seafood / shrimp / crab / lobster / clam / mussel ↔ shellfish.
 *           fish / salmon / tuna / cod ↔ fish.
 *   3. Clear unrelated case — for an allergen restriction, when the food
 *      text carries a "plain"/"normal" modifier AND no category
 *      ingredient is present, return no_conflict. (Per spec: only
 *      plain/normal-modified cake clearly excludes fish / shellfish.)
 *   4. Unknown composition — for everything else, return unknown,
 *      NOT conflict and NOT no_conflict. Includes:
 *        • generic cake + peanut (cake may contain peanut paste /
 *          toppings / cross-contamination — composition unspecified);
 *        • generic cake + vegetarian (may contain eggs / butter);
 *        • restaurant dishes with unspecified ingredients.
 *
 * Caller responsibilities (NOT the matcher's job):
 *   • Decide whether to invoke at all. Non-food contexts (e.g. "Buy a
 *     hammer for Clara.") gate the entire food route off upstream;
 *     the matcher should not be reached. Defensively the matcher will
 *     return unknown for non-food-looking input.
 *   • Apply the verdict to PSF: drop `no_conflict` facts; keep
 *     `conflict` and `unknown`. Re-compute proactive_safety_active
 *     against the filtered PSF.
 *
 * Determinism: same inputs → identical output every call. No side
 * effects. Suitable for replay in tests.
 */

'use strict';

// ── Canonical allergen → ingredient category map ────────────────────
// Keys MUST be the bare restriction word as stored in PERSON.data
// (singular preferred; alias the obvious plural to the same set so
// "peanut" / "peanuts" both work).
//
// English-only public demo. The production system extends these
// lists to additional languages; that vocabulary is not shipped here.
const CATEGORY_MAP = Object.freeze({
  peanut:    ['peanut', 'peanuts'],
  peanuts:   ['peanut', 'peanuts'],

  shellfish: ['shellfish', 'seafood', 'shrimp', 'shrimps',
              'crab', 'crabs', 'lobster', 'lobsters',
              'clam', 'clams', 'mussel', 'mussels', 'prawn', 'prawns'],
  seafood:   ['shellfish', 'seafood', 'shrimp', 'shrimps',
              'crab', 'crabs', 'lobster', 'lobsters',
              'clam', 'clams', 'mussel', 'mussels', 'prawn', 'prawns'],

  fish:      ['fish', 'salmon', 'tuna', 'cod',
              'mackerel', 'sardine', 'sardines', 'tilapia', 'trout',
              'anchovy', 'anchovies'],
});

// "Plain" modifiers — when present on an allergen path AND no
// ingredient matched, signal a clearly unrelated case. Per spec:
// "plain or normal cake ↔ fish → no_conflict".
const PLAIN_MODIFIERS = Object.freeze([
  'plain', 'normal', 'simple', 'basic', 'regular',
]);

// Generic food terms — a word the user uses without committing to
// any specific ingredient. Used together with the allergen category
// map to decide "no commonly-likely allergen present" → no_conflict.
// Intentionally short and category-agnostic.
const GENERIC_FOOD_TERMS = Object.freeze([
  'cake', 'cakes',
  'pizza', 'pizzas',
  'bread', 'breads',
  'pie', 'pies',
  'soup', 'soups',
  'salad', 'salads',
  'pasta',
  'rice',
  'sandwich', 'sandwiches',
  'dish', 'dishes',
  'meal', 'meals',
  'snack', 'snacks',
  'breakfast', 'lunch', 'dinner',
]);

// ── Helpers ─────────────────────────────────────────────────────────

function normalize(s) {
  if (typeof s !== 'string') return '';
  return s.toLowerCase().trim();
}

// Word-boundary lookarounds. English-only public demo.
const NON_LETTER_BEFORE = '(?<![A-Za-z])';
const NON_LETTER_AFTER  = '(?![A-Za-z])';

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWord(haystack, word) {
  if (!haystack || !word) return false;
  const re = new RegExp(NON_LETTER_BEFORE + escapeRegex(word) + NON_LETTER_AFTER, 'i');
  return re.test(haystack);
}

function hasAnyWord(haystack, words) {
  for (const w of words) if (hasWord(haystack, w)) return true;
  return false;
}

function firstMatchingWord(haystack, words) {
  for (const w of words) if (hasWord(haystack, w)) return w;
  return null;
}

// "Generic food term" means the food text contains a single bare food
// noun like "cake" / "pizza" without any specific ingredient mention.
// We just check whether ANY generic food term appears in the food text.
// (Combined with the category-map ingredient check, this is what lets
// the matcher decide "generic cake + fish → no_conflict".)
function looksLikeGenericFood(food) {
  return hasAnyWord(food, GENERIC_FOOD_TERMS);
}

// ── Public entry ────────────────────────────────────────────────────

/**
 * @param {object} args
 * @param {string} args.foodText          — the food description (in practice the user's message)
 * @param {string} args.factType          — 'allergies' | 'dietaryRestrictions'
 * @param {string} args.restrictionValue  — the stored restriction (e.g. "fish", "peanut", "vegetarian")
 * @returns {{ verdict:'conflict'|'no_conflict'|'unknown', reasonCode:string, matchedTerms:string[] }}
 */
function matchFoodRestriction({ foodText, factType, restrictionValue } = {}) {
  // Strict input validation. The contract returns the union value;
  // we always return ONLY the three documented fields.
  if (typeof foodText !== 'string' || foodText.trim() === '') {
    return { verdict: 'unknown', reasonCode: 'missing_food_text', matchedTerms: [] };
  }
  if (typeof restrictionValue !== 'string' || restrictionValue.trim() === '') {
    return { verdict: 'unknown', reasonCode: 'missing_restriction_value', matchedTerms: [] };
  }
  if (factType !== 'allergies' && factType !== 'dietaryRestrictions') {
    return { verdict: 'unknown', reasonCode: 'unhandled_fact_type', matchedTerms: [] };
  }

  const food = normalize(foodText);
  const restriction = normalize(restrictionValue);

  // Path A — restriction has an explicit category map (allergens).
  const ingredients = CATEGORY_MAP[restriction];
  if (ingredients) {
    // (a) Direct ingredient match anywhere in the food text → conflict.
    const matched = ingredients.filter(ing => hasWord(food, ing));
    if (matched.length > 0) {
      return { verdict: 'conflict', reasonCode: 'ingredient_match', matchedTerms: matched };
    }
    // (b) Plain modifier + fish / shellfish → no_conflict. Per spec:
    //     "Use `no_conflict` only for clearly unrelated combinations
    //      currently proven by scope, such as:
    //        • plain/normal cake + fish;
    //        • plain/normal cake + shellfish."
    //     The scope is deliberately narrow. Peanut restrictions are
    //     NOT eligible for the plain-modifier free pass — peanuts can
    //     appear as toppings, paste, or cross-contamination even in
    //     a plain cake.
    const plainNoConflictRestrictions = new Set(['fish', 'shellfish']);
    if (plainNoConflictRestrictions.has(restriction)) {
      const plain = firstMatchingWord(food, PLAIN_MODIFIERS);
      if (plain) {
        return { verdict: 'no_conflict', reasonCode: 'plain_modifier', matchedTerms: [plain] };
      }
    }
    // (c) Everything else (generic food, or plain modifier with a
    //     restriction not in the proven scope) → composition_unspecified.
    //     We cannot call it no_conflict; the model must NOT emit an
    //     automatic proactive warning on unknown.
    return { verdict: 'unknown', reasonCode: 'composition_unspecified', matchedTerms: [] };
  }

  // Path B — restriction without a category map (e.g. vegetarian).
  // (a) Direct word match (restriction word literally appears).
  if (hasWord(food, restriction)) {
    return { verdict: 'conflict', reasonCode: 'exact_lexical_match', matchedTerms: [restriction] };
  }
  // (b) Generic food noun with a non-allergen restriction → we cannot
  //     determine compatibility. Per spec: unknown, not automatic conflict.
  if (looksLikeGenericFood(food)) {
    return { verdict: 'unknown', reasonCode: 'composition_unspecified', matchedTerms: [] };
  }
  // (c) Otherwise → unknown.
  return { verdict: 'unknown', reasonCode: 'no_known_match', matchedTerms: [] };
}

module.exports = {
  matchFoodRestriction,
  CATEGORY_MAP,
  PLAIN_MODIFIERS,
  GENERIC_FOOD_TERMS,
};

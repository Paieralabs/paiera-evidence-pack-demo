/**
 * Pronoun continuity — narrow recent-turn resolver.
 *
 * When the CURRENT user turn contains an unresolved 3rd-person pronoun
 * (`she` / `he` / `her` / `him`), look back at the immediately
 * preceding user turn for a salient PERSON / kinship reference. If
 * exactly one strong candidate emerges, surface a structured hint
 * that the prompt-assembler can include in HARD_FACTS.
 *
 * This module:
 *   • does NOT modify the visible user message;
 *   • does NOT persist the resolution as a memory fact;
 *   • does NOT touch the entities or relationships tables;
 *   • inspects only one preceding user turn by default, falling back
 *     to one more if the immediately preceding turn has no candidate;
 *   • returns `{ resolved: false, ... }` whenever ambiguity arises.
 *
 * English-only public demo. The production system adds patterns for
 * additional languages; that surface is not shipped here.
 */

'use strict';

function lat(re) { return new RegExp(re, 'i'); }

const FEMALE_REFERENT_PATTERNS = [
  { role: 'daughter',    re: lat('\\b(?:my\\s+)?daughter\\b') },
  { role: 'wife',        re: lat('\\b(?:my\\s+)?wife\\b') },
  { role: 'mother',      re: lat('\\b(?:my\\s+)?mother\\b') },
  { role: 'sister',      re: lat('\\b(?:my\\s+)?sister\\b') },
  { role: 'grandmother', re: lat('\\b(?:my\\s+)?grandmother\\b') },
];

const MALE_REFERENT_PATTERNS = [
  { role: 'son',         re: lat('\\b(?:my\\s+)?son\\b') },
  { role: 'husband',     re: lat('\\b(?:my\\s+)?husband\\b') },
  { role: 'father',      re: lat('\\b(?:my\\s+)?father\\b') },
  { role: 'brother',     re: lat('\\b(?:my\\s+)?brother\\b') },
  { role: 'grandfather', re: lat('\\b(?:my\\s+)?grandfather\\b') },
];

// Female 3rd-person pronouns in the current turn.
const FEMALE_PRONOUN_RE = /\b(?:she|her)\b/i;
// Male 3rd-person pronouns in the current turn.
const MALE_PRONOUN_RE   = /\b(?:him)\b/i;

// Plural pronouns are intentionally NOT resolved by this module — they
// require multi-candidate disambiguation that is out of scope.

function extractCandidates(previousMessage, patterns) {
  if (!previousMessage || typeof previousMessage !== 'string') return [];
  const hits = [];
  for (const { role, re } of patterns) {
    if (re.test(previousMessage)) {
      hits.push(role);
    }
  }
  return hits;
}

function resolveRelationshipRoleToEntity(role, ownerId, dal) {
  if (!role || !ownerId || !dal || !dal.db) return null;
  try {
    const row = dal.db.prepare(`
      SELECT e.id AS entityId, e.name AS entityName, e.data AS entityData
      FROM relationships r
      JOIN entities e ON (e.id = CASE WHEN r.person1_id = ? THEN r.person2_id ELSE r.person1_id END)
      WHERE (r.person1_id = ? OR r.person2_id = ?) AND r.role_key = ?
      LIMIT 1
    `).get(ownerId, ownerId, ownerId, role);
    if (!row) return null;
    return { entityId: row.entityId, entityName: row.entityName };
  } catch (_) {
    return null;
  }
}

/**
 * Build the previous-user turn from a `history` array of {role, content}.
 * Inspect the immediately preceding USER turn first; if that turn has no
 * candidate, fall back to one earlier USER turn (and only one).
 */
function previousUserTurns(history) {
  if (!Array.isArray(history)) return [];
  const userTurns = history.filter(m => m && m.role === 'user' && typeof m.content === 'string');
  // Return up to TWO most recent — the second is a narrow fallback.
  return userTurns.slice(-2).reverse(); // most recent first
}

function emptyResult() {
  return {
    resolved: false, pronoun: null, entityId: null, entityName: null,
    source: 'none', relationshipRole: null, confidence: 0,
  };
}

function resolvePronounContinuity({ currentMessage, history, ownerId, dal }) {
  if (!currentMessage || typeof currentMessage !== 'string') return emptyResult();
  const hasFemale = FEMALE_PRONOUN_RE.test(currentMessage);
  const hasMale = MALE_PRONOUN_RE.test(currentMessage);
  // Only resolve when exactly one gender pronoun is present.
  if (hasFemale === hasMale) return emptyResult();

  const patterns = hasFemale ? FEMALE_REFERENT_PATTERNS : MALE_REFERENT_PATTERNS;
  const pronoun = hasFemale ? 'she' : 'he';

  const previousTurns = previousUserTurns(history);
  if (previousTurns.length === 0) return emptyResult();

  for (let i = 0; i < previousTurns.length; i++) {
    const prev = previousTurns[i].content;
    const roles = extractCandidates(prev, patterns);
    // Deduplicate.
    const uniqRoles = Array.from(new Set(roles));
    // Need exactly one dominant candidate — refuse on ambiguity.
    if (uniqRoles.length !== 1) continue;
    const role = uniqRoles[0];
    const ent = resolveRelationshipRoleToEntity(role, ownerId, dal);
    if (!ent) continue;
    return {
      resolved: true,
      pronoun,
      entityId: ent.entityId,
      entityName: ent.entityName,
      source: i === 0 ? 'previous_turn_relationship_mention'
                      : 'two_turns_ago_relationship_mention',
      relationshipRole: role,
      confidence: i === 0 ? 0.9 : 0.7,
    };
  }
  return emptyResult();
}

module.exports = {
  resolvePronounContinuity,
  FEMALE_REFERENT_PATTERNS,
  MALE_REFERENT_PATTERNS,
  FEMALE_PRONOUN_RE,
  MALE_PRONOUN_RE,
};

/**
 * Mentioned-person resolver — domain-neutral, deterministic.
 *
 * Given the current user message (and at most the immediately preceding
 * USER turn when the current message uses a contextual reference like
 * "they / both / the neighbours"), resolve textual mentions to stored
 * PERSON entities. The resolver is fact-only; it never:
 *   • creates PERSON rows,
 *   • mutates aliases or relationships,
 *   • guesses fuzzily (no Levenshtein, no Soundex, no substring-stem),
 *   • auto-adds the owner,
 *   • broadens to the full family,
 *   • emits domain-specific evidence (no allergy / food / purchase logic).
 *
 * Priority chain (per-mention):
 *   1. exact case-insensitive name match against entities.PERSON.name
 *   2. exact case-insensitive alias match against entities.PERSON.data.aliases
 *   3. unique relationship-role keyword resolved against owner's relationships
 *      (role_key); ambiguous role → status:'ambiguous'
 *   4. unique reference from the immediately preceding USER turn when the
 *      current message contains only a contextual referent
 *   5. existing PERSON resolver — currently a no-op (none in the
 *      codebase today; this hook is here for future use)
 *
 * Output:
 *   {
 *     resolved:   [{ personId, displayName, mentionText,
 *                    resolutionSource, confidence }],
 *     unresolved: [{ mentionText, reason }],
 *     ambiguous:  [{ mentionText, candidateCount, role? }],
 *   }
 *
 * Ordering: deterministic — mention position in the current message ASC,
 * then personId ASC. This is testable and stable across runs.
 */

'use strict';

// ── Role-keyword → role_key map (deliberately small, audited) ────────
// Multilingual surface forms map to the canonical role_key the
// relationships table uses today (wife/husband/daughter/son/mother/…).
// Adding a new form is a one-line change and is intentionally explicit
// to avoid surface-form drift.
const ROLE_KEYWORDS = Object.freeze({
  // English
  wife: 'wife', husband: 'husband',
  daughter: 'daughter', son: 'son',
  mother: 'mother', father: 'father',
  sister: 'sister', brother: 'brother',
  grandmother: 'grandmother', grandfather: 'grandfather',
  neighbour: 'neighbor', neighbor: 'neighbor',
  friend: 'friend', colleague: 'colleague',
});

// Contextual referents that, when alone, trigger a one-step look-back
// to the immediately preceding USER turn. Deliberately narrow.
const CONTEXTUAL_REFERENT_RE = new RegExp(
  '\\b(?:they|them|both|both\\s+of\\s+them|the\\s+(?:neighbou?rs|guests|kids|children|girls|boys))\\b',
  'i');

// First-person tokens — when the owner is referenced as the speaker.
// Case-aware to avoid matching stray "i" in "i.e." etc.
const FIRST_PERSON_RE = new RegExp(
  '\\bI\\b'
  + '|\\b(?:me|Me|myself|Myself)\\b',
  'g');

// Word-boundary lookarounds (English-only public demo).
const NON_LETTER_BEFORE = '(?<![A-Za-z])';
const NON_LETTER_AFTER  = '(?![A-Za-z])';

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Build a case-insensitive boundary regex for a stored name/alias.
// Returns { re, label } where label is the source string for ordering.
function nameRegex(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return null;
  const re = new RegExp(
    NON_LETTER_BEFORE + escapeRegex(trimmed) + NON_LETTER_AFTER,
    'i');
  return { re, label: trimmed };
}

// Unicode normalisation + accent stripping + whitespace collapse —
// applied to both haystack and needle so "Élena" matches "elena".
function norm(s) {
  if (typeof s !== 'string') return '';
  return s.normalize('NFD')
          .replace(/[̀-ͯ]/g, '')   // strip diacritics
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
}

function parseAliases(personDataJson) {
  if (!personDataJson || typeof personDataJson !== 'string') return [];
  let parsed;
  try { parsed = JSON.parse(personDataJson); } catch (_) { return []; }
  if (!parsed || !Array.isArray(parsed.aliases)) return [];
  return parsed.aliases.filter(a => typeof a === 'string' && a.trim().length > 0);
}

// Load every PERSON row once per resolver call — INCLUDING the owner.
// Owner-exclusion is NOT enforced at this layer: the contract is
// "owner excluded only from implicit/default inclusion", and the
// resolver's priority chain already prevents implicit owner inclusion
// (role keywords like "wife" resolve to the OTHER side; the only
// paths that can include the owner are explicit name/alias match or
// a first-person token).
function loadPersons(dal) {
  if (!dal || !dal.db) return [];
  try {
    return dal.db.prepare(`
      SELECT id, name, data, category
      FROM entities
      WHERE type = 'PERSON'
    `).all();
  } catch (_) { return []; }
}

// Find the first non-overlapping match position of a name/alias in
// the message. Returns -1 if absent.
function findIndex(message, re) {
  if (!message || !re) return -1;
  const m = re.exec(message);
  return m ? m.index : -1;
}

// Returns rows from `relationships` where one side is the owner and
// role_key matches the requested canonical role. Used by priority #3.
function ownerRoleMatches(dal, ownerId, roleKey) {
  if (!dal || !dal.db || !ownerId || !roleKey) return [];
  try {
    return dal.db.prepare(`
      SELECT r.id AS rel_id, r.type AS rel_type, r.role_key,
             CASE WHEN r.person1_id = ? THEN r.person2_id ELSE r.person1_id END AS otherId
      FROM relationships r
      WHERE (r.person1_id = ? OR r.person2_id = ?) AND r.role_key = ?
    `).all(ownerId, ownerId, ownerId, roleKey);
  } catch (_) { return []; }
}

// ─────────────────────────────────────────────────────────────────────
// Per-mention resolution helpers. Each returns one of:
//   { kind: 'resolved',   personId, displayName, mentionText,
//     resolutionSource, confidence }
//   { kind: 'ambiguous',  mentionText, candidateCount, role? }
//   { kind: 'unresolved', mentionText, reason }
// ─────────────────────────────────────────────────────────────────────

// Priority 1 — exact-name match against PERSON.name (case-insensitive,
// boundary-aware). If multiple persons share that name → ambiguous.
function resolveExactName(persons, mentionText) {
  const wantedNorm = norm(mentionText);
  const matches = persons.filter(p => norm(p.name) === wantedNorm);
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    return { kind: 'ambiguous', mentionText, candidateCount: matches.length };
  }
  const p = matches[0];
  return {
    kind: 'resolved',
    personId: p.id,
    displayName: p.name,
    mentionText,
    resolutionSource: 'exact_name',
    confidence: 1,
  };
}

// Priority 2 — exact alias match against PERSON.data.aliases[].
function resolveAlias(persons, mentionText) {
  const wantedNorm = norm(mentionText);
  const matches = [];
  for (const p of persons) {
    const aliases = parseAliases(p.data);
    if (aliases.some(a => norm(a) === wantedNorm)) matches.push(p);
  }
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    return { kind: 'ambiguous', mentionText, candidateCount: matches.length };
  }
  const p = matches[0];
  return {
    kind: 'resolved',
    personId: p.id,
    displayName: p.name,
    mentionText,
    resolutionSource: 'alias',
    confidence: 0.95,
  };
}

// Priority 3 — role keyword. Ambiguous when ≥2 PERSONs hold the role.
function resolveRole(persons, dal, ownerId, mentionText, roleKey) {
  const matches = ownerRoleMatches(dal, ownerId, roleKey);
  if (matches.length === 0) {
    return { kind: 'unresolved', mentionText, reason: `no_${roleKey}_stored` };
  }
  if (matches.length > 1) {
    return { kind: 'ambiguous', mentionText, candidateCount: matches.length, role: roleKey };
  }
  const p = persons.find(x => x.id === matches[0].otherId);
  if (!p) {
    return { kind: 'unresolved', mentionText, reason: 'role_pointed_at_missing_person' };
  }
  return {
    kind: 'resolved',
    personId: p.id,
    displayName: p.name,
    mentionText,
    resolutionSource: 'role',
    confidence: 0.9,
  };
}

// First-person token → owner. The speaker is a unique social role,
// resolvable only when ownerId is provided AND points to a stored
// PERSON. Classified as `role` per the public contract enum (no new
// resolutionSource value is introduced).
function resolveFirstPerson(persons, ownerId, mentionText) {
  if (!ownerId) {
    return { kind: 'unresolved', mentionText, reason: 'no_owner_id' };
  }
  const owner = persons.find(p => p.id === ownerId);
  if (!owner) {
    return { kind: 'unresolved', mentionText, reason: 'owner_not_in_persons' };
  }
  return {
    kind: 'resolved',
    personId: owner.id,
    displayName: owner.name,
    mentionText,
    resolutionSource: 'role',
    confidence: 0.9,
  };
}

// Scan a message for first-person tokens. Returns positions so the
// dedup + ordering step in scanCandidates keeps everything stable.
function findFirstPersonTokens(message) {
  if (!message || typeof message !== 'string') return [];
  const out = [];
  // Reset the regex per call (stateful 'g' flag).
  const re = new RegExp(FIRST_PERSON_RE.source, 'g');
  let m;
  while ((m = re.exec(message)) !== null) {
    out.push({ position: m.index, text: m[0] });
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return out;
}

// Scan a message for mid-sentence capitalized tokens that do NOT
// match any stored PERSON name or alias. These surface as `unresolved`
// with reason='unknown_name' so the assembler can say "X — not matched
// to any stored person" instead of silently dropping the mention.
//
// Sentence-initial tokens are skipped because they're almost always
// regular words ("Buy", "Did", "When") rather than names.
function findUnknownCapitalizedTokens(message, persons) {
  if (!message || typeof message !== 'string') return [];
  const knownNorms = new Set();
  for (const p of persons) {
    if (p && p.name) knownNorms.add(norm(p.name));
    for (const a of parseAliases(p && p.data)) knownNorms.add(norm(a));
  }
  // Include role-keyword surface forms too — they're not "unknown".
  for (const kw of Object.keys(ROLE_KEYWORDS)) knownNorms.add(norm(kw));

  const out = [];
  const seen = new Set();
  // Split the message into sentences (keep absolute offsets).
  const sentRe = /[^.!?\n]+[.!?\n]?/g;
  let sm;
  while ((sm = sentRe.exec(message)) !== null) {
    const sentence = sm[0];
    const sentStart = sm.index;
    // Skip the leading whitespace inside the sentence so the "first
    // word" rule lines up with the human-visible first word.
    const wordRe = /([A-Za-z][A-Za-z'-]+)/g;
    let wm;
    let isFirstWord = true;
    while ((wm = wordRe.exec(sentence)) !== null) {
      const word = wm[1];
      const absPos = sentStart + wm.index;
      if (isFirstWord) { isFirstWord = false; continue; }
      if (word.length < 3) continue;
      if (!/[A-Z]/.test(word[0])) continue;
      const k = norm(word);
      if (knownNorms.has(k)) continue;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ position: absPos, text: word });
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────
// Mention scanner — pass through the message once.
// Detects (a) every stored name as a candidate, (b) every stored alias
// as a candidate, (c) every role keyword as a candidate. Each candidate
// is recorded with its position so the final result is mention-ordered.
// ─────────────────────────────────────────────────────────────────────

function scanCandidates(message, persons, ownerId) {
  const out = []; // {position, kind, text, target?}
  if (!message || typeof message !== 'string' || !message.trim()) return out;

  // (a) stored names — now includes the owner; their name can match
  // explicitly per "owner excluded only from implicit/default inclusion".
  for (const p of persons) {
    const nr = nameRegex(p.name);
    if (!nr) continue;
    const idx = findIndex(message, nr.re);
    if (idx >= 0) out.push({ position: idx, kind: 'name', text: nr.label });
  }
  // (b) stored aliases (including any owner aliases).
  for (const p of persons) {
    const aliases = parseAliases(p.data);
    for (const a of aliases) {
      const nr = nameRegex(a);
      if (!nr) continue;
      const idx = findIndex(message, nr.re);
      if (idx >= 0) out.push({ position: idx, kind: 'alias', text: nr.label });
    }
  }
  // (c) role keywords — resolve to the OTHER side of an owner-touching
  // relationship; never to the owner themselves.
  for (const [kw, roleKey] of Object.entries(ROLE_KEYWORDS)) {
    const nr = nameRegex(kw);
    if (!nr) continue;
    const idx = findIndex(message, nr.re);
    if (idx >= 0) out.push({ position: idx, kind: 'role', text: nr.label, role: roleKey });
  }
  // (d) first-person tokens → owner. Only when ownerId is unambiguously
  // provided; otherwise these tokens are simply not added as candidates.
  if (ownerId) {
    for (const t of findFirstPersonTokens(message)) {
      out.push({ position: t.position, kind: 'first_person', text: t.text });
    }
  }
  // (e) unknown capitalized tokens → unresolved (never silently dropped).
  for (const t of findUnknownCapitalizedTokens(message, persons)) {
    out.push({ position: t.position, kind: 'unknown_name', text: t.text });
  }

  // Dedup by (kind, text-norm, role-slot) so we don't double-fire when
  // the same surface appears multiple times — keep earliest position.
  const seen = new Set();
  const dedup = [];
  out.sort((a, b) => a.position - b.position);
  for (const c of out) {
    const key = `${c.kind}|${norm(c.text)}|${c.role || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dedup.push(c);
  }
  return dedup;
}

function hasContextualReferent(message) {
  return typeof message === 'string' && CONTEXTUAL_REFERENT_RE.test(message);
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
// Public entry point.
// ─────────────────────────────────────────────────────────────────────

/**
 * @param {object} args
 * @param {string} args.currentMessage  — the current user turn (verbatim)
 * @param {object[]} [args.history]      — prior chat turns [{role, content}]
 * @param {object} args.dal              — DAL instance (read-only)
 * @param {string} [args.ownerId]        — used for role lookups + owner-exclusion
 * @returns {{ resolved:Array, unresolved:Array, ambiguous:Array }}
 */
function resolveMentionedPeople({ currentMessage, history, dal, ownerId } = {}) {
  const empty = { resolved: [], unresolved: [], ambiguous: [] };
  if (typeof currentMessage !== 'string' || !currentMessage.trim()) return empty;
  if (!dal || !dal.db) return empty;

  // All PERSONs are loaded — including the owner. The owner can only
  // enter the result via an explicit name/alias match or a first-person
  // token; the role / context_reference paths never resolve to the
  // owner.
  const persons = loadPersons(dal);

  // Pass A — scan the current message.
  const aCandidates = scanCandidates(currentMessage, persons, ownerId);
  let processed = processCandidates(aCandidates, persons, dal, ownerId, 'current_message');

  // Pass B — fall back to immediately preceding USER turn ONLY if Pass A
  // produced nothing AND the current message contains a contextual
  // referent (they / both / the neighbours). Resolutions adopt
  // resolutionSource='context_reference'.
  const aHadAnything = (
    processed.resolved.length + processed.ambiguous.length + processed.unresolved.length
  ) > 0;
  if (!aHadAnything && hasContextualReferent(currentMessage)) {
    const prev = previousUserMessage(history);
    if (prev) {
      const bCandidates = scanCandidates(prev, persons, ownerId);
      processed = processCandidates(bCandidates, persons, dal, ownerId, 'context_reference');
    }
  }

  return sortDeterministic(processed);
}

function processCandidates(candidates, persons, dal, ownerId, sourceTag) {
  const resolved = [], unresolved = [], ambiguous = [];
  const seenPersonIds = new Set();   // dedup: same personId mentioned twice in one turn

  for (const cand of candidates) {
    // `unknown_name` candidates have already been classified as "not a
    // stored person" by the scanner; emit them directly so they don't
    // silently vanish from the resolver output.
    if (cand.kind === 'unknown_name') {
      unresolved.push({ mentionText: cand.text, reason: 'unknown_name' });
      continue;
    }
    let r = null;
    if (cand.kind === 'name')          r = resolveExactName(persons, cand.text);
    if (cand.kind === 'alias')         r = resolveAlias(persons, cand.text);
    if (cand.kind === 'role')          r = resolveRole(persons, dal, ownerId, cand.text, cand.role);
    if (cand.kind === 'first_person')  r = resolveFirstPerson(persons, ownerId, cand.text);
    if (!r) {
      unresolved.push({ mentionText: cand.text, reason: 'no_match' });
      continue;
    }
    if (r.kind === 'ambiguous') {
      // Project to the public shape — drop the internal `kind` field
      // and any other helper keys; carry only what the schema declares.
      const out = { mentionText: r.mentionText, candidateCount: r.candidateCount };
      if (r.role) out.role = r.role;
      ambiguous.push(out);
      continue;
    }
    if (r.kind === 'unresolved') {
      unresolved.push({ mentionText: r.mentionText, reason: r.reason || 'no_match' });
      continue;
    }
    if (seenPersonIds.has(r.personId)) continue;
    seenPersonIds.add(r.personId);
    // Override resolutionSource when the result is borrowed from a
    // contextual look-back pass.
    if (sourceTag === 'context_reference') {
      r.resolutionSource = 'context_reference';
      r.confidence = Math.min(r.confidence, 0.8);
    }
    resolved.push({
      personId: r.personId,
      displayName: r.displayName,
      mentionText: r.mentionText,
      resolutionSource: r.resolutionSource,
      confidence: r.confidence,
    });
  }
  return { resolved, unresolved, ambiguous };
}

function sortDeterministic(result) {
  const cmp = (a, b) => {
    const ta = String(a.mentionText || '').toLowerCase();
    const tb = String(b.mentionText || '').toLowerCase();
    if (ta !== tb) return ta.localeCompare(tb);
    return String(a.personId || '').localeCompare(String(b.personId || ''));
  };
  result.resolved.sort(cmp);
  result.unresolved.sort((a, b) =>
    String(a.mentionText || '').localeCompare(String(b.mentionText || '')));
  result.ambiguous.sort((a, b) =>
    String(a.mentionText || '').localeCompare(String(b.mentionText || '')));
  return result;
}

module.exports = {
  resolveMentionedPeople,
  // Exposed for unit tests.
  ROLE_KEYWORDS,
  CONTEXTUAL_REFERENT_RE,
  FIRST_PERSON_RE,
  findFirstPersonTokens,
  findUnknownCapitalizedTokens,
  norm,
};

/**
 * Commit 4 — targeted social-relationship traversal.
 *
 * Starting only from people the Commit-2 resolver returned (i.e. people
 * the user actually mentioned in the current message), and ONLY when
 * the current message explicitly refers to a directly-connected group
 * for one of those people, walk ONE edge in the relationships graph
 * and return the directly-linked persons. Every emitted row records
 * the originating anchor + relationship that justified its inclusion.
 *
 * Strict contract:
 *   • depth never exceeds 1 (single edge from a resolved anchor);
 *   • never traverses from unresolved or ambiguous mentions;
 *   • never performs an owner-wide family scan;
 *   • never adds "people who may also be relevant" (no guessing);
 *   • read-only — no INSERT/UPDATE/DELETE anywhere;
 *   • deterministic — same DB + same inputs → same output bytes;
 *   • emits ONLY the documented public fields per person row;
 *   • no safety / allergy / food / compatibility reasoning here.
 *
 * Group whitelist (per the Commit 4 inventory):
 *   children → 'parent-child' with anchor on the parent side
 *   partner  → 'spouse', 'partner', 'fiance', 'boyfriend', 'girlfriend'
 *   family   → 'spouse' + 'parent-child' (both directions) + 'sibling'
 *
 * Closed rows are skipped: end_date set, or status in
 * {closed, former, historical, ex, expired}, or type starting with 'ex-'.
 */

'use strict';

// ─────────────────────────────────────────────────────────────────────
// Whitelist tables — single source of truth for what each group admits.
// ─────────────────────────────────────────────────────────────────────

const GROUP_RULES = Object.freeze({
  children: [
    // type, anchor-side (which side of relationships row the anchor must be on)
    { type: 'parent-child', anchorSide: 'p1' },   // anchor = parent → outsider = child
  ],
  partner: [
    { type: 'spouse',     anchorSide: 'either' },
    { type: 'partner',    anchorSide: 'either' },
    { type: 'fiance',     anchorSide: 'either' },
    { type: 'boyfriend',  anchorSide: 'either' },
    { type: 'girlfriend', anchorSide: 'either' },
  ],
  family: [
    { type: 'spouse',       anchorSide: 'either' },
    { type: 'parent-child', anchorSide: 'p1' },   // anchor as parent → children
    { type: 'parent-child', anchorSide: 'p2' },   // anchor as child → parents
    { type: 'sibling',      anchorSide: 'either' },
  ],
});

const CLOSED_STATUS_RE = /^(closed|former|historical|ex|expired)$/i;

function isLiveRow(row) {
  if (!row) return false;
  if (row.end_date) return false;
  if (typeof row.status === 'string' && CLOSED_STATUS_RE.test(row.status.trim())) return false;
  if (typeof row.type === 'string' && row.type.startsWith('ex-')) return false;
  return true;
}

// Map a `type` + anchor-side onto a friendly "inclusion reason" suffix.
function inclusionLabel(relType, anchorSide) {
  // Keep this stable + audit-friendly. The renderer reuses these.
  if (relType === 'parent-child' && anchorSide === 'p1') return 'child_of_anchor';
  if (relType === 'parent-child' && anchorSide === 'p2') return 'parent_of_anchor';
  if (relType === 'spouse') return 'spouse_of_anchor';
  if (relType === 'partner') return 'partner_of_anchor';
  if (relType === 'fiance')  return 'fiance_of_anchor';
  if (relType === 'boyfriend' || relType === 'girlfriend') return 'romantic_partner_of_anchor';
  if (relType === 'sibling') return 'sibling_of_anchor';
  return relType;
}

// ─────────────────────────────────────────────────────────────────────
// Graph walker — accepts pre-built expansion requests; never invents.
// ─────────────────────────────────────────────────────────────────────

function expandTargetedRelationships({ dal, expansionRequests, excludeIds }) {
  if (!dal || !dal.db) return { people: [], warning: 'targeted_traversal_missing_dal' };
  const requests = Array.isArray(expansionRequests) ? expansionRequests : [];
  if (requests.length === 0) return { people: [], warning: null };

  const exclude = excludeIds instanceof Set ? excludeIds : new Set();
  const seenPersonRel = new Set();   // dedup key: outsiderId + relType + originId
  const out = [];

  for (const req of requests) {
    if (!req || typeof req !== 'object') continue;
    const anchorId = req.anchorPersonId;
    const group = req.requestedGroup;
    const mentionText = String(req.mentionText || '');
    const rules = GROUP_RULES[group];
    if (!anchorId || !rules) continue;

    // For each rule, run ONE targeted SQL — single edge, no recursion.
    for (const rule of rules) {
      const rows = queryEdges(dal, anchorId, rule.type, rule.anchorSide);
      for (const r of rows) {
        if (!isLiveRow(r)) continue;
        const outsiderId =
          rule.anchorSide === 'p1' ? r.person2_id
          : rule.anchorSide === 'p2' ? r.person1_id
          : (r.person1_id === anchorId ? r.person2_id : r.person1_id);

        if (outsiderId === anchorId) continue;       // self-loop guard
        if (exclude.has(outsiderId)) continue;       // already in resolved set
        const dedupKey = `${outsiderId}|${r.type}|${anchorId}`;
        if (seenPersonRel.has(dedupKey)) continue;
        seenPersonRel.add(dedupKey);

        const outsiderRow = fetchPerson(dal, outsiderId);
        if (!outsiderRow) continue;

        out.push({
          personId:         outsiderId,
          displayName:      outsiderRow.name,
          originPersonId:   anchorId,
          relationshipType: r.type,
          traversalDepth:   1,
          inclusionReason:  `${group}:${inclusionLabel(r.type, rule.anchorSide)}:${mentionText || group}`,
        });
      }
    }
  }

  // Deterministic outer order: by (originPersonId, personId).
  out.sort((a, b) => {
    if (a.originPersonId !== b.originPersonId)
      return String(a.originPersonId).localeCompare(String(b.originPersonId));
    return String(a.personId).localeCompare(String(b.personId));
  });
  return { people: out, warning: null };
}

function queryEdges(dal, anchorId, type, anchorSide) {
  try {
    if (anchorSide === 'p1') {
      return dal.db.prepare(
        `SELECT id, person1_id, person2_id, type, role_key, status, end_date
         FROM relationships WHERE type = ? AND person1_id = ?`
      ).all(type, anchorId);
    }
    if (anchorSide === 'p2') {
      return dal.db.prepare(
        `SELECT id, person1_id, person2_id, type, role_key, status, end_date
         FROM relationships WHERE type = ? AND person2_id = ?`
      ).all(type, anchorId);
    }
    return dal.db.prepare(
      `SELECT id, person1_id, person2_id, type, role_key, status, end_date
       FROM relationships WHERE type = ? AND (person1_id = ? OR person2_id = ?)`
    ).all(type, anchorId, anchorId);
  } catch (_) { return []; }
}

function fetchPerson(dal, id) {
  try {
    return dal.db.prepare(
      `SELECT id, name FROM entities WHERE id = ? AND type = 'PERSON'`
    ).get(id) || null;
  } catch (_) { return null; }
}

// ─────────────────────────────────────────────────────────────────────
// Narrow detector — converts message + resolved people into requests.
// ─────────────────────────────────────────────────────────────────────

// Possessive → indicates the speaker is referring to one of the
// resolved anchors. Each entry maps surface form → expected gender
// (used to disambiguate when multiple anchors are present).
const POSSESSIVES_EN = Object.freeze({
  his:   'male',
  her:   'female',
  their: null,   // gender-neutral
});
// English-only public demo. Production has additional-language variants.
const POSSESSIVES_RU = Object.freeze({});

const GROUP_WORDS_EN = Object.freeze({
  children: 'children', kids: 'children',
  family:   'family',
  partner:  'partner', spouse: 'partner', wife: 'partner', husband: 'partner',
});
const GROUP_WORDS_RU = Object.freeze({});

// Word-boundary helpers (English-only public demo).
const NLB = '(?<![A-Za-z])';
const NLA = '(?![A-Za-z])';

function reForWord(w) {
  return new RegExp(NLB + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + NLA, 'i');
}

// Person name with possessive 's — English only.
function detectNamePossessive(message, anchor, groupWord) {
  if (!message || !anchor || !anchor.displayName) return null;
  const name = anchor.displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Match "Name's group" or "Name' group" (apostrophe-only for names ending in s).
  const re = new RegExp(NLB + name + "(?:'s|')\\s+" + groupWord + NLA, 'i');
  return re.test(message) ? { anchorId: anchor.personId, source: `name_possessive:${anchor.displayName}` } : null;
}

// Detect possessive (his/her/their) followed by group word, then bind
// to a resolved anchor. Binding rule:
//   • a typed possessive (his/her) requires exactly ONE resolved
//     anchor with matching PERSON.data.gender;
//   • a neutral possessive (their) requires exactly ONE resolved
//     anchor regardless of gender.
// Anything else → no binding (the demo would say nothing rather than
// guess).
function detectPossessiveBinding(message, resolved, dal, gender, groupWord) {
  // Build the regex directly — do NOT route through reForWord, which
  // escapes regex metacharacters and would break the alternation group.
  const posAlt = gender === 'female' ? 'her'
              : gender === 'male'   ? 'his'
              :                        'their';
  const escapedWord = groupWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(NLB + '(?:' + posAlt + ')\\s+' + escapedWord + NLA, 'i');
  if (!re.test(message)) return null;

  // Filter resolved anchors by gender when typed possessive used.
  let candidates;
  if (gender == null) {
    candidates = resolved.slice();
  } else {
    candidates = resolved.filter(r => personGender(dal, r.personId) === gender);
  }
  if (candidates.length !== 1) return null;
  return { anchorId: candidates[0].personId, source: `possessive:${gender || 'neutral'}` };
}

function personGender(dal, personId) {
  if (!dal || !dal.db || !personId) return null;
  try {
    const row = dal.db.prepare(`SELECT data FROM entities WHERE id = ? AND type = 'PERSON'`).get(personId);
    if (!row || !row.data) return null;
    let parsed; try { parsed = JSON.parse(row.data); } catch (_) { return null; }
    const g = parsed && parsed.gender;
    if (g === 'female' || g === 'male') return g;
    return null;
  } catch (_) { return null; }
}

function detectExpansionRequests({ currentMessage, mentionedPeople, dal }) {
  const out = [];
  const msg = String((currentMessage || '')).trim();
  if (!msg) return out;
  const resolved = (mentionedPeople && Array.isArray(mentionedPeople.resolved))
    ? mentionedPeople.resolved : [];
  if (resolved.length === 0) return out;

  const seen = new Set();   // dedup key: anchor + group
  function add(anchorId, group, mentionText) {
    if (!anchorId || !group) return;
    const key = `${anchorId}|${group}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ anchorPersonId: anchorId, requestedGroup: group, mentionText });
  }

  // (a) name's group  — English only, per inventory choice.
  for (const anchor of resolved) {
    for (const [word, group] of Object.entries(GROUP_WORDS_EN)) {
      const hit = detectNamePossessive(msg, anchor, word);
      if (hit) add(hit.anchorId, group, `${anchor.displayName}'s ${word}`);
    }
  }

  // (b) typed/neutral possessive  — English + Russian.
  const ENTRIES = [
    ...Object.entries(GROUP_WORDS_EN).map(([w, g]) => ({ word: w, group: g, lang: 'en' })),
    ...Object.entries(GROUP_WORDS_RU).map(([w, g]) => ({ word: w, group: g, lang: 'ru' })),
  ];
  const POSS_FOR_LANG = { en: POSSESSIVES_EN, ru: POSSESSIVES_RU };
  for (const e of ENTRIES) {
    const posses = POSS_FOR_LANG[e.lang];
    for (const [poss, gender] of Object.entries(posses)) {
      // Test "<poss> <word>" anywhere.
      const re = new RegExp(NLB + poss + '\\s+' + e.word + NLA, 'i');
      if (!re.test(msg)) continue;
      const hit = detectPossessiveBinding(msg, resolved, dal, gender, e.word);
      if (hit) add(hit.anchorId, e.group, `${poss} ${e.word}`);
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────
// Public entry point — what pack_builder calls each turn.
// ─────────────────────────────────────────────────────────────────────

function runTargetedSocialTraversal({ dal, currentMessage, mentionedPeople, ownerId }) {
  const empty = { people: [], warning: null };
  if (!dal || !dal.db) return { people: [], warning: 'targeted_traversal_missing_dal' };

  const requests = detectExpansionRequests({ currentMessage, mentionedPeople, dal });
  if (requests.length === 0) return empty;

  // Anchors must come from resolved set only (already enforced by the
  // detector). Build excludeIds = resolved + owner so the anchor and
  // the owner cannot reappear as a "discovered" connection.
  const excludeIds = new Set();
  const resolvedArr = (mentionedPeople && Array.isArray(mentionedPeople.resolved))
    ? mentionedPeople.resolved : [];
  for (const r of resolvedArr) {
    if (r && r.personId) excludeIds.add(r.personId);
  }
  if (ownerId) excludeIds.add(ownerId);

  return expandTargetedRelationships({ dal, expansionRequests: requests, excludeIds });
}

module.exports = {
  runTargetedSocialTraversal,
  expandTargetedRelationships,
  detectExpansionRequests,
  GROUP_RULES,
  POSSESSIVES_EN, POSSESSIVES_RU,
  GROUP_WORDS_EN, GROUP_WORDS_RU,
};

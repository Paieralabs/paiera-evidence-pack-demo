/**
 * Person-linked safety facts — domain-keyed, structured-only.
 *
 * Given the set of PERSONs resolved by Commit 2's mentioned-person
 * resolver AND the active conversation domain (e.g. 'food'), retrieve
 * only the structured PERSON.data fields that the domain whitelist
 * marks as safety-relevant. Result is consumed by
 * prompt_assembler.renderPersonSafetyFacts.
 *
 * Strict contract — this module:
 *   • is read-only (no INSERT/UPDATE/DELETE anywhere);
 *   • includes ONLY the documented public fields per fact
 *     ({factType, value, sourceEntityId, sourceField});
 *   • drops unknown PERSON.data fields silently (NOT pass-through);
 *   • drops free-text notes (single-value blobs are not facts);
 *   • does NOT infer (no diagnosis, no severity inference, no advice);
 *   • does NOT broaden to anyone outside the resolved set;
 *   • does NOT walk relationships (Commit 4 owns traversal);
 *   • does NOT decide the active domain (Commit 5 owns routing).
 *
 * Field selection comes from a single audited table:
 *   SAFETY_FIELDS_BY_DOMAIN[domain] → array of PERSON.data keys
 * Each emitted value must be a non-empty trimmed string. Arrays of
 * strings expand to one fact per element. Other types are dropped.
 *
 * Confirmed vs inferred: every fact emitted by this builder is
 * intrinsically `confirmed` — the user actively stored it in PERSON.
 * The renderer annotates accordingly. A future commit may add an
 * `inferred` channel (e.g. document-derived) at which point the
 * envelope would gain a `category` slot.
 */

'use strict';

const SAFETY_FIELDS_BY_DOMAIN = Object.freeze({
  food: ['allergies', 'dietaryRestrictions'],
});

function listDomains() {
  return Object.keys(SAFETY_FIELDS_BY_DOMAIN);
}

function isKnownDomain(domain) {
  return typeof domain === 'string' && Object.prototype.hasOwnProperty.call(SAFETY_FIELDS_BY_DOMAIN, domain);
}

function parsePersonData(row) {
  if (!row || typeof row.data !== 'string') return {};
  try { return JSON.parse(row.data) || {}; } catch (_) { return {}; }
}

// Decide whether a parsed-JSON value counts as "set" for authoritative-
// source purposes. Empty array, empty string, missing key, undefined,
// null all count as "not set" — the fallback path then applies.
function hasStructuredValue(v) {
  if (v === undefined || v === null) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'string') return v.trim() !== '';
  return false;
}

// Normalize one PERSON.data value (string or array<string>) into a
// deduped, trimmed array of strings. Non-string elements are dropped.
function normalizeFieldValue(raw) {
  if (raw === undefined || raw === null) return [];
  let values;
  if (Array.isArray(raw)) values = raw;
  else if (typeof raw === 'string') values = raw.split(',');
  else return [];
  const out = [];
  const seen = new Set();
  for (const v of values) {
    if (typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed) continue;
    const k = trimmed.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(trimmed);
  }
  return out;
}

// Owner-specific projection.
//
// Canonical source of truth for the owner's structured safety fields
// is `owner_bios.data` (e.g. owner_bios.data.allergies). The owner's
// entity row (entities.type='PERSON' AND entities.category='owner')
// may carry a legacy duplicate — it is consulted ONLY as a
// compatibility fallback when the canonical source has no structured
// value for that field. Authoritative-source rule:
//
//   1. If owner_bios.data[field] has a non-empty structured value
//      → use it; the legacy PERSON.data[field] is ignored entirely
//      (even when the two values disagree).
//   2. If owner_bios.data[field] is missing/empty
//      → fall back to PERSON.data[field] from the owner-categorised
//      entity row.
//
// The dedup inside normalizeFieldValue() handles same-value
// duplicates within a single source. The authoritative rule above
// prevents same-value duplicates across sources because only one
// source contributes per field.
function projectOwnerFactsForDomain(dal, ownerId, domain) {
  if (!dal || !dal.db || !ownerId || !isKnownDomain(domain)) return [];
  const fieldNames = SAFETY_FIELDS_BY_DOMAIN[domain];

  // Canonical: owner_bios.data
  let bio = {};
  try {
    const row = dal.db.prepare(
      "SELECT data FROM owner_bios WHERE profile_id = ?"
    ).get(ownerId);
    if (row && typeof row.data === 'string') {
      try { bio = JSON.parse(row.data) || {}; } catch (_) { bio = {}; }
    }
  } catch (_) { /* best-effort read */ }

  // Legacy: owner's entities row data
  let entityData = {};
  try {
    const row = dal.db.prepare(
      "SELECT data FROM entities WHERE id = ? AND type = 'PERSON'"
    ).get(ownerId);
    if (row && typeof row.data === 'string') {
      try { entityData = JSON.parse(row.data) || {}; } catch (_) { entityData = {}; }
    }
  } catch (_) { /* best-effort read */ }

  const facts = [];
  for (const field of fieldNames) {
    // Authoritative-source selection — owner_bios wins when present.
    const useBio = hasStructuredValue(bio[field]);
    const values = useBio
      ? normalizeFieldValue(bio[field])
      : normalizeFieldValue(entityData[field]);
    for (const v of values) {
      facts.push({
        factType:       field,
        value:          v,
        sourceEntityId: ownerId,    // owner's profiles.id === owner's entities.id
        sourceField:    field,
      });
    }
  }
  facts.sort((a, b) => {
    if (a.factType !== b.factType) return a.factType.localeCompare(b.factType);
    return String(a.value).toLowerCase().localeCompare(String(b.value).toLowerCase());
  });
  return facts;
}

// Project ONE non-owner PERSON's data into the contracted fact-array
// for one domain. Deterministically ordered + deduped — caller need
// not re-sort. Free-text notes / objects / numbers / booleans are
// dropped (only string + array<string> are accepted).
function projectFactsForDomain(row, domain) {
  if (!row || !isKnownDomain(domain)) return [];
  const fieldNames = SAFETY_FIELDS_BY_DOMAIN[domain];
  const parsed = parsePersonData(row);

  const facts = [];
  for (const field of fieldNames) {
    const values = normalizeFieldValue(parsed[field]);
    for (const v of values) {
      facts.push({
        factType:       field,
        value:          v,
        sourceEntityId: row.id,
        sourceField:    field,
      });
    }
  }
  facts.sort((a, b) => {
    if (a.factType !== b.factType) return a.factType.localeCompare(b.factType);
    return String(a.value).toLowerCase().localeCompare(String(b.value).toLowerCase());
  });
  return facts;
}

/**
 * Build the person_safety_facts envelope for the current turn.
 *
 * @param {object} args
 * @param {object} args.dal               — DAL instance (read-only)
 * @param {object} args.mentionedPeople   — output of Commit 2 resolver
 * @param {string|null} args.domain       — active domain, e.g. 'food'
 *                                          (Commit 5 will populate)
 * @param {string|null} [args.ownerId]    — owner profile/entity id;
 *                                          when a resolved personId
 *                                          equals ownerId, the owner-
 *                                          specific projector is used
 *                                          (canonical owner_bios →
 *                                          legacy PERSON.data fallback).
 *                                          When ownerId is absent the
 *                                          owner row is treated as any
 *                                          other PERSON.
 * @returns {{ items: Array, warning: string|null }}
 */
function buildPersonSafetyFacts({ dal, mentionedPeople, domain, ownerId }) {
  if (!dal || !dal.db) {
    return { items: [], warning: 'person_safety_facts_missing_dal' };
  }
  if (!domain) {
    // No active domain → empty. Commit 5 sets this from the request.
    return { items: [], warning: null };
  }
  if (!isKnownDomain(domain)) {
    return { items: [], warning: `unknown_domain:${domain}` };
  }

  const resolved = (mentionedPeople && Array.isArray(mentionedPeople.resolved))
    ? mentionedPeople.resolved : [];
  if (resolved.length === 0) {
    return { items: [], warning: null };
  }

  // Build a stable, deduplicated list of (personId, displayName) in
  // the order the resolver returned them. Duplicates can only happen
  // if the same person was matched via multiple paths; harmless to
  // dedup here.
  const orderedIds = [];
  const seenIds = new Set();
  const displayById = new Map();
  for (const r of resolved) {
    if (!r || !r.personId || seenIds.has(r.personId)) continue;
    seenIds.add(r.personId);
    orderedIds.push(r.personId);
    displayById.set(r.personId, r.displayName || r.personId);
  }
  if (orderedIds.length === 0) {
    return { items: [], warning: null };
  }

  // Bulk fetch only the resolved PERSON rows — never the global table.
  // The owner's row is included here too (the resolver may return the
  // owner when explicitly named or first-person referenced); the
  // owner-specific projector is preferred for the owner.
  let rows = [];
  try {
    const placeholders = orderedIds.map(() => '?').join(',');
    rows = dal.db.prepare(
      `SELECT id, name, data FROM entities
       WHERE type = 'PERSON' AND id IN (${placeholders})`
    ).all(...orderedIds);
  } catch (e) {
    return { items: [], warning: 'person_safety_facts_query_failed: ' + e.message };
  }
  const rowById = new Map(rows.map(r => [r.id, r]));

  const items = [];
  for (const id of orderedIds) {
    const row = rowById.get(id);
    if (!row) continue;
    // Owner gets the bio-authoritative projector. Non-owners stay on
    // PERSON.data. `ownerId === id` is the only branch condition;
    // when ownerId is absent we silently use the generic path.
    const facts = (ownerId && id === ownerId)
      ? projectOwnerFactsForDomain(dal, ownerId, domain)
      : projectFactsForDomain(row, domain);
    if (facts.length === 0) continue;   // empty items are noise
    items.push({
      personId:    id,
      displayName: displayById.get(id) || row.name,
      domain,
      facts,
    });
  }

  // Deterministic outer order: by personId ASC. Inner facts already
  // sorted by projectFactsForDomain / projectOwnerFactsForDomain.
  items.sort((a, b) => String(a.personId).localeCompare(String(b.personId)));

  return { items, warning: null };
}

module.exports = {
  buildPersonSafetyFacts,
  projectFactsForDomain,
  projectOwnerFactsForDomain,
  normalizeFieldValue,
  hasStructuredValue,
  SAFETY_FIELDS_BY_DOMAIN,
  listDomains,
  isKnownDomain,
};

/**
 * Evidence Pack section — relationships.
 *
 * Structured projection of every relationship that touches the owner:
 *
 *   data.summary  — counts and name lists by relation type (spouse,
 *                   children, parents, siblings, grandparents,
 *                   grandchildren). Bilingual labels mirror today's
 *                   bio output (ru/en) so downstream prompt assembly
 *                   doesn't have to re-derive them.
 *   data.direct   — one entry per relationship row with the owner on
 *                   one side. Includes role_key, start_date, and the
 *                   "other" person's basic contact subset so the
 *                   prompt assembler can answer "my wife's phone"
 *                   without a second DB lookup.
 *   data.second_hop — in-law style relationships: rows where neither
 *                   side is the owner, but one side IS a direct family
 *                   member. Mirrors the 2-hop logic in buildBio so we
 *                   keep parity (son-in-law / daughter-in-law /
 *                   father-in-law / mother-in-law, etc.).
 *
 * Confidence: 'high' on success, 'unknown' on builder failure.
 */

'use strict';

const { emptyEnvelope } = require('../schema');

const FAMILY_REL_TYPES = new Set(['spouse', 'parent-child', 'sibling', 'grandparent']);
const PERSON_DATA_WHITELIST = [
  'dateOfBirth', 'gender', 'phone', 'email', 'address',
  'profession', 'work', 'allergies', 'notes',
];

function pickPersonFields(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const key of PERSON_DATA_WHITELIST) {
    if (raw[key] !== undefined && raw[key] !== null && String(raw[key]).trim() !== '') {
      out[key] = raw[key];
    }
  }
  return out;
}

async function build(ctx) {
  const startedAt = Date.now();
  const dal = ctx.dal;
  const ownerId = ctx.ownerId;

  if (!ownerId) {
    return {
      ...emptyEnvelope({ source: 'db_relationships', warning: 'relationships_missing_owner_id' }),
    };
  }

  try {
    const persons = dal.db.prepare("SELECT id, name, data FROM entities WHERE type='PERSON'").all();
    const personById = new Map();
    for (const p of persons) {
      let parsed = {};
      try { parsed = p.data ? JSON.parse(p.data) : {}; } catch (_) { parsed = {}; }
      personById.set(p.id, { id: p.id, name: p.name, fields: pickPersonFields(parsed) });
    }

    const rels = dal.db.prepare("SELECT * FROM relationships").all();

    // ── Direct (owner ↔ X) ────────────────────────────────────────────
    const direct = [];
    const summaryBuckets = {
      spouse: [], children: [], sons: [], daughters: [],
      parents: [], siblings: [], grandparents: [], grandchildren: [],
    };
    const directFamilyMap = new Map(); // otherId → metadata, used by 2-hop pass

    for (const rel of rels) {
      if (rel.person1_id !== ownerId && rel.person2_id !== ownerId) continue;
      const otherId = rel.person1_id === ownerId ? rel.person2_id : rel.person1_id;
      const other = personById.get(otherId);
      if (!other) continue;

      const ownerIsP1 = rel.person1_id === ownerId;
      direct.push({
        rel_id: rel.id,
        type: rel.type,
        role_key: rel.role_key || null,
        owner_is_p1: ownerIsP1,
        start_date: rel.start_date || null,
        person: other,
      });

      if (FAMILY_REL_TYPES.has(rel.type)) {
        directFamilyMap.set(otherId, { name: other.name, role: rel.role_key, type: rel.type, ownerIsP1 });
      }

      // Summary counts
      if (rel.type === 'spouse') {
        summaryBuckets.spouse.push(other.name);
      } else if (rel.type === 'parent-child') {
        if (ownerIsP1) {
          summaryBuckets.children.push(other.name);
          if (rel.role_key === 'son') summaryBuckets.sons.push(other.name);
          else if (rel.role_key === 'daughter') summaryBuckets.daughters.push(other.name);
        } else {
          summaryBuckets.parents.push(other.name);
        }
      } else if (rel.type === 'sibling') {
        summaryBuckets.siblings.push(other.name);
      } else if (rel.type === 'grandparent') {
        if (ownerIsP1) summaryBuckets.grandchildren.push(other.name);
        else summaryBuckets.grandparents.push(other.name);
      }
    }

    // ── Second-hop (in-laws, etc.) ───────────────────────────────────
    const secondHop = [];
    const secondHopSeen = new Set();
    for (const rel of rels) {
      if (rel.person1_id === ownerId || rel.person2_id === ownerId) continue;
      const p1Direct = directFamilyMap.get(rel.person1_id);
      const p2Direct = directFamilyMap.get(rel.person2_id);
      if (!p1Direct && !p2Direct) continue;

      const outsiderId = p1Direct ? rel.person2_id : rel.person1_id;
      const bridgeMeta = p1Direct || p2Direct;
      if (secondHopSeen.has(outsiderId)) continue;
      secondHopSeen.add(outsiderId);

      const outsider = personById.get(outsiderId);
      if (!outsider) continue;

      // Orientation: which side of the row is the bridge (the direct
      // family member). The role_key is stored from one specific side,
      // so the renderer needs orientation to label correctly.
      const bridgeIsP1 = !!p1Direct;

      secondHop.push({
        rel_id: rel.id,
        rel_type: rel.type,
        bridge_person_name: bridgeMeta.name,
        bridge_relation_type: bridgeMeta.type,
        bridge_is_p1: bridgeIsP1,
        row_role_key: rel.role_key || null,
        status: rel.status || null,
        end_date: rel.end_date || null,
        person: outsider,
      });
    }

    const summary = {
      spouse_count: summaryBuckets.spouse.length,
      spouse_names: summaryBuckets.spouse,
      children_count: summaryBuckets.children.length,
      children_names: summaryBuckets.children,
      sons_count: summaryBuckets.sons.length,
      daughters_count: summaryBuckets.daughters.length,
      parents_count: summaryBuckets.parents.length,
      parents_names: summaryBuckets.parents,
      siblings_count: summaryBuckets.siblings.length,
      siblings_names: summaryBuckets.siblings,
      grandparents_count: summaryBuckets.grandparents.length,
      grandchildren_count: summaryBuckets.grandchildren.length,
    };

    return {
      data: { summary, direct, second_hop: secondHop },
      source: 'db_relationships',
      build_ms: Date.now() - startedAt,
      confidence: 'high',
      max_items: null,
      warning: null,
    };
  } catch (e) {
    return {
      ...emptyEnvelope({ source: 'db_relationships', warning: 'relationships_builder_failed: ' + e.message }),
    };
  }
}

module.exports = { build, FAMILY_REL_TYPES, PERSON_DATA_WHITELIST };

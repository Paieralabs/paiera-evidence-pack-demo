/**
 * Evidence Pack section — property_context.
 *
 * Structured projection of PROPERTY + SERVICE entities. Fact-only:
 * no valuation, no maintenance recommendations, no project-management
 * interpretation. Free-text notes are passed through trimmed; the
 * builder never paraphrases.
 *
 * Sub-collections:
 *   • properties — every PROPERTY entity grouped by category
 *                 (auto / real_estate / moto / velo / water / air / tech / special).
 *                 Each entry has: id, name, category, plus a whitelisted
 *                 field set per category type (brand/model/year/etc.
 *                 for vehicles; address/area/rooms for real estate).
 *                 Notes trimmed.
 *   • services    — every SERVICE entity (repair / professional / auto
 *                 service / delivery / other) with contact + next-visit
 *                 metadata. Property and services kept side-by-side
 *                 (matches the bio folding plan).
 *
 * Limits:
 *   • MAX_PER_SUBCOLLECTION across each top-level bucket.
 *   • Per-entity char trim on notes/free-text fields.
 *
 * Confidence: 'high' on a clean DB read regardless of population.
 *
 * Anti-dump guarantee: builder does NOT pull every entity's full data
 * blob — only whitelisted fields per category. Unknown categories'
 * entities still appear, but with only `{id, name, category}` so they
 * don't accidentally dump construction-memory chatter.
 */

'use strict';

const { emptyEnvelope } = require('../schema');

const MAX_PER_SUBCOLLECTION = 100;
const MAX_NOTE_CHARS = 400;

const PROPERTY_FIELDS = {
  auto: [
    'brand', 'model', 'year', 'color', 'regNumber', 'fuelType', 'mileage',
    'VIN', 'engineVolume', 'purchaseDate', 'purchasePrice',
    'inspectionExpires', 'warrantyExpires',
    'insurance1Expires', 'insurance2Expires', 'insuranceExpires',
    'notes',
  ],
  real_estate: [
    'address', 'area', 'rooms', 'purchaseDate', 'purchasePrice',
    'warrantyExpires', 'insuranceExpires', 'notes',
  ],
  moto: [
    'brand', 'model', 'year', 'regNumber', 'mileage',
    'inspectionExpires', 'insuranceExpires', 'notes',
  ],
  velo:    ['brand', 'model', 'year', 'color', 'frameSize', 'notes'],
  water:   ['brand', 'model', 'year', 'regNumber', 'engineVolume', 'notes'],
  air:     ['brand', 'model', 'year', 'regNumber', 'engineVolume', 'notes'],
  tech:    ['brand', 'model', 'year', 'serialNumber', 'warrantyExpires', 'purchaseDate', 'notes'],
  special: ['brand', 'model', 'year', 'regNumber', 'notes'],
};

const SERVICE_FIELDS = [
  'name', 'category', 'serviceType',
  'master', 'contactPerson', 'phone', 'address',
  'workingHours', 'nextVisit', 'nextVisitTime', 'lastVisit',
  'price', 'specialty', 'rating', 'recommendation', 'notes',
];

function trimNote(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t) return null;
  if (t.length <= MAX_NOTE_CHARS) return t;
  return t.slice(0, MAX_NOTE_CHARS - 1) + '…';
}

function project(allowList, parsed) {
  const out = {};
  for (const key of allowList) {
    const v = parsed && parsed[key];
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) continue;
    if (key === 'notes' || key === 'recommendation') {
      const trimmed = trimNote(String(v));
      if (trimmed) out[key] = trimmed;
    } else {
      out[key] = v;
    }
  }
  return out;
}

async function build(ctx) {
  const startedAt = Date.now();
  const dal = ctx.dal;

  try {
    const propRows = dal.db.prepare(`
      SELECT id, name, category, data
      FROM entities
      WHERE type = 'PROPERTY'
      ORDER BY category COLLATE NOCASE ASC, name COLLATE NOCASE ASC
      LIMIT ?
    `).all(MAX_PER_SUBCOLLECTION * 8);

    let serviceRows = [];
    try {
      serviceRows = dal.db.prepare(`
        SELECT id, name, category, data
        FROM entities
        WHERE type = 'SERVICE'
        ORDER BY name COLLATE NOCASE ASC
        LIMIT ?
      `).all(MAX_PER_SUBCOLLECTION);
    } catch (_) {
      // Non-critical — properties still build.
    }

    const properties = [];
    let parseFailures = 0;
    let unknownCategories = 0;

    for (const r of propRows) {
      if (properties.length >= MAX_PER_SUBCOLLECTION) break;
      let parsed = {};
      try { parsed = r.data ? JSON.parse(r.data) : {}; } catch (_) { parseFailures++; }
      const allow = PROPERTY_FIELDS[r.category];
      if (!allow) {
        // Unknown PROPERTY category — keep minimal projection (no field
        // dump) so we don't leak free-form data shape.
        unknownCategories++;
        properties.push({ id: r.id, name: r.name, category: r.category || null });
        continue;
      }
      properties.push({
        id: r.id,
        name: r.name,
        category: r.category,
        ...project(allow, parsed),
      });
    }

    const services = [];
    for (const r of serviceRows) {
      if (services.length >= MAX_PER_SUBCOLLECTION) break;
      let parsed = {};
      try { parsed = r.data ? JSON.parse(r.data) : {}; } catch (_) { parseFailures++; }
      services.push({
        id: r.id,
        category: r.category || null,
        ...project(SERVICE_FIELDS, { name: r.name, ...parsed }),
      });
    }

    const warnings = [];
    if (parseFailures > 0) warnings.push(`property_data_parse_failed=${parseFailures}`);
    if (unknownCategories > 0) warnings.push(`unknown_property_categories=${unknownCategories}`);

    return {
      data: {
        properties,
        services,
      },
      source: 'db_entities',
      build_ms: Date.now() - startedAt,
      confidence: 'high',
      max_items: MAX_PER_SUBCOLLECTION,
      warning: warnings.length > 0 ? warnings.join('; ') : null,
    };
  } catch (e) {
    return {
      ...emptyEnvelope({ source: 'db_entities', warning: 'property_context_builder_failed: ' + e.message }),
    };
  }
}

module.exports = {
  build,
  MAX_PER_SUBCOLLECTION,
  MAX_NOTE_CHARS,
  PROPERTY_FIELDS,
  SERVICE_FIELDS,
};

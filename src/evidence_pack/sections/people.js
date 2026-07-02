/**
 * Evidence Pack section — people.
 *
 * All PERSON entities except the owner row itself. Each person is
 * returned with their parsed `data` JSON so downstream relationship
 * resolution / chat answering can address fields directly (phone,
 * dateOfBirth, profession, etc.) instead of re-parsing strings.
 *
 * Fail-safe: bad JSON on a single row → that row marked with
 * `data_parse_failed`, others still emit. Whole-builder failure →
 * empty envelope with warning.
 */

'use strict';

const { emptyEnvelope } = require('../schema');

const MAX_PEOPLE = 200;

async function build(ctx) {
  const startedAt = Date.now();
  const dal = ctx.dal;

  try {
    const rows = dal.db.prepare(`
      SELECT id, name, category, data
      FROM entities
      WHERE type = 'PERSON' AND (category IS NULL OR category != 'owner')
      ORDER BY name COLLATE NOCASE ASC
      LIMIT ?
    `).all(MAX_PEOPLE);

    const people = [];
    let parseFailures = 0;
    for (const r of rows) {
      let parsed = {};
      try {
        parsed = r.data ? JSON.parse(r.data) : {};
      } catch (_) {
        parseFailures++;
        people.push({ id: r.id, name: r.name, category: r.category, data: null, _warning: 'data_parse_failed' });
        continue;
      }
      people.push({
        id: r.id,
        name: r.name,
        category: r.category || null,
        data: parsed,
      });
    }

    const warning = parseFailures > 0
      ? `people_data_parse_failed_count=${parseFailures}`
      : null;

    return {
      data: people,
      source: 'db_entities',
      build_ms: Date.now() - startedAt,
      confidence: 'high',
      max_items: MAX_PEOPLE,
      warning,
    };
  } catch (e) {
    return {
      ...emptyEnvelope({ source: 'db_entities', warning: 'people_builder_failed: ' + e.message }),
    };
  }
}

module.exports = { build, MAX_PEOPLE };

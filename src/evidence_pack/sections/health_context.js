/**
 * Evidence Pack section — health_context.
 *
 * Structured projection of HEALTH entities + linked reminders. SAFETY:
 * the builder collects facts ONLY. It does NOT generate diagnoses,
 * dosage advice, treatment suggestions, risk conclusions, or any
 * medical interpretation. Free-text fields are passed through trimmed
 * to MAX_NOTE_CHARS — never rewritten or summarized.
 *
 * Sub-collections (mirror HEALTH categories in the entities table):
 *   • medications        — name, dosage, frequency, prescribed_by, etc.
 *   • doctors            — name, specialty, clinic, contact, next/last visit
 *   • tests              — name, date, result (passed through), clinic
 *   • manipulations      — procedure name, scheduled date, type, doctor
 *   • insurance          — provider, policy number, validity window
 *   • medication_reminders — reminders whose title looks medication-related
 *
 * Fields per entity are whitelisted — anything outside the whitelist
 * is dropped. Long free-text fields (notes, result) get trimmed.
 *
 * Confidence:
 *   • Section confidence = 'high' on a clean DB read regardless of how
 *     many entities exist (zero is a confident state).
 *   • Per-entity confidence is not surfaced — entries are facts, not
 *     interpretations.
 */

'use strict';

const { emptyEnvelope } = require('../schema');

const MAX_PER_SUBCOLLECTION = 100;
const MAX_NOTE_CHARS = 500;

const FIELD_WHITELIST = {
  medications: [
    'name', 'dosage', 'dosageTablets', 'dosageInjection', 'dosageType',
    'frequency', 'time1', 'medicationTimes', 'prescribedBy', 'courseUntil', 'notes',
  ],
  doctors: [
    'name', 'specialty', 'clinic', 'address', 'phone',
    'nextVisit', 'nextVisitTime', 'lastVisit', 'notes',
  ],
  tests: [
    'name', 'testType', 'date', 'time', 'result', 'clinic', 'notes',
  ],
  manipulations: [
    'name', 'scheduledDate', 'scheduledDateTime', 'manipulationType',
    'doctor', 'clinic', 'notes',
  ],
  insurance: [
    'name', 'insuranceType', 'company', 'provider', 'policyNumber',
    'cost', 'costPeriodCount', 'startDate', 'endDate', 'expires', 'coverage', 'notes',
  ],
};

const MED_REMINDER_RE = /(medicat|pill|tablet|dose|drops|injection)/i;

function trimNote(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t) return null;
  if (t.length <= MAX_NOTE_CHARS) return t;
  return t.slice(0, MAX_NOTE_CHARS - 1) + '…';
}

function projectEntity(category, name, parsed) {
  const allow = FIELD_WHITELIST[category] || [];
  const out = { name };
  for (const key of allow) {
    const v = parsed && parsed[key];
    if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) continue;
    if (key === 'notes' || key === 'result' || key === 'coverage') {
      const trimmed = trimNote(String(v));
      if (trimmed) out[key] = trimmed;
    } else if (Array.isArray(v)) {
      out[key] = v.slice(0, 20);
    } else {
      out[key] = v;
    }
  }
  return out;
}

async function build(ctx) {
  const startedAt = Date.now();
  const dal = ctx.dal;
  const ownerId = ctx.ownerId;

  try {
    const rows = dal.db.prepare(`
      SELECT id, name, category, data
      FROM entities
      WHERE type = 'HEALTH'
      ORDER BY name COLLATE NOCASE ASC
      LIMIT ?
    `).all(MAX_PER_SUBCOLLECTION * 5); // 5 categories × cap

    const sub = {
      medications: [],
      doctors: [],
      tests: [],
      manipulations: [],
      insurance: [],
    };
    const seenByCategory = new Map(); // dedup by (category, name lowercased)
    let parseFailures = 0;
    let droppedDuplicates = 0;

    for (const r of rows) {
      const cat = r.category;
      if (!sub[cat]) continue;
      if (sub[cat].length >= MAX_PER_SUBCOLLECTION) continue;

      let parsed = {};
      try { parsed = r.data ? JSON.parse(r.data) : {}; } catch (_) { parseFailures++; }

      const dedupKey = `${cat}|${String(r.name || '').toLowerCase().trim()}`;
      if (!seenByCategory.has(cat)) seenByCategory.set(cat, new Set());
      if (seenByCategory.get(cat).has(dedupKey)) { droppedDuplicates++; continue; }
      seenByCategory.get(cat).add(dedupKey);

      sub[cat].push({ id: r.id, ...projectEntity(cat, r.name, parsed) });
    }

    // Medication-related reminders (don't duplicate with the reminders
    // section — provide a typed view here for prompt assembler).
    let medReminders = [];
    if (ownerId) {
      try {
        const remRows = dal.db.prepare(`
          SELECT id, title, trigger_at, completed
          FROM reminders
          WHERE profile_id = ?
          ORDER BY trigger_at ASC
          LIMIT 100
        `).all(ownerId);
        medReminders = remRows
          .filter(r => MED_REMINDER_RE.test(r.title || ''))
          .slice(0, MAX_PER_SUBCOLLECTION)
          .map(r => ({
            id: r.id,
            title: r.title,
            trigger_at: r.trigger_at,
            completed: !!r.completed,
          }));
      } catch (e) {
        // Non-critical; the rest of the section is still useful.
      }
    }

    const warnings = [];
    if (parseFailures > 0) warnings.push(`health_data_parse_failed=${parseFailures}`);
    if (droppedDuplicates > 0) warnings.push(`dropped_duplicates=${droppedDuplicates}`);

    return {
      data: {
        ...sub,
        medication_reminders: medReminders,
      },
      source: 'db_entities',
      build_ms: Date.now() - startedAt,
      confidence: 'high',
      max_items: MAX_PER_SUBCOLLECTION,
      warning: warnings.length > 0 ? warnings.join('; ') : null,
    };
  } catch (e) {
    return {
      ...emptyEnvelope({ source: 'db_entities', warning: 'health_context_builder_failed: ' + e.message }),
    };
  }
}

module.exports = {
  build,
  MAX_PER_SUBCOLLECTION,
  MAX_NOTE_CHARS,
  FIELD_WHITELIST,
};

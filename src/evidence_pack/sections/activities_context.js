/**
 * Evidence Pack section — activities_context.
 *
 * Structured projection of activity-domain entities. Fact-only:
 * no coaching tips, no fitness recommendations, no project-management
 * advice. Free-text notes trimmed; no paraphrasing.
 *
 * Sub-collections:
 *   • activities — ACTIVITY entities (sport / creative / learning /
 *                  spiritual / leisure). Includes per-category whitelist
 *                  fields (sport type, instructor, level, etc.).
 *   • animals    — ANIMAL entities (PET data — feedingSchedule,
 *                  chronicConditions). Care routines live here, not in
 *                  calendar_context, even though daily-feeding calendar
 *                  events do appear under calendar_context.habits.
 *   • projects   — PROJECT entities EXCEPT category='documents' (those
 *                  belong to uploaded_files; including them here would
 *                  duplicate file metadata across two sections).
 *
 * Cross-section duplication policy:
 *   • This builder does NOT duplicate calendar_context.habits. If the
 *     prompt assembler wants to surface "user runs daily at 09:00", it
 *     pulls it from calendar_context.habits, not from here. Activities
 *     here describe the META (sport type, instructor, level, goal),
 *     not the schedule.
 *   • Animals here describe the META (species, breed, allergies,
 *     chronic conditions, feedingSchedule as a structured list),
 *     while the actual daily feedings appear as calendar events.
 *
 * Confidence: 'high' on a clean read regardless of population.
 */

'use strict';

const { emptyEnvelope } = require('../schema');

const MAX_PER_SUBCOLLECTION = 100;
const MAX_NOTE_CHARS = 400;

const ACTIVITY_FIELDS = [
  'category', 'sportType', 'creativeType', 'learningType', 'leisureType',
  // Note: scheduleRepeat / scheduleFrequency / scheduleTime / scheduleWeekdays
  // intentionally INCLUDED — they describe the ACTIVITY (a routine fact),
  // not a one-off calendar event. calendar_context.habits is derived from
  // calendar_events; the same routine may legitimately appear in both.
  'scheduleRepeat', 'scheduleFrequency', 'scheduleTime', 'scheduleWeekdays', 'scheduleSingleDate',
  'location', 'address', 'instructor', 'level', 'goal',
  'cost', 'phone', 'notes',
];

const ANIMAL_FIELDS = [
  'species', 'breed', 'gender', 'dateOfBirth', 'habitat',
  'feedingSchedule', 'chronicConditions', 'allergies', 'passport',
  'notes',
];

const PROJECT_FIELDS = [
  'category', 'projectType', 'status', 'priority',
  'deadline', 'team', 'budget', 'notes',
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
    if (key === 'notes' || key === 'goal') {
      const trimmed = trimNote(String(v));
      if (trimmed) out[key] = trimmed;
    } else if (Array.isArray(v)) {
      // feedingSchedule / chronicConditions / etc. — keep as array,
      // cap length defensively.
      out[key] = v.slice(0, 50);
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
    const activityRows = dal.db.prepare(`
      SELECT id, name, category, data
      FROM entities
      WHERE type = 'ACTIVITY'
      ORDER BY name COLLATE NOCASE ASC
      LIMIT ?
    `).all(MAX_PER_SUBCOLLECTION);

    let animalRows = [];
    try {
      animalRows = dal.db.prepare(`
        SELECT id, name, category, data
        FROM entities
        WHERE type = 'ANIMAL'
        ORDER BY name COLLATE NOCASE ASC
        LIMIT ?
      `).all(MAX_PER_SUBCOLLECTION);
    } catch (_) { /* non-critical */ }

    let projectRows = [];
    try {
      projectRows = dal.db.prepare(`
        SELECT id, name, category, data
        FROM entities
        WHERE type = 'PROJECT'
          AND (category IS NULL OR category != 'documents')
        ORDER BY name COLLATE NOCASE ASC
        LIMIT ?
      `).all(MAX_PER_SUBCOLLECTION);
    } catch (_) { /* non-critical */ }

    const activities = [];
    const animals = [];
    const projects = [];
    let parseFailures = 0;

    for (const r of activityRows) {
      if (activities.length >= MAX_PER_SUBCOLLECTION) break;
      let parsed = {};
      try { parsed = r.data ? JSON.parse(r.data) : {}; } catch (_) { parseFailures++; }
      activities.push({
        id: r.id,
        name: r.name,
        category: r.category || null,
        ...project(ACTIVITY_FIELDS, parsed),
      });
    }

    for (const r of animalRows) {
      if (animals.length >= MAX_PER_SUBCOLLECTION) break;
      let parsed = {};
      try { parsed = r.data ? JSON.parse(r.data) : {}; } catch (_) { parseFailures++; }
      animals.push({
        id: r.id,
        name: r.name,
        ...project(ANIMAL_FIELDS, parsed),
      });
    }

    for (const r of projectRows) {
      if (projects.length >= MAX_PER_SUBCOLLECTION) break;
      let parsed = {};
      try { parsed = r.data ? JSON.parse(r.data) : {}; } catch (_) { parseFailures++; }
      projects.push({
        id: r.id,
        name: r.name,
        ...project(PROJECT_FIELDS, parsed),
      });
    }

    const warnings = [];
    if (parseFailures > 0) warnings.push(`activities_data_parse_failed=${parseFailures}`);

    return {
      data: {
        activities,
        animals,
        projects,
      },
      source: 'db_entities',
      build_ms: Date.now() - startedAt,
      confidence: 'high',
      max_items: MAX_PER_SUBCOLLECTION,
      warning: warnings.length > 0 ? warnings.join('; ') : null,
    };
  } catch (e) {
    return {
      ...emptyEnvelope({ source: 'db_entities', warning: 'activities_context_builder_failed: ' + e.message }),
    };
  }
}

module.exports = {
  build,
  MAX_PER_SUBCOLLECTION,
  MAX_NOTE_CHARS,
  ACTIVITY_FIELDS,
  ANIMAL_FIELDS,
  PROJECT_FIELDS,
};

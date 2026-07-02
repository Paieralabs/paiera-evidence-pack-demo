/**
 * Evidence Pack section — calendar_context.
 *
 * Structured projection of every calendar / timeline signal the LLM
 * currently sees in buildBio:
 *
 *   data.today          — today's calendar_events (full list, hourly
 *                         ordering, includes routines).
 *   data.habits         — daily-recurring events grouped (occurs ≥5
 *                         times in next 7 days). Mirrors the legacy
 *                         "owner habits" block. Prompt assembler decides
 *                         whether / when to expose them — typically
 *                         "only on direct planning questions".
 *   data.upcoming_7d    — non-routine events 1-7 days ahead.
 *   data.birthdays_30d  — PERSON + ANIMAL birthdays in the next 30 days.
 *   data.expirations_30d — expiring docs / insurance / inspections /
 *                          warranties across PROPERTY / HEALTH / SERVICE
 *                          entities, 30-day horizon.
 *
 * One sibling sub-builder fails → that sub-collection is empty and a
 * warning is set, but the rest of the section keeps working.
 */

'use strict';

const { emptyEnvelope } = require('../schema');

const ROUTINE_THRESHOLD = 5; // ≥5 occurrences in 7 days = habit, not "upcoming"
const HORIZON_DAYS = 30;

const EXPIRATION_FIELDS = {
  inspectionExpires: 'inspection',
  techInspectionEnd: 'inspection',
  insurance1Expires: 'insurance',
  insurance2Expires: 'insurance',
  insuranceExpires:  'insurance',
  warrantyExpires:   'warranty',
  expires:           'valid until',
};

function ymdFromMidnightUtc(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function isJunk(text) {
  // Lightweight echo of buildBio's isJunk — empty or whitespace.
  return !text || !String(text).trim();
}

function fetchToday(dal, ownerId, todayStr, warnings) {
  try {
    const rows = dal.db.prepare(`
      SELECT text, time, emoji
      FROM calendar_events
      WHERE profile_id = ? AND date = ?
      ORDER BY COALESCE(time, '99:99')
    `).all(ownerId, todayStr);
    return rows.filter(e => !isJunk(e.text));
  } catch (e) {
    warnings.push('calendar_today_failed: ' + e.message);
    return [];
  }
}

function fetchWeek(dal, ownerId, todayStr, weekEndStr, warnings) {
  try {
    const rows = dal.db.prepare(`
      SELECT date, text, time, emoji
      FROM calendar_events
      WHERE profile_id = ? AND date > ? AND date <= ?
      ORDER BY date ASC, COALESCE(time, '99:99') ASC
    `).all(ownerId, todayStr, weekEndStr);
    return rows.filter(e => !isJunk(e.text));
  } catch (e) {
    warnings.push('calendar_week_failed: ' + e.message);
    return [];
  }
}

function groupHabitsAndOneOffs(weekEvents) {
  const byText = new Map();
  for (const e of weekEvents) {
    const key = e.text.trim();
    if (!byText.has(key)) byText.set(key, []);
    byText.get(key).push(e);
  }
  const habits = [];
  const oneOffs = [];
  for (const [text, items] of byText) {
    if (items.length >= ROUTINE_THRESHOLD) {
      const times = [...new Set(items.map(i => i.time).filter(Boolean))].sort();
      habits.push({
        text,
        emoji: items[0].emoji || null,
        times,
        occurrences: items.length,
      });
    } else {
      for (const i of items) oneOffs.push(i);
    }
  }
  return { habits, oneOffs };
}

function fetchBirthdays(dal, todayMidUTC, warnings) {
  const out = [];
  let rows;
  try {
    rows = dal.db.prepare(`
      SELECT name, type, category, data
      FROM entities
      WHERE (type='PERSON' OR type='ANIMAL') AND data LIKE '%dateOfBirth%'
    `).all();
  } catch (e) {
    warnings.push('birthdays_query_failed: ' + e.message);
    return out;
  }
  for (const r of rows) {
    let parsed = {};
    try { parsed = JSON.parse(r.data || '{}'); } catch (_) { continue; }
    if (!parsed.dateOfBirth) continue;
    const m = String(parsed.dateOfBirth).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) continue;
    const dobYear = parseInt(m[1], 10);
    const month = parseInt(m[2], 10) - 1;
    const day = parseInt(m[3], 10);

    // Anchor both ends at noon UTC to avoid timezone drift.
    const tyy = todayMidUTC.getUTCFullYear();
    let nextYear = tyy;
    const thisYear = new Date(Date.UTC(tyy, month, day, 12, 0, 0)).getTime();
    if (thisYear < todayMidUTC.getTime()) nextYear = tyy + 1;
    const nextBday = new Date(Date.UTC(nextYear, month, day, 12, 0, 0));
    const daysUntil = Math.round((nextBday.getTime() - todayMidUTC.getTime()) / 86400000);
    if (daysUntil > HORIZON_DAYS) continue;

    const age = nextYear - dobYear;
    out.push({
      name: r.name,
      type: r.type,
      is_animal: r.type === 'ANIMAL',
      category: r.category || null,
      date: ymdFromMidnightUtc(nextBday.getTime()),
      days_until: daysUntil,
      age,
    });
  }
  out.sort((a, b) => a.days_until - b.days_until);
  return out;
}

function fetchExpirations(dal, todayDate, todayStr, horizon30Str, warnings) {
  const out = [];
  let rows;
  try {
    rows = dal.db.prepare(`
      SELECT name, type, category, data
      FROM entities
      WHERE type IN ('PROPERTY', 'HEALTH', 'SERVICE')
    `).all();
  } catch (e) {
    warnings.push('expirations_query_failed: ' + e.message);
    return out;
  }
  for (const e of rows) {
    let parsed = {};
    try { parsed = JSON.parse(e.data || '{}'); } catch (_) { continue; }
    for (const [field, label] of Object.entries(EXPIRATION_FIELDS)) {
      const v = parsed[field];
      if (!v || !/^\d{4}-\d{2}-\d{2}/.test(v)) continue;
      if (v >= todayStr && v <= horizon30Str) {
        const diff = Math.round((new Date(v + 'T12:00:00Z').getTime() - todayDate.getTime()) / 86400000);
        out.push({ what: label, name: e.name, date: v, days_until: diff });
      }
    }
  }
  out.sort((a, b) => a.days_until - b.days_until);
  return out;
}

async function build(ctx) {
  const startedAt = Date.now();
  const dal = ctx.dal;
  const ownerId = ctx.ownerId;
  const todayStr = ctx.todayStr;

  if (!ownerId || !todayStr) {
    return {
      ...emptyEnvelope({ source: 'db_calendar_events', warning: 'calendar_missing_ctx' }),
    };
  }

  const subWarnings = [];
  try {
    const todayDate = new Date(todayStr + 'T12:00:00Z');
    const weekEndStr = ymdFromMidnightUtc(todayDate.getTime() + 7 * 86400000);
    const horizon30Str = ymdFromMidnightUtc(todayDate.getTime() + HORIZON_DAYS * 86400000);

    const today = fetchToday(dal, ownerId, todayStr, subWarnings);
    const weekEvents = fetchWeek(dal, ownerId, todayStr, weekEndStr, subWarnings);
    const { habits, oneOffs } = groupHabitsAndOneOffs(weekEvents);

    const upcoming_7d = oneOffs.map(e => {
      const eventDate = new Date(e.date + 'T12:00:00Z');
      const daysUntil = Math.round((eventDate.getTime() - todayDate.getTime()) / 86400000);
      return {
        date: e.date,
        time: e.time || null,
        text: e.text,
        emoji: e.emoji || null,
        days_until: daysUntil,
      };
    });

    const birthdays_30d = fetchBirthdays(dal, todayDate, subWarnings);
    const expirations_30d = fetchExpirations(dal, todayDate, todayStr, horizon30Str, subWarnings);

    const warning = subWarnings.length > 0 ? subWarnings.join('; ') : null;
    const confidence = subWarnings.length > 0 ? 'medium' : 'high';

    return {
      data: { today, habits, upcoming_7d, birthdays_30d, expirations_30d },
      source: 'db_calendar_events',
      build_ms: Date.now() - startedAt,
      confidence,
      max_items: null,
      warning,
    };
  } catch (e) {
    return {
      ...emptyEnvelope({ source: 'db_calendar_events', warning: 'calendar_builder_failed: ' + e.message }),
    };
  }
}

module.exports = {
  build,
  ROUTINE_THRESHOLD,
  HORIZON_DAYS,
  EXPIRATION_FIELDS,
};

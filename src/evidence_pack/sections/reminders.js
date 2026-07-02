/**
 * Evidence Pack section — reminders.
 *
 * Active reminders whose trigger time falls on today (owner's local TZ).
 * Same query as the legacy "reminders for today" block, but returned as
 * structured rows instead of formatted text.
 *
 * `freshness_ms` here is build-time; downstream consumers compare each
 * reminder's `trigger_at` against now if they care about per-item age.
 */

'use strict';

const { emptyEnvelope } = require('../schema');

const MAX_REMINDERS = 50;

async function build(ctx) {
  const startedAt = Date.now();
  const dal = ctx.dal;
  const ownerId = ctx.ownerId;
  const todayStr = ctx.todayStr;

  if (!ownerId || !todayStr) {
    return {
      ...emptyEnvelope({ source: 'db_reminders', warning: 'reminders_missing_ctx' }),
    };
  }

  try {
    const rows = dal.db.prepare(`
      SELECT id, title, trigger_at, completed
      FROM reminders
      WHERE profile_id = ?
        AND completed = 0
        AND DATE(trigger_at, 'localtime') = ?
      ORDER BY trigger_at ASC
      LIMIT ?
    `).all(ownerId, todayStr, MAX_REMINDERS);

    const reminders = rows.map(r => ({
      id: r.id,
      title: r.title,
      trigger_at: r.trigger_at,
    }));

    return {
      data: reminders,
      source: 'db_reminders',
      build_ms: Date.now() - startedAt,
      confidence: 'high',
      max_items: MAX_REMINDERS,
      warning: null,
    };
  } catch (e) {
    return {
      ...emptyEnvelope({ source: 'db_reminders', warning: 'reminders_builder_failed: ' + e.message }),
    };
  }
}

module.exports = { build, MAX_REMINDERS };

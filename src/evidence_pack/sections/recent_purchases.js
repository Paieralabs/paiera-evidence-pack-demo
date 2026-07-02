/**
 * Evidence Pack section — recent_purchases.
 *
 * Structured projection of PURCHASE entities inside a deterministic
 * recent window: the last 7 calendar days INCLUDING today, computed
 * from `ctx.todayStr` (Evidence-Pack-supplied date) — never from
 * system wall-clock time.
 *
 * Storage shape (entities.type='PURCHASE'):
 *   data.itemName   — what was bought (string)
 *   data.category   — optional bucket (e.g. 'food', 'household')
 *   data.quantity   — optional number
 *   data.unit       — optional unit string ('kg', 'l', 'pcs')
 *   data.purchasedAt — YYYY-MM-DD (required for window membership)
 *   data.expiryDate — optional YYYY-MM-DD
 *   data.useBy      — optional YYYY-MM-DD
 *   data.notes      — optional free text
 *   data.source     — 'conversation' | 'receipt' | 'import' | ...
 *   data.confidence — 0..1
 *
 * Confidence: 'high' on a clean DB read regardless of population.
 * The section never paraphrases; it only projects fields onto a
 * stable shape with a token-bounded result count.
 */

'use strict';

const { emptyEnvelope } = require('../schema');

// 7-day window means today and the six preceding calendar days.
const WINDOW_DAYS = 7;
const MAX_ITEMS = 30;
const MAX_NOTE_CHARS = 200;

const FIELD_WHITELIST = [
  'itemName', 'category', 'quantity', 'unit',
  'purchasedAt', 'expiryDate', 'useBy',
  'notes', 'source', 'confidence',
];

function trimNote(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t) return null;
  return t.length <= MAX_NOTE_CHARS ? t : t.slice(0, MAX_NOTE_CHARS - 1) + '…';
}

// Pure date-string arithmetic — does NOT touch system time. Given a
// YYYY-MM-DD string, returns the date N calendar days earlier as
// YYYY-MM-DD. Uses UTC to avoid TZ drift; the inputs are already
// owner-local YYYY-MM-DD strings so UTC math is safe for date diffs.
function ymdMinusDays(ymd, n) {
  if (typeof ymd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null;
  const [y, m, d] = ymd.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d) - n * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}

function projectPurchase(id, name, parsed) {
  const out = { id, name };
  for (const key of FIELD_WHITELIST) {
    const v = parsed && parsed[key];
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v.trim() === '') continue;
    if (key === 'notes') {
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
  const dal = ctx && ctx.dal;
  const todayStr = ctx && ctx.todayStr;

  if (!dal) {
    return { ...emptyEnvelope({ source: 'db_entities', warning: 'recent_purchases_missing_dal' }) };
  }
  if (!todayStr || !/^\d{4}-\d{2}-\d{2}$/.test(todayStr)) {
    return { ...emptyEnvelope({ source: 'db_entities', warning: 'recent_purchases_missing_todayStr' }) };
  }

  const windowStart = ymdMinusDays(todayStr, WINDOW_DAYS - 1);
  if (!windowStart) {
    return { ...emptyEnvelope({ source: 'db_entities', warning: 'recent_purchases_bad_todayStr' }) };
  }

  try {
    const rows = dal.db.prepare(`
      SELECT id, name, category, data
      FROM entities
      WHERE type = 'PURCHASE'
      LIMIT ?
    `).all(MAX_ITEMS * 5);

    const kept = [];
    let parseFailures = 0;
    for (const r of rows) {
      let parsed = {};
      try {
        parsed = r.data ? JSON.parse(r.data) : {};
      } catch (_) {
        parseFailures++;
        continue;
      }
      const purchasedAt = parsed.purchasedAt;
      // Deterministic string compare on YYYY-MM-DD works lexicographically.
      if (typeof purchasedAt !== 'string' ||
          !/^\d{4}-\d{2}-\d{2}$/.test(purchasedAt)) continue;
      if (purchasedAt < windowStart || purchasedAt > todayStr) continue;

      kept.push({
        ...projectPurchase(r.id, r.name, parsed),
        category: parsed.category || r.category || null,
      });
      if (kept.length >= MAX_ITEMS) break;
    }

    // Deterministic order: newest first, then itemName asc, then id asc.
    kept.sort((a, b) => {
      const da = String(a.purchasedAt || '');
      const db = String(b.purchasedAt || '');
      if (db !== da) return db.localeCompare(da);
      const ia = String(a.itemName || a.name || '');
      const ib = String(b.itemName || b.name || '');
      if (ia !== ib) return ia.localeCompare(ib);
      return String(a.id || '').localeCompare(String(b.id || ''));
    });

    const warnings = [];
    if (parseFailures > 0) warnings.push(`purchases_data_parse_failed=${parseFailures}`);

    return {
      data: {
        window: { start: windowStart, end: todayStr, days: WINDOW_DAYS },
        items: kept,
      },
      source: 'db_entities',
      build_ms: Date.now() - startedAt,
      confidence: 'high',
      max_items: MAX_ITEMS,
      warning: warnings.length > 0 ? warnings.join('; ') : null,
    };
  } catch (e) {
    return {
      ...emptyEnvelope({ source: 'db_entities', warning: 'recent_purchases_builder_failed: ' + e.message }),
    };
  }
}

module.exports = {
  build,
  WINDOW_DAYS,
  MAX_ITEMS,
  MAX_NOTE_CHARS,
  FIELD_WHITELIST,
  ymdMinusDays,
};

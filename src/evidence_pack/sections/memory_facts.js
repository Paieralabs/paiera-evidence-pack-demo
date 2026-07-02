/**
 * Evidence Pack section — memory_facts.
 *
 * Structured projection of the `facts` table — owner's accumulated
 * memory items. NOT a JSON dump: hard limits + dedup + deterministic
 * sort + per-item category mapping keep the section bounded and the
 * prompt assembler in control.
 *
 * Schema-driven categories (based on facts.source):
 *   • 'conversation' → 'confirmed'       — user said it directly
 *   • 'document'     → 'document-derived'— extracted from uploaded file
 *   • 'inferred'     → 'inferred'        — LLM/heuristic inference
 *   • anything else  → 'unknown'         — preserve, don't invent
 *
 * Confidence comes straight from `facts.confidence` (REAL) and is
 * bucketed for the envelope-level field:
 *   ≥ 0.9 → high     | 0.6–0.89 → medium  | 0.3–0.59 → low
 *   <0.3 → unknown   (kept on the row but bucket falls to unknown)
 *
 * Sort order: confidence DESC, then timestamp DESC (newest, most
 * certain first). De-dup by lowercased trimmed text — one row wins
 * per unique fact (the highest-confidence / newest one).
 */

'use strict';

const { emptyEnvelope } = require('../schema');

const MAX_FACTS = 50;
const MAX_CHARS_PER_FACT = 280;

const SOURCE_TO_CATEGORY = Object.freeze({
  conversation: 'confirmed',
  document:     'document-derived',
  inferred:     'inferred',
});

function bucketConfidence(c) {
  if (typeof c !== 'number' || !Number.isFinite(c)) return 'unknown';
  if (c >= 0.9) return 'high';
  if (c >= 0.6) return 'medium';
  if (c >= 0.3) return 'low';
  return 'unknown';
}

function trimText(text) {
  if (typeof text !== 'string') return '';
  const trimmed = text.trim();
  if (trimmed.length <= MAX_CHARS_PER_FACT) return trimmed;
  return trimmed.slice(0, MAX_CHARS_PER_FACT - 1) + '…';
}

function dedupKey(text) {
  return String(text || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function bucketSectionConfidence(facts) {
  // Section-level confidence: high if all kept facts are high; medium
  // if any are medium; low if any are low; unknown if no facts at all.
  if (facts.length === 0) return 'unknown';
  let hasMedium = false;
  let hasLow = false;
  for (const f of facts) {
    if (f.confidence_bucket === 'low' || f.confidence_bucket === 'unknown') hasLow = true;
    else if (f.confidence_bucket === 'medium') hasMedium = true;
  }
  if (hasLow) return 'low';
  if (hasMedium) return 'medium';
  return 'high';
}

async function build(ctx) {
  const startedAt = Date.now();
  const dal = ctx.dal;
  const ownerId = ctx.ownerId;

  if (!ownerId) {
    return {
      ...emptyEnvelope({ source: 'db_facts', warning: 'memory_facts_missing_owner_id' }),
    };
  }

  try {
    // Fetch ordered + over-fetch slightly so dedup can drop duplicates
    // and still leave us with MAX_FACTS results.
    const rows = dal.db.prepare(`
      SELECT id, type, category, entity, text, value, confidence, source, tags, timestamp
      FROM facts
      WHERE profile_id = ?
      ORDER BY confidence DESC, timestamp DESC
      LIMIT ?
    `).all(ownerId, MAX_FACTS * 2);

    const seen = new Set();
    const kept = [];
    let droppedDuplicates = 0;
    let trimmedCount = 0;

    for (const r of rows) {
      const key = dedupKey(r.text);
      if (!key) continue;
      if (seen.has(key)) { droppedDuplicates++; continue; }
      seen.add(key);

      const trimmed = trimText(r.text);
      if (trimmed.length < (r.text || '').trim().length) trimmedCount++;

      let parsedTags = [];
      try { parsedTags = JSON.parse(r.tags || '[]'); } catch (_) { parsedTags = []; }

      kept.push({
        id: r.id,
        text: trimmed,
        value: r.value || null,
        category: SOURCE_TO_CATEGORY[r.source] || 'unknown',
        source_raw: r.source || null,
        confidence_raw: typeof r.confidence === 'number' ? r.confidence : null,
        confidence_bucket: bucketConfidence(r.confidence),
        entity: r.entity || null,
        type: r.type || null,
        db_category: r.category || null,
        tags: Array.isArray(parsedTags) ? parsedTags : [],
        timestamp: r.timestamp || null,
      });

      if (kept.length >= MAX_FACTS) break;
    }

    const warnings = [];
    if (droppedDuplicates > 0) warnings.push(`dropped_duplicates=${droppedDuplicates}`);
    if (trimmedCount > 0) warnings.push(`trimmed_to_${MAX_CHARS_PER_FACT}=${trimmedCount}`);

    return {
      data: {
        facts: kept,
        count: kept.length,
        max_chars_per_fact: MAX_CHARS_PER_FACT,
      },
      source: 'db_facts',
      build_ms: Date.now() - startedAt,
      confidence: bucketSectionConfidence(kept),
      max_items: MAX_FACTS,
      warning: warnings.length > 0 ? warnings.join('; ') : null,
    };
  } catch (e) {
    return {
      ...emptyEnvelope({ source: 'db_facts', warning: 'memory_facts_builder_failed: ' + e.message }),
    };
  }
}

module.exports = {
  build,
  MAX_FACTS,
  MAX_CHARS_PER_FACT,
  SOURCE_TO_CATEGORY,
  bucketConfidence,
};

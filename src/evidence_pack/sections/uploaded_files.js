/**
 * Evidence Pack section — uploaded_files.
 *
 * Metadata-only view of files the owner has uploaded. Files are stored
 * as entities with type='PROJECT' / category='documents' (see
 * routes/upload.js). This builder returns ONE row per file with the
 * metadata fields a prompt assembler may want — name, size, mime,
 * timestamps, summary — and DOES NOT include the document chunk text
 * (that lives in rag_evidence, which retrieves it on demand by query).
 *
 * Per-file shape (uniform — null where data missing):
 *   {
 *     file_id      — entity id
 *     file_name    — display name (entity.name or data.fileName)
 *     mime_type    — best-effort from data.mimeType / data.mime
 *     size         — bytes, if recorded
 *     created_at   — upload timestamp from data or entity.created_at
 *     modified_at  — entity.updated_at when available
 *     status       — data.status if recorded, else null
 *     summary      — data.summary if pre-computed, else null
 *     tags         — data.tags array if available
 *   }
 *
 * Sort: created_at DESC (newest first), then file_name ASC as tie-break.
 * Limit: MAX_FILES.
 */

'use strict';

const { emptyEnvelope } = require('../schema');

const MAX_FILES = 50;
const MAX_SUMMARY_CHARS = 500;

function trimSummary(text) {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t) return null;
  if (t.length <= MAX_SUMMARY_CHARS) return t;
  return t.slice(0, MAX_SUMMARY_CHARS - 1) + '…';
}

function pickFieldOr(data, ...keys) {
  for (const k of keys) {
    const v = data && data[k];
    if (v !== undefined && v !== null && String(v).trim() !== '') return v;
  }
  return null;
}

async function build(ctx) {
  const startedAt = Date.now();
  const dal = ctx.dal;

  try {
    const rows = dal.db.prepare(`
      SELECT id, name, data, created_at, updated_at
      FROM entities
      WHERE type = 'PROJECT' AND category = 'documents'
      ORDER BY COALESCE(updated_at, created_at) DESC, name COLLATE NOCASE ASC
      LIMIT ?
    `).all(MAX_FILES);

    const files = [];
    let parseFailures = 0;
    let summariesTrimmed = 0;

    for (const r of rows) {
      let parsed = {};
      try { parsed = r.data ? JSON.parse(r.data) : {}; } catch (_) { parseFailures++; parsed = {}; }

      const rawSummary = pickFieldOr(parsed, 'summary', 'description');
      const trimmedSummary = trimSummary(rawSummary);
      if (rawSummary && trimmedSummary && trimmedSummary.length < String(rawSummary).trim().length) {
        summariesTrimmed++;
      }

      files.push({
        file_id: r.id,
        file_name: r.name || pickFieldOr(parsed, 'fileName', 'filename', 'name'),
        mime_type: pickFieldOr(parsed, 'mimeType', 'mime', 'mime_type'),
        size: typeof parsed.size === 'number' ? parsed.size : null,
        created_at: pickFieldOr(parsed, 'createdAt', 'created_at', 'uploadedAt') || r.created_at || null,
        modified_at: r.updated_at || null,
        status: pickFieldOr(parsed, 'status'),
        summary: trimmedSummary,
        tags: Array.isArray(parsed.tags) ? parsed.tags : [],
      });
    }

    const warnings = [];
    if (parseFailures > 0) warnings.push(`file_data_parse_failed_count=${parseFailures}`);
    if (summariesTrimmed > 0) warnings.push(`summaries_trimmed_to_${MAX_SUMMARY_CHARS}=${summariesTrimmed}`);

    // Section confidence: high when DB read worked, regardless of how
    // many files exist. "No files" is not a low-confidence state — it's
    // a confidently-empty state.
    return {
      data: {
        files,
        count: files.length,
        max_summary_chars: MAX_SUMMARY_CHARS,
      },
      source: 'db_entities',
      build_ms: Date.now() - startedAt,
      confidence: 'high',
      max_items: MAX_FILES,
      warning: warnings.length > 0 ? warnings.join('; ') : null,
    };
  } catch (e) {
    return {
      ...emptyEnvelope({ source: 'db_entities', warning: 'uploaded_files_builder_failed: ' + e.message }),
    };
  }
}

module.exports = {
  build,
  MAX_FILES,
  MAX_SUMMARY_CHARS,
};

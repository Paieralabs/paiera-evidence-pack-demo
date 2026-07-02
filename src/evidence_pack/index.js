/**
 * Evidence Pack — public entry point.
 *
 * Commit 1 scaffold: only intent detection + schema are wired today.
 * `buildEvidencePack` and `assemblePromptFromPack` ship as stubs that
 * throw NotImplemented — chat.js does NOT call them until commit 6.
 * This keeps the import surface stable from the start.
 */

'use strict';

const intent = require('./intent_detector');
const schema = require('./schema');
const { buildEvidencePack, BUILDERS } = require('./pack_builder');
const {
  assemblePrompt, buildPromptFromEvidencePack,
  BLOCK, H, BLOCK_BUDGETS,
  LABELS, getDataLang,
  SYSTEM_RULES_TEXT, ANSWER_RULES_TEXT,
  SAFETY_HEALTH_TEXT, SAFETY_SYMPTOM_TEXT, SAFETY_FINANCE_TEXT,
} = require('./prompt_assembler');

// Back-compat alias the original scaffold exported. Same function as
// assemblePrompt — prompt_assembler is the single source of truth.
const assemblePromptFromPack = assemblePrompt;

module.exports = {
  buildEvidencePack,
  assemblePromptFromPack,
  assemblePrompt,
  buildPromptFromEvidencePack,
  BUILDERS,

  // Prompt assembler internals (constants + headers) — handy for tests
  // and for chat.js once it wires the new path.
  BLOCK,
  H,
  BLOCK_BUDGETS,
  LABELS,
  getDataLang,
  SYSTEM_RULES_TEXT,
  ANSWER_RULES_TEXT,
  SAFETY_HEALTH_TEXT,
  SAFETY_SYMPTOM_TEXT,
  SAFETY_FINANCE_TEXT,

  // Re-exports for downstream callers and tests.
  detectIntent: intent.detectIntent,
  INTENT_KINDS: intent.INTENT_KINDS,
  SECTION_NAMES: schema.SECTION_NAMES,
  validatePack: schema.validatePack,
  emptyEnvelope: schema.emptyEnvelope,
};

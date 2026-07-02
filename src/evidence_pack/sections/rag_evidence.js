/**
 * Evidence Pack section — rag_evidence (public-demo variant).
 *
 * Vector retrieval is intentionally excluded from this focused
 * Evidence Pack demonstration. The section is exposed by name so the
 * pack schema and prompt-assembler contract stay identical to the
 * production shape, but its builder returns a deterministic disabled
 * envelope with no dependency on any external embedding backend.
 *
 * The production system pairs this section with a vector-search
 * pipeline over uploaded documents; that pipeline is out of scope for
 * this public demo.
 */

'use strict';

const { emptyEnvelope } = require('../schema');

const TOP_K              = 4;
const MAX_CHARS_PER_CHUNK = 800;

async function build(_ctx) {
  // Schema requires `source` to be one of a strict enum; use the
  // schema-legal `none` sentinel and communicate the "intentionally
  // disabled in the public demo" signal via the `warning` field.
  return {
    ...emptyEnvelope({ source: 'none' }),
    data: {
      chunks: [],
      top_k: TOP_K,
      max_chars_per_chunk: MAX_CHARS_PER_CHUNK,
    },
    max_items: TOP_K,
    warning: 'disabled_in_public_demo',
  };
}

module.exports = { build, TOP_K, MAX_CHARS_PER_CHUNK };

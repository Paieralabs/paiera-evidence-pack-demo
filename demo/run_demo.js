/**
 * Public Evidence Pack demo runner.
 *
 * Runs three deterministic scenarios end-to-end against a synthetic
 * seed, printing the pack fields, matcher verdicts, and the assembled
 * prompt for each one:
 *
 *   1. Confirmed conflict         — "Buy a peanut cake for Clara."
 *   2. Unknown composition        — "Buy a normal cake for Clara."
 *   3. Person isolation           — "Buy fish for Clara."
 *
 * The default run makes no network calls. Passing `--with-llm`
 * additionally sends the assembled prompt to a local Ollama-style
 * endpoint (LLM_BASE_URL, LLM_MODEL) and prints the model reply for
 * documentation only; the automated test does NOT rely on that path.
 */

'use strict';

const { seed } = require('./seed');
const {
  buildEvidencePack, assemblePrompt,
} = require('../src/evidence_pack');

const TODAY = '2026-07-01';

const SCENARIOS = [
  {
    id:    1,
    title: 'Confirmed conflict',
    query: 'Buy a peanut cake for Clara.',
  },
  {
    id:    2,
    title: 'Unknown composition, no automatic warning',
    query: 'Buy a normal cake for Clara.',
  },
  {
    id:    3,
    title: 'Person isolation — Alice\'s allergy does not project onto Clara',
    query: 'Buy fish for Clara.',
  },
];

function stringifyForDisplay(obj) {
  return JSON.stringify(obj, null, 2);
}

function extractAnswerRulesBlock(prompt) {
  const marker = '[ANSWER_RULES]';
  const idx = prompt.indexOf(marker);
  if (idx < 0) return '(answer-rules block not present)';
  const rest = prompt.slice(idx);
  const nextHeader = rest.slice(marker.length).search(/\n\[[A-Z_]+\]/);
  if (nextHeader < 0) return rest.trim();
  return rest.slice(0, marker.length + nextHeader).trim();
}

async function runScenario({ id, title, query }, ctx) {
  const pack = await buildEvidencePack({
    dal:        ctx.dal,
    language:   'en',
    todayStr:   TODAY,
    userMessage: query,
  });
  const { prompt, blocks } = assemblePrompt(pack);

  console.log('\n══════════════════════════════════════════════════════════════════');
  console.log(`Scenario ${id}: ${title}`);
  console.log('══════════════════════════════════════════════════════════════════');
  console.log(`Query: ${JSON.stringify(query)}`);

  console.log('\n── Detected intent ─');
  console.log(stringifyForDisplay(pack.detected_intent));

  console.log('\n── food_context ─');
  console.log(stringifyForDisplay(pack.food_context));

  console.log('\n── Resolved relevant people ─');
  console.log(stringifyForDisplay(
    pack.mentioned_people.resolved.map(r => ({
      displayName:      r.displayName,
      personId:         r.personId,
      resolutionSource: r.resolutionSource,
      confidence:       r.confidence,
    })),
  ));

  console.log('\n── person_safety_facts ─');
  console.log(stringifyForDisplay(pack.person_safety_facts.items));

  console.log('\n── food_compatibility.items ─');
  console.log(stringifyForDisplay(pack.food_compatibility.items));

  console.log(`\n── proactive_safety_active: ${pack.proactive_safety_active}`);

  console.log('\n── Rendered answer-rule block ─');
  console.log(extractAnswerRulesBlock(prompt));

  console.log('\n── Included prompt blocks ─');
  console.log(Object.entries(blocks)
    .filter(([, v]) => v && v.included)
    .map(([k]) => k)
    .join(', '));

  console.log('\n── Assembled prompt (sanitized) ─');
  console.log(prompt);

  if (ctx.withLlm) {
    console.log('\n── Model reply (nondeterministic; documentation only) ─');
    const reply = await callLlm(prompt, ctx);
    console.log(reply);
  }

  return { pack, prompt, blocks };
}

async function callLlm(prompt, ctx) {
  const baseUrl = process.env.LLM_BASE_URL || 'http://127.0.0.1:11434';
  const model   = process.env.LLM_MODEL    || 'qwen2.5:32b';
  try {
    // Probe availability first — fail with a clear message if the
    // local endpoint is not reachable.
    const probe = await fetch(`${baseUrl}/api/tags`).catch((e) => {
      throw new Error(`Local model endpoint unreachable at ${baseUrl}: ${e.message}`);
    });
    if (!probe.ok) {
      throw new Error(`Local model endpoint returned HTTP ${probe.status} at ${baseUrl}`);
    }
    const res = await fetch(`${baseUrl}/api/generate`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        model, prompt, stream: false,
        options: { temperature: 0.4, top_p: 0.9, num_predict: 400 },
      }),
    });
    const json = await res.json();
    return (json.response || '').trim();
  } catch (e) {
    return `[LLM unavailable: ${e.message}]`;
  }
}

async function main() {
  const withLlm = process.argv.includes('--with-llm');
  const { dal } = seed();
  const ctx = { dal, withLlm };

  console.log('PAiERA Evidence Pack — public demo');
  console.log('Fictional seed: Alice (owner, shellfish), Bob (spouse), Clara (child, peanut)');
  console.log(`Today: ${TODAY}`);
  if (withLlm) {
    console.log('Model output enabled — replies are nondeterministic and not tested.');
  }

  const results = [];
  for (const s of SCENARIOS) {
    results.push(await runScenario(s, ctx));
  }

  dal.close();
  return results;
}

if (require.main === module) {
  main().catch((e) => {
    console.error('DEMO FAILED:', e && e.stack || e);
    process.exit(1);
  });
}

module.exports = { main, runScenario, SCENARIOS, TODAY };

/**
 * Automated tests for the public Evidence Pack demo.
 *
 * These are structural assertions — not a byte-for-byte diff of the
 * console output. They exercise the exact code path the demo runner
 * uses and lock down the behaviours the demo promises:
 *
 *   • the resolved person for each scenario is the fictional Clara;
 *   • Clara's peanut restriction is admitted to person_safety_facts;
 *   • the matcher's verdict and reasonCode match the scenario contract;
 *   • proactive_safety_active follows the strict conflict gate;
 *   • the required answer-rule wording appears in the assembled prompt
 *     (confirmed-conflict rule when active; suppression rule when not);
 *   • Alice's shellfish allergy does not leak into Clara's PSF,
 *     compatibility items, or the assembled proactive rule block;
 *   • the pack validates against the strict joi schema;
 *   • the pack is deterministic across repeated calls.
 *
 * Run: node test/test_demo.js  (or: npm test)
 */

'use strict';

const assert = require('assert');

const { seed } = require('../demo/seed');
const {
  buildEvidencePack, assemblePrompt, LABELS, validatePack,
} = require('../src/evidence_pack');

const TODAY = '2026-07-01';

let passed = 0, failed = 0;
function pass(label) { console.log(`  PASS  ${label}`); passed++; }
function fail(label, err) {
  console.log(`  FAIL  ${label}${err ? ' — ' + err : ''}`);
  failed++;
}

async function buildFor(query) {
  const { dal } = seed();
  const pack = await buildEvidencePack({
    dal, userMessage: query, language: 'en', todayStr: TODAY,
  });
  const rendered = assemblePrompt(pack);
  dal.close();
  return { pack, prompt: rendered.prompt, blocks: rendered.blocks };
}

function claraPsf(pack) {
  return pack.person_safety_facts.items.find(i => i.personId === 'p_clara');
}
function itemsFor(pack, personId) {
  return pack.food_compatibility.items.filter(i => i.personId === personId);
}
function aliceIds(pack) {
  // The owner's profile id is dynamic; look it up via mentioned/PSF or
  // via the well-known owner name in the seed.
  const owner = pack.person_safety_facts.items.find(i =>
    i.displayName === 'Alice');
  return {
    displayName: 'Alice',
    profileEntries: pack.person_safety_facts.items.filter(i => i.displayName === 'Alice'),
    inCompat:      pack.food_compatibility.items.some(i => {
      const psf = pack.person_safety_facts.items.find(x => x.personId === i.personId);
      return psf && psf.displayName === 'Alice';
    }),
    hasShellfishInAnyPsf: pack.person_safety_facts.items.some(
      i => i.displayName === 'Alice' &&
           i.facts.some(f => f.value === 'shellfish')),
    owner,
  };
}

console.log('\nPAiERA Evidence Pack — public demo tests:');

(async () => {

// ── Scenario 1: Confirmed conflict ────────────────────────────────
try {
  const { pack, prompt } = await buildFor('Buy a peanut cake for Clara.');

  // Clara is resolved as the relevant person.
  const resolved = pack.mentioned_people.resolved.map(r => r.personId);
  assert.deepStrictEqual(resolved, ['p_clara'],
    'exactly one resolved person, and it is Clara');

  // Clara's peanut restriction is admitted to PSF.
  const claraFacts = claraPsf(pack);
  assert.ok(claraFacts, 'PSF must include Clara');
  assert.ok(claraFacts.facts.some(
    f => f.factType === 'allergies' && f.value === 'peanut'),
    'PSF must carry Clara\'s peanut restriction');

  // Compatibility verdict is conflict.
  const claraItems = itemsFor(pack, 'p_clara');
  assert.strictEqual(claraItems.length, 1, 'exactly one compatibility item for Clara');
  assert.strictEqual(claraItems[0].verdict,    'conflict');
  assert.strictEqual(claraItems[0].reasonCode, 'ingredient_match');
  assert.ok(claraItems[0].matchedTerms.some(t => /peanut/i.test(t)),
    'matched terms must include the peanut ingredient');

  // Proactive gate is on and the confirmed-conflict rule is in the prompt.
  assert.strictEqual(pack.proactive_safety_active, true);
  assert.ok(prompt.includes(LABELS.en.arProactiveSafety),
    'confirmed-conflict rule must appear');

  // Alice/shellfish must not appear in Clara's data.
  const a = aliceIds(pack);
  assert.strictEqual(a.hasShellfishInAnyPsf, false,
    'Alice\'s shellfish allergy must not be admitted for Clara\'s food purchase');
  assert.strictEqual(a.inCompat, false,
    'no compatibility item may reference Alice');
  assert.ok(!/shellfish/.test(JSON.stringify(pack.food_compatibility.items)),
    'shellfish must not appear anywhere in food_compatibility');

  // Prompt-level isolation: Alice's shellfish must not be in the
  // confirmed-conflict list rendered above the proactive rule.
  const header = LABELS.en.arProactiveConflictsHeader;
  const hi = prompt.indexOf(header);
  const ri = prompt.indexOf(LABELS.en.arProactiveSafety);
  if (hi >= 0 && ri > hi) {
    const conflictListText = prompt.slice(hi, ri);
    assert.ok(!/shellfish/.test(conflictListText),
      'confirmed-conflict list must not contain shellfish');
    assert.ok(!/Alice/.test(conflictListText),
      'confirmed-conflict list must not contain Alice');
  }

  // Strict schema validates.
  const { error } = validatePack(pack);
  assert.ok(!error, 'strict joi validation must pass');

  pass('scenario 1: confirmed conflict — Clara peanut match, no Alice leak');
} catch (e) { fail('scenario 1', e.message); }

// ── Scenario 2: Unknown composition, no automatic warning ─────────
try {
  const { pack, prompt } = await buildFor('Buy a normal cake for Clara.');

  const resolved = pack.mentioned_people.resolved.map(r => r.personId);
  assert.deepStrictEqual(resolved, ['p_clara']);

  const claraFacts = claraPsf(pack);
  assert.ok(claraFacts, 'PSF must still carry Clara');
  assert.ok(claraFacts.facts.some(
    f => f.factType === 'allergies' && f.value === 'peanut'),
    'Clara\'s peanut restriction must remain visible in PSF');

  const claraItems = itemsFor(pack, 'p_clara');
  assert.strictEqual(claraItems.length, 1);
  assert.strictEqual(claraItems[0].verdict,    'unknown');
  assert.strictEqual(claraItems[0].reasonCode, 'composition_unspecified',
    'plain-modifier free pass must NOT apply to a peanut restriction');

  assert.strictEqual(pack.proactive_safety_active, false);

  // Confirmed-conflict rule must be ABSENT; the no-conflict
  // suppression rule must be PRESENT.
  assert.ok(!prompt.includes(LABELS.en.arProactiveSafety),
    'confirmed-conflict rule must not appear');
  assert.ok(prompt.includes(LABELS.en.arNoConflictSuppression),
    'no-confirmed-conflict suppression rule must appear');

  // Alice/shellfish still isolated.
  const a = aliceIds(pack);
  assert.strictEqual(a.hasShellfishInAnyPsf, false);
  assert.strictEqual(a.inCompat, false);

  const { error } = validatePack(pack);
  assert.ok(!error, 'strict joi validation must pass');

  pass('scenario 2: unknown composition — suppression rule fires, no invented conflict');
} catch (e) { fail('scenario 2', e.message); }

// ── Scenario 3: Person isolation ──────────────────────────────────
try {
  const { pack, prompt } = await buildFor('Buy fish for Clara.');

  const resolved = pack.mentioned_people.resolved.map(r => r.personId);
  assert.deepStrictEqual(resolved, ['p_clara']);

  // Clara has a peanut restriction and no fish restriction.
  const claraFacts = claraPsf(pack);
  assert.ok(claraFacts, 'PSF must still carry Clara');
  assert.ok(claraFacts.facts.some(f => f.value === 'peanut'));
  assert.ok(!claraFacts.facts.some(f => f.value === 'fish'));

  // Matcher evaluates the fish text against Clara's peanut allergy.
  // Under the current matcher contract this is composition_unspecified
  // (a fish ingredient is not in the peanut ingredient list; a peanut
  // restriction is not eligible for the plain-modifier free pass).
  const claraItems = itemsFor(pack, 'p_clara');
  assert.strictEqual(claraItems.length, 1);
  assert.strictEqual(claraItems[0].verdict,    'unknown');
  assert.strictEqual(claraItems[0].reasonCode, 'composition_unspecified');

  // Alice's shellfish restriction must NOT be projected onto Clara.
  const a = aliceIds(pack);
  assert.strictEqual(a.hasShellfishInAnyPsf, false,
    'Alice\'s shellfish allergy must not leak into Clara\'s PSF');
  assert.strictEqual(a.inCompat, false,
    'no compatibility item may reference Alice');
  assert.ok(!/shellfish/.test(JSON.stringify(pack.food_compatibility.items)),
    'shellfish must not appear anywhere in food_compatibility');

  // Alice's facts must not activate the proactive gate.
  assert.strictEqual(pack.proactive_safety_active, false,
    'no conflict for Clara → gate stays off; Alice cannot activate it');

  // Prompt: confirmed-conflict rule absent, suppression rule present.
  assert.ok(!prompt.includes(LABELS.en.arProactiveSafety));
  assert.ok(prompt.includes(LABELS.en.arNoConflictSuppression));

  const { error } = validatePack(pack);
  assert.ok(!error, 'strict joi validation must pass');

  pass('scenario 3: person isolation — Alice/shellfish never projects onto Clara');
} catch (e) { fail('scenario 3', e.message); }

// ── Determinism ───────────────────────────────────────────────────
try {
  const a = await buildFor('Buy a peanut cake for Clara.');
  const b = await buildFor('Buy a peanut cake for Clara.');
  // Strip every timing / uuid-ish field that is legitimately volatile.
  function stripVolatile(pack) {
    const out = JSON.parse(JSON.stringify(pack));
    delete out.meta;
    for (const [k, v] of Object.entries(out)) {
      if (v && typeof v === 'object' && 'build_ms' in v) delete v.build_ms;
    }
    return out;
  }
  assert.deepStrictEqual(
    stripVolatile(a.pack), stripVolatile(b.pack),
    'two identical builds must produce identical packs (modulo timing fields)');
  assert.strictEqual(a.prompt, b.prompt,
    'two identical builds must produce identical assembled prompts');
  pass('determinism: identical inputs → identical pack + identical prompt');
} catch (e) { fail('determinism', e.message); }

// ── Deterministic ordering of person_safety_facts.items ───────────
try {
  const { pack } = await buildFor('Buy a peanut cake for Clara.');
  const ids = pack.person_safety_facts.items.map(i => i.personId);
  const sorted = [...ids].sort();
  assert.deepStrictEqual(ids, sorted,
    'person_safety_facts.items must be sorted deterministically by personId');
  pass('ordering: PSF items sorted deterministically');
} catch (e) { fail('ordering', e.message); }

// ── expected_output.txt example is complete and up to date ────────
try {
  const path = require('path');
  const fs   = require('fs');
  const p = path.join(__dirname, '..', 'demo', 'expected_output.txt');
  const txt = fs.readFileSync(p, 'utf8');
  // Not a byte-diff. Just structural sanity: each scenario title must
  // appear and each scenario's proactive_safety_active line must be
  // present with the expected value.
  assert.ok(/Scenario 1: Confirmed conflict/.test(txt),
    'expected_output.txt must document scenario 1');
  assert.ok(/Scenario 2: Unknown composition/.test(txt),
    'expected_output.txt must document scenario 2');
  assert.ok(/Scenario 3: Person isolation/.test(txt),
    'expected_output.txt must document scenario 3');
  assert.ok(/proactive_safety_active: true/.test(txt),
    'expected_output.txt must show the conflict scenario\'s gate=true');
  assert.ok(/proactive_safety_active: false/.test(txt),
    'expected_output.txt must show at least one gate=false scenario');
  pass('expected_output.txt is structurally consistent with the demo');
} catch (e) { fail('expected_output.txt structural check', e.message); }

console.log(`\nDemo tests: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);

})().catch((e) => {
  console.error('FATAL:', e && e.stack || e);
  process.exit(1);
});

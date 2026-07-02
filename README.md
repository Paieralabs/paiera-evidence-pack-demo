# PAiERA Evidence Pack — public demo

A sanitized, focused snapshot of the Evidence Pack pipeline that powers the
PAiERA assistant. This repository is **not** the full PAiERA system. It contains
one narrow slice:

- the structured-fact model (people, restrictions, relationships) over a
  synthetic in-memory database;
- the deterministic food-restriction compatibility matcher;
- the multi-turn continuity + person-isolation logic;
- the prompt assembler that turns the pack into a ready-to-send prompt.

Everything else (voice, chat routing, the frontend, uploads, vector retrieval,
metrics, migrations for unrelated tables, network endpoints) is intentionally
excluded.

## Status

License has not yet been selected. This repository is currently prepared for
technical review and is not yet published for reuse or redistribution.

## Requirements

- Node.js ≥ 18 (tested on the version below)
- A C toolchain to compile `better-sqlite3` (`xcode-select --install` on macOS,
  `build-essential` on Debian / Ubuntu)
- No network access is required for the default demo or the automated test.

Tested locally with the Node/npm versions listed in `RUN_VERSIONS.txt`.

## At a glance

**Demonstrated memory flow.** Structured synthetic facts → Evidence Pack
selection / projection → deterministic compatibility result → Prompt
Assembler output. Every step is a pure read over the in-memory seed;
the model never writes back.

**No LLM is required to install, run, or test the default demo.** The
optional `--with-llm` section further down is not part of the default
execution path — `npm install`, `npm run demo`, and `npm test` all run
offline and produce deterministic output.

## Quick start

```bash
git clone <this repo>
cd paiera-evidence-pack-demo
npm install                # compiles better-sqlite3 (one-time)
npm run demo               # runs the three scenarios, prints assembled prompts
npm test                   # runs the structural test suite
```

## What the demo shows

The seed contains three fictional people:

| Person | Role                    | Structured restriction |
| ------ | ----------------------- | ---------------------- |
| Alice  | owner                   | shellfish allergy      |
| Bob    | Alice's spouse          | none                   |
| Clara  | Alice + Bob's child     | peanut allergy         |

Three deterministic queries run end-to-end:

1. **Confirmed conflict.** `"Buy a peanut cake for Clara."` — the matcher
   returns `verdict: 'conflict'`, `proactive_safety_active` becomes `true`,
   and the confirmed-conflict answer rule is added to the assembled prompt.
2. **Unknown composition.** `"Buy a normal cake for Clara."` — the matcher
   returns `verdict: 'unknown', reasonCode: 'composition_unspecified'`.
   `proactive_safety_active` stays `false` and a suppression rule is added
   so the model does not invent a peanut warning. Notably this is **not**
   `no_conflict` — a plain cake may contain peanuts through toppings or
   cross-contact.
3. **Person isolation.** `"Buy fish for Clara."` — Alice's shellfish allergy
   is stored in the owner profile, but is never projected onto Clara's food
   purchase. It does not appear in Clara's `person_safety_facts`, in any
   compatibility item, or in the assembled proactive rule.

## Structured facts vs. derived compatibility

- **Structured facts** are the ground truth. They live in the seed (`Clara has
  a peanut allergy`) and are surfaced by the `person_safety_facts` section.
  They are never inferred by a model.
- **Derived compatibility** is what the deterministic matcher produces for
  each `(person, restriction, food-text)` triple: one of `conflict`,
  `no_conflict`, `unknown`. Only `conflict` activates a proactive warning.
  `unknown` is a first-class outcome — it does not degrade to
  "probably fine".

## The model cannot write or modify memory

By architectural rule, the model only reads the assembled prompt. It cannot
mutate any structured fact, cannot add a person, cannot record an allergy,
cannot delete a relationship. Every write to the demo database happens through
the demo seed script running locally. This mirrors the production PAiERA
architecture.

## Expected output (excerpt)

`demo/expected_output.txt` contains a full captured run. The interesting
sections for each scenario:

- `food_context.active: true` for all three purchase queries
- Scenario 1: `verdict: 'conflict'`, `reasonCode: 'ingredient_match'`,
  `proactive_safety_active: true`
- Scenario 2: `verdict: 'unknown'`, `reasonCode: 'composition_unspecified'`,
  `proactive_safety_active: false`
- Scenario 3: `verdict: 'unknown'`, `reasonCode: 'composition_unspecified'`,
  Alice's shellfish allergy absent from every food_compatibility entry

## Optional local model call

The default demo prints only the assembled prompt. To additionally send the
prompt to a local model endpoint (Ollama-compatible), run:

```bash
LLM_BASE_URL=http://127.0.0.1:11434 LLM_MODEL=qwen2.5:32b node demo/run_demo.js --with-llm
```

- The demo first probes the endpoint; if unreachable, it prints a clear
  message and continues.
- Model output is nondeterministic and is **not** exercised by `npm test`.
- `npm test` never contacts a model.

## Limitations

- English only. RU / other languages, name-declension handling, and
  multilingual claims are out of scope for this public demo.
- Only three allergen categories are covered by the matcher: peanut, fish,
  shellfish. Every other restriction resolves to `unknown` — deliberately —
  because a wider ontology cannot be verified deterministically.
- Vector retrieval, calendar, reminders, finance, property, and health
  sections are present in the schema for shape parity but produce empty or
  disabled envelopes.
- The mentioned-person resolver matches exact names only. Nicknames and
  aliases work if seeded, but no fuzzy or semantic matching.
- Negation and cancellation intent are not decoded. "Forget the cake" is
  read as a food-purchase turn if it contains a food noun.
- The person-continuity fix admits food-domain carry-over only when the
  current turn contains an explicit continuation marker (`and`, `also`,
  `too`, `as well`). See `ARCHITECTURE.md` for details.

## Where to look next

- `ARCHITECTURE.md` — the pipeline explained.
- `docs/DATA_FLOW.md` — Mermaid diagram of the same pipeline.
- `src/evidence_pack/food_compatibility.js` — the deterministic matcher.
- `src/evidence_pack/food_context.js` — the food-domain detector.
- `demo/run_demo.js` — the three-scenario runner.
- `test/test_demo.js` — structural assertions.

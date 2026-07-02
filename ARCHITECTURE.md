# Architecture — Evidence Pack (public demo slice)

This document describes the sanitized slice included in this repository.
It is not a complete description of the PAiERA system. It focuses on
one property the assistant needs: given a food-purchase query and
structured facts about people, decide whether a proactive safety
warning is warranted and, if so, exactly which restriction and which
person it applies to.

## Design principles

1. **The model reads; it never writes.** Every structured fact —
   allergy, dietary restriction, relationship — is entered through a
   local action (in the public demo, that is the seed script). The
   model has no channel to mutate memory.
2. **Deterministic decisions where possible.** Compatibility between a
   food description and a restriction is decided by a fixed lexicon
   and a small category map, not by a model. This gives repeatable
   behaviour and lets the code state confidently when it does not
   know.
3. **Unknown is a first-class outcome.** When the food composition is
   not specified (`"a normal cake"` against a peanut allergy), the
   matcher returns `unknown`, not `no_conflict`. The prompt then tells
   the model to answer the request without inventing a warning — but
   also without claiming that the item is safe.
4. **Person isolation.** A restriction is evaluated against the
   person it belongs to. The owner's own restrictions do not project
   onto guests, children, or other named people who appear in a
   query.

## Pipeline

The demo runs one query end-to-end through this pipeline:

```
user message
    │
    ▼
1. intent_detector             classifies the query kind
    │
    ▼
2. food_context                is this a food purchase?
                               (purchase verb + food vocab, with an
                                explicit continuation marker required
                                to admit carry-over from the prior turn)
    │
    ▼
3. mentioned_people            resolve names in the current turn to
                               stored PERSON entities (exact match)
    │
    ▼
4. targeted_social_traversal   resolve group references like
                               "her children" to the anchor's directly
                               connected relatives (depth 1)
    │
    ▼
5. person_safety_facts         collect the structured allergies /
                               dietary restrictions for those people
                               (owner_bios for the owner; entities.data
                                for others)
    │
    ▼
6. food_compatibility          for each (person, restriction, food-text)
                               triple, run the deterministic matcher:
                                   conflict | no_conflict | unknown
    │
    ▼
7. proactive_safety_active     true iff at least one item's verdict is
                               'conflict' AND food_context.active is true
    │
    ▼
8. prompt_assembler            render the pack into the final prompt.
                               Adds the confirmed-conflict rule when
                               the gate is on, or a suppression rule
                               when the gate is off but PSF is
                               non-empty.
```

## The matcher

The matcher (`src/evidence_pack/food_compatibility.js`) is a pure
function:

```
matchFoodRestriction({ foodText, factType, restrictionValue })
  → { verdict, reasonCode, matchedTerms }
```

- **Category-map path.** For a known allergen (peanut, fish,
  shellfish) it checks whether any word in the category's ingredient
  list appears in the food text. Direct hit → `conflict`.
- **Plain-modifier path.** For a fish or shellfish restriction, if
  the food text contains a plain-modifier (`plain`, `normal`,
  `simple`, `basic`, `regular`) AND no ingredient matched, the result
  is `no_conflict`. This free pass is deliberately **not** granted for
  peanut restrictions — peanuts can appear as toppings, paste, or
  cross-contact even in a plain cake.
- **Everything else.** For non-allergen restrictions (vegetarian, and
  the like) it looks for an exact lexical match; when the food noun
  is generic (`cake`, `pizza`, `pasta`, ...) it returns `unknown`.

The matcher never calls a model, never opens a network connection,
and never reads the database. It is testable in isolation.

## The proactive gate

`proactive_safety_active` is the single boolean that decides whether
the assembled prompt gets a "warn the user" rule or a "do not
proactively warn" rule. It is true iff:

- the current turn is a food purchase (`food_context.active`), **and**
- at least one entry in `food_compatibility.items` has `verdict === 'conflict'`.

PSF presence alone is not enough. A restriction that the matcher
cannot rule on stays visible in the pack but does not trigger a
warning.

## Person isolation

Two mechanisms keep other people's restrictions out of a given
purchase turn:

1. **PSF is built from the current turn's resolved people only** (in
   the multi-turn continuity case, from the traversed relatives of the
   inherited anchor). The owner's own facts are only included when the
   owner is explicitly the target — either by name, or by first-person
   reference like `"for me"`.
2. **The proactive rule text explicitly forbids citing HARD_FACTS.**
   The owner's allergies live in `[HARD_FACTS]` for other purposes;
   the assembled proactive rule says the model must warn only from the
   confirmed-conflict list rendered just above it.

Both together mean that when someone buys fish for Clara, Alice's
shellfish allergy does not appear in Clara's PSF, does not appear in
`food_compatibility`, and cannot activate the proactive gate.

## Multi-turn continuity

`food_context.detectFoodContext` looks back at most one previous user
turn. Carry-over from the prior turn requires an explicit
continuation marker in the current turn (`and`, `also`, `too`, `as
well`). A topic switch (`"What is the weather?"`) does not inherit
the prior food domain.

When the anchor comes from the prior turn (`continuityAnchor`), it is
used **only** for relationship traversal. Its own PSF is not
resurfaced in the current turn. This means a prior turn's purchase
target does not re-warn under a follow-up like `"And for her children
too."` — each child keeps its own facts.

## What is disabled in the public demo

- `sections/rag_evidence.js` is an explicit disabled envelope.
  Vector retrieval requires an embedding backend and a separate
  ingestion pipeline; both are excluded from this focused snapshot.
- `sections/calendar_context.js`, `sections/reminders.js`,
  `sections/finance_context.js`, `sections/property_context.js`,
  `sections/activities_context.js`, `sections/health_context.js`,
  `sections/memory_facts.js`, and `sections/uploaded_files.js` all
  produce empty envelopes in the demo — the schema shape is kept so
  the pack still validates, but there is no data to display.
- Production coupling to timezone-derived "today" is removed. The
  demo runner passes an explicit `todayStr`.

## What is preserved

- The full food-safety path: detector, matcher, prompt-assembler
  additions, PSF isolation, multi-turn continuity, targeted
  relationship traversal.
- The strict joi schema.
- Deterministic ordering for `person_safety_facts.items`.
- The exact assembled-prompt shape used in production for the food
  route.

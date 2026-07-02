# Data flow

The following Mermaid diagram traces one demo query end-to-end.
The three scenarios in `demo/run_demo.js` traverse the same graph;
they differ only in the query text and in which decision branches
fire.

```mermaid
flowchart TD
    U["User message<br/>e.g. &quot;Buy a peanut cake for Clara.&quot;"]

    U --> ID["intent_detector<br/>classify request kind"]
    U --> FC["food_context<br/>purchase verb + food vocab?<br/>continuation marker?"]
    U --> MP["mentioned_people<br/>exact-name resolution"]

    MP --> TT["targeted_social_traversal<br/>group refs → connected relatives"]

    subgraph Seed["Synthetic seed (in-memory SQLite)"]
        direction LR
        E["entities (PERSON)<br/>Alice / Bob / Clara"]
        B["owner_bios<br/>Alice: shellfish"]
        R["relationships<br/>parent-child, spouse"]
    end

    Seed -.read.-> MP
    Seed -.read.-> TT
    Seed -.read.-> PSF

    FC --> Domain{"food_context.active?"}
    Domain -- yes --> PSF["person_safety_facts<br/>allergies + dietary restrictions<br/>for the current-turn targets"]
    Domain -- no  --> Empty["PSF empty → matcher skipped"]

    PSF --> FCOMP["food_compatibility<br/>deterministic matcher per<br/>(person, restriction, food-text)"]
    FCOMP --> Verdict{"any verdict=&#39;conflict&#39;?"}
    Verdict -- yes --> Gate["proactive_safety_active = true"]
    Verdict -- no  --> NoGate["proactive_safety_active = false"]

    Gate --> PA["prompt_assembler<br/>+ confirmed-conflict rule<br/>+ conflict list header"]
    NoGate --> PA2["prompt_assembler<br/>+ no-conflict suppression rule<br/>(when PSF is non-empty)"]

    PA --> OUT["Assembled prompt →<br/>ready to send to a model"]
    PA2 --> OUT

    classDef store fill:#eef,stroke:#88a,stroke-width:1px;
    class E,B,R store;
```

## Key invariants surfaced by the diagram

- Every arrow into `PSF` is a read. Nothing in this pipeline writes to
  the seed. In production this is enforced by the DAL; in the demo it
  is enforced by never calling a mutating method after `seed()`.
- The proactive gate depends on the matcher's verdict, not on PSF
  presence. A restriction the matcher cannot rule on stays visible in
  the pack but does not trigger a warning.
- The person-safety facts consumed by the matcher are the current
  turn's targets only. When the anchor comes from the previous turn
  via `continuityAnchor`, its own PSF is deliberately not surfaced in
  this turn — see `ARCHITECTURE.md`, section "Multi-turn continuity".

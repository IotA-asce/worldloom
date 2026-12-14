# V0 results — First Settlement

The honest record of the V0 target: five persistent autonomous agents establish
a self-sustaining settlement. Everything below comes out of two artifacts that
anyone can regenerate — the acceptance suite (`test/v0-acceptance.test.ts`) and
a thirty-day soak of the shipped demo scenario — plus a plain list of what
still goes wrong.

```
npm test                                                    # 629 tests, 7 §35 criteria
npm run dev -- run --config scenarios/first-settlement.yaml # the soak, ~10 minutes, $0
```

The soak ran at commit `dcba029`, seed 3, fake environment, heuristic provider:
**no model calls, no API key, no spend.** That is deliberate — the demo must
prove the simulation, not the budget (requirement: LLM-dependent tests avoid
live paid calls). The Anthropic provider is the upgrade path, not the
requirement.

For the later before-and-after run on the same scenario, see the
[30 November foraging comparison](foraging-soak-comparison.md).

## The success criteria (§35), each with its evidence

| Criterion | Where it is proven |
|---|---|
| Five settlers alive and working through several days | acceptance: *keeps five settlers alive and working*; soak: 5 of 5 alive on day 30, 31,624 events |
| A settlement founded, a structure standing in it | acceptance: *founds a settlement and verifies a structure stands*; soak: Aurelian Reach with shelter, storage and farm, all `complete` |
| Division of labour, not five identical workers | acceptance: *divides labour*; soak: 847 `assist_agent`, 1,497 `explore_region`, 412 `find_food` completions spread across roles |
| Knowledge spreads by being told; the past is remembered | acceptance: *spreads knowledge by being told*; soak: 967 messages, 3,966 memories consolidated to 141 living |
| Recovery from failure, not repetition forever | acceptance: *recovers from failure*; soak: replans replace abandoned goals (see the failure table — every chronic failure has a recovery path) |
| Survives a restart with history intact | acceptance: *survives a restart* (a real file-database kill-and-resume) |
| A chronicle grounded entirely in the event ledger | acceptance: *produces a chronicle grounded entirely in the event ledger*, including a fabricated sentence the verifier rejects; soak: `worldloom chronicle --generate` below |

The acceptance suite runs all seven against **one shared 800-round world**,
because the criteria are about the same run: the agents who divide labour are
the ones who remember, replan, and survive the restart.

## The thirty-day soak, in numbers

| | |
|---|---|
| Days simulated | 30 (720,000 ticks) |
| Events in the ledger | 31,624 |
| Decisions | 4,419 — all rule-based |
| Messages between agents | 967 |
| Memories | 3,966 recorded, 141 living after consolidation |
| Places explored | 2,290 across 1,574,856 blocks surveyed |
| Structures | shelter (−148, 72, −128), storage (−92, 70, −22), farm (−96, 70, −13) — three distinct sites, all day 0, all verified complete |
| Settlement stores at day 30 | 1,546 wood · 175 stone · 70 soil · 7,102 food |
| Cost | $0.00 — `worldloom costs` reports "no model calls" |

Goal outcomes over the month:

| kind | completed | abandoned |
|---|---:|---:|
| seek_shelter | 917 | 26 |
| explore_region | 1,497 | 0 |
| assist_agent | 847 | 0 |
| find_food | 412 | 568 |
| gather_resource | 27 | 6 |
| build_structure | 3 | 4 |
| rest | 77 | 0 |

## The chronicle the soak produced

`worldloom chronicle --generate`, unedited:

> **Day 0: the first day** — the settlement of Aurelian Reach was founded at
> (−64, 70, −48)… Arun completed the shelter at (−148, 72, −128) on day 0, for
> somewhere safe to sleep. Arun completed the storage at (−92, 70, −22) on day
> 0, for keeping the settlement's supplies. Sam completed the farm at
> (−96, 70, −13) on day 0, for growing food.
>
> **Day 30: work finished** — Mira reworked their plan into 6 step(s) on day
> 30: I cannot reach it from here… Arun asked for help with find food on day
> 30: no food visible within 80 blocks.

Every name, place, date and deed resolves to real rows in the event ledger —
that is the chronicle's one non-negotiable rule, and the verifier test feeds it
a fabricated sentence to prove the rejection path works.

## What still goes wrong — the honest list

- **Foraging churns.** 568 of 604 abandoned goals are `find_food`, failing
  ~22 times a day, every day, on `RESOURCE_UNAVAILABLE` — "no food visible
  within 80 blocks". The settlers eat out the land around the settlement and
  the search widens noisily instead of rotating through known grounds. Nobody
  starves (7,102 food in store), but a fifth of all decisions are spent
  re-answering "where did the berries go". This is the clearest V1 target.
  A 22 November follow-up makes `find_food` consume already-carried personal
  food before searching again. Fake-environment tests verify the live ledger
  debit, hunger restoration and spending event, including partial supplies.
  At that point empty-inventory foraging/retries remained unchanged. This was a
  bounded food-flow improvement, not foraging-ground rotation or a new month-long comparison;
  the historical soak figures above remain unchanged.
  A 24 November follow-up lets an empty-handed agent use its own confident food
  memory on the first attempt: travel to that source, harvest with existing world
  verification, then eat from the ledger. It no longer requires food to be visible
  within 80 blocks of the starting point. Carried food still takes priority;
  unknown/exhausted beliefs keep local discovery, and later attempts still explore
  fresh ground. Five fake-environment regressions verify actual world removal,
  ledger credit/debit, hunger recovery, empty-source correction and fallback plans.
  This is another bounded food-flow slice: it does not implement rotation among
  multiple grounds, shared-store retrieval, live-adapter scale validation or a
  new month-long comparison. The original soak numbers above remain historical.

  The 25 November implementation can try a second remembered ground. Travel
  and harvest keep the same planned coordinates, and terminal failures are
  read from the goal's persisted plans. A blocked route excludes that ground
  for the current goal without lowering its food belief. An empty harvest
  corrects the original belief coordinate. The third plan uses exploration if
  the agent still has no food. Fake-world tests cover the cap, reopening an
  active plan, and harvesting and eating from the ledger. The existing gap
  between saving a failed plan and inserting its replacement remains. Live
  Minecraft and the effect on the historical foraging rate are still untested.
- **One settler still wedges in terrain pockets.** 27 of the last 50 failures
  are Mira, `PATH_BLOCKED` on the same journey across days 29–30. The router
  escapes dead ends and the replanner abandons and retries — she recovers each
  time and re-wedges later. Rarer than it was (the stall ceiling is now
  progress-aware), not gone.
- **The chronicle is thin after founding.** Two entries cover thirty days:
  the founding flurry crosses the importance bar, steady work does not. Nothing
  invented is the floor, not the ceiling — V1 should tune importance so a
  month of labour reads like more than a footnote.
  A subsequent CLI improvement exposes `chronicle --generate --threshold 0.3
  --cite` for inspecting routine work with ledger citations. Automatic
  importance tuning and a new month-long comparison remain outstanding; the
  original soak results above have not been rerun or replaced.
- **The Minecraft adapter is unproven at this scale.** Every number above is
  from the in-memory environment. The adapter is built and unit-tested against
  a mock bridge, but no thirty-day run has yet executed against a live server;
  R2 (silent fill failures) and R3 (bridge kicks) are mitigations on paper
  until one has. That run is the first item of V1.
- **`build_structure` abandoned 4 times** after the three structures stood —
  duplicate rebuild goals that correctly lost the claim race and stood down.
  Harmless, but the planner should stop proposing what already exists rather
  than abandoning it mid-attempt.

## What the soak fixed along the way

The soak's job was to break things, and it did. The worst was the settlement's
only shelter standing complete and verified while **511 seek_shelter goals died
PATH_BLOCKED against its wall** — the clear step dug a two-block moat around
every build site and the doorway was unclimbable. The fix (siting builds flush
with the ground, refuses ledges, and clearing never digs below the base layer)
is `dcba029`, with regression tests that build the hut and walk in through the
door. This run is the proof: 917 shelter-seek completions against 26 early
abandonments, all of those on days 0–1 before the shelter stood.

## 9 December — cooldown after repeated unreachable remembered food sites

The 30-day seed-3 fake-world run was repeated at the 8 December diagnostic base
(`0fe7778`) with the heuristic provider and a fresh temporary SQLite database:
35,760 events and 2,171 `travel_to` `PATH_BLOCKED` failures overall; 2,015
occurred during `find_food`. No paid model calls or live Minecraft bridge were
used. Of the food-route failures, 2,014 were pinned to three remembered food
positions, with 672, 671, and 671 failures respectively across distinct goals. This made repeated unreachable
memory sites a concrete recovery target.

A bounded policy now skips a remembered food site for 24,000 world ticks after
two distinct goals fail to reach it. A same-goal retry counts once; other
agents' failures and stale failures do not count. Route inaccessibility does
not lower the agent's belief that food exists there. The cooldown only affects
construction of a new `find_food` plan; existing within-goal recovery remains.

A five-day seed-3 fake-world run at the feature revision recorded 186 food
route failures versus 218 in days 0–4 of the baseline (about 14.7% fewer).
Failures at two of the three former pockets fell from 73 to 8 and 72 to 6; the
third fell from 72 to 62. New pockets appeared, and 45 failures had no explicit
coordinate target because resource-targeted movement is not represented in the
failure context. This is a measured reduction, not a terrain fix: the route
policy still needs broader evidence and live Minecraft traversal remains
unverified. Both runs used the fake environment and heuristic provider; cost
was $0.

## 14 December — target context for resource-route failures

A fresh seed-3 30-day fake-world run at `7767daa` completed at day 30 / tick
720,120 with 1,987 travel `PATH_BLOCKED` events, all attributed to Mira. The
heuristic run made zero model calls. Of the failures, 1,710 had a coordinate in
the structured context and 277 did not. All 277 missing coordinates came from
`resource` travel targets (256 during `find_food`, 21 during `gather_resource`).
The failure detail still contained the resolved destination; 255 of the 277
repeated at `(-79, 71, -39)`. This was an observability gap, not an absent
route destination.

Travel failures now retain the resolved coordinate on the optional
`ActionFailure.resolvedTarget` field and copy it into the existing optional
`action_failed.context.target`. Environment observations remain intact. This is
diagnostic only: route selection and recovery behavior did not change. A fake
resource-target regression confirms the coordinate survives into the event;
all 660 tests, typecheck, and build pass. Live Minecraft traversal remains
unverified.

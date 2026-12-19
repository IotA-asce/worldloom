# First Settlement foraging comparison

This experiment checks the combined effect of eating carried food, visiting
one remembered food site, and trying a second remembered site after a terminal
failure. It uses a fresh baseline and preserves the [historical V0
soak](results.md).

## Method

Both runs used Node 24.11.1, an independent empty SQLite database, and the
unchanged First Settlement fixture at `scenarios/first-settlement.yaml`. The
fixture uses five agents, seed 3, 30 days, the fake environment and the
heuristic provider. Both runs used zero model calls. The baseline was
`d591fff7a277c1b8470fc127f5fb2fa0cdfdca92`, immediately before the
three food-flow changes. The comparison revision was
`c9861bd1db2a5da36d9cf684c2586fbd368fc4fd`, after all three.

Run this in a separate checkout of each revision, using a fresh absolute
database path for each run.

```sh
npm ci
npm run build
node --no-warnings=ExperimentalWarning dist/cli/index.js run \
  --config scenarios/first-settlement.yaml --db /path/to/fresh-soak.db
```

Food goal counts come from `goals` where `kind = 'find_food'`. The abandonment
rate divides abandoned goals by completed and abandoned goals. Open goals at
the cutoff are listed separately. Blocked travel counts come from
`action_failed` events with action `travel_to` and failure kind `PATH_BLOCKED`.
These are recorded failures and may include retries. Food eaten comes from
`resource_spent` events with reason `eating`.

## Results at day 30

| Ledger measure | Before the three changes | After the three changes |
| --- | ---: | ---: |
| Final world tick | 720,160 | 720,080 |
| Food goals completed | 412 | 1,660 |
| Food goals abandoned | 568 | 671 |
| Food goals still open | 8 | 1 |
| Abandonment share of completed and abandoned food goals | 58.0% | 28.8% |
| Food units spent on eating | 1,648 | 6,138 |
| Blocked travel events | 1,682 | 2,171 |
| Food-critical events | 1 | 1 |
| Settlers alive | 5 of 5 | 5 of 5 |
| Completed structures | Farm, shelter, storage | Farm, shelter, storage |
| Heuristic decisions | 4,419 | 5,789 |
| Model calls and cost | 0, $0.00 | 0, $0.00 |

The updated run completed four times as many food goals, and the abandonment
share fell by 29.2 percentage points. It also abandoned 103 more food goals
and recorded 489 more blocked travel events. All blocked travel events in
both runs were attributed to Mira. The updated ledger stored 716 food goals
whose first plan and first replacement targeted different remembered
harvest coordinates. This count describes plans and does not establish that
the second site was reached or harvested.

Both simulations stopped at the first round that reached day 30, so the
world tick can exceed 720,000. The baseline reproduced the historical food
goal counts and total event count of 31,624. The updated run logged 35,760
events. This is one seed and measures the three changes together. It does
not isolate any one change or establish an effect in live Minecraft. Terrain
recovery was addressed by the separate December 9 slice. Shared-store food
retrieval was added on December 18; its behavior in the default scenario is
measured in the follow-up below.

## Shared-store retrieval comparison — 19 December

This follow-up isolates the retrieval feature by comparing the revision just
before it with the merged feature revision. Both runs used Node 26.5.0, the
same First Settlement YAML (five agents, seed 3, 30 days), fresh independent
SQLite databases, the fake environment and heuristic reasoning. No Minecraft
bridge or paid model was used. The two local processes ran concurrently, so
these are outcome counts, not a wall-clock performance comparison.

| Measure | Before (`8691b45`) | With retrieval (`c85d535`) |
|---|---:|---:|
| Final day / world tick | 30 / 720,120 | 30 / 720,120 |
| Food goals completed / abandoned / open | 1,643 / 610 / 1 | 1,643 / 610 / 1 |
| Food units eaten / eating events | 6,051 / 1,643 | 6,051 / 1,643 |
| Travel `PATH_BLOCKED` events | 1,987 | 1,987 |
| Food-goal travel `PATH_BLOCKED` events | 1,831 | 1,831 |
| Food-critical events | 0 | 0 |
| Settlers alive (health > 0) | 5 / 5 | 5 / 5 |
| Structures | farm, shelter, storage | farm, shelter, storage |
| Decisions / events | 5,673 / 34,788 | 5,673 / 34,788 |
| Model calls / cost | 0 / $0.00 | 0 / $0.00 |

The default scenario did **not exercise** `withdraw_food`. In both databases,
the only `resource_withdrawn` event transfers `{wood: 60, stone: 25}` for
construction. The only `resource_deposited` events carry wood or stone, and
the settlement's final food balance is zero. Thus the aggregate results are
identical because communal food was never stocked; they do not show that the
new action has no effect when shared food is available. The dedicated action
test covers that case by seeding synthetic communal inventory and verifying
the transfer and consumption events.

The command used for each revision was:

```sh
node --no-warnings=ExperimentalWarning dist/cli/index.js run \
  --config scenarios/first-settlement.yaml --db /tmp/<revision>.db
```

The DBs were queried read-only for day/tick, `find_food` goal states, eating
events and quantities, blocked travel (joined to its goal), deposits and
withdrawals, agent health, completed structure types, decision/event totals,
and `llm_calls`. This is one synthetic seed; it does not establish live
Minecraft behavior, population effects, or a multi-seed average. The next
useful simulation needs an explicit communal-food stock path if we want the
default scenario to exercise shared retrieval.

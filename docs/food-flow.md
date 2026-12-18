# Food flow

Food is tracked in the same resource ledger as building materials. A `find_food`
goal follows this order:

1. Eat food already carried by the agent.
2. If the agent has no food and the founded settlement's shared store contains
   food, withdraw at most four units and eat them.
3. If the shared store has no food, try a remembered food source, then use the
   existing fresh-ground search and bounded retry plan.

The communal withdrawal transfers resources from the settlement ledger to the
agent ledger and records `resource_withdrawn`. Eating then debits the agent and
records `resource_spent`. Both steps use existing verified balances; they do not
create resources. A stale plan cannot overdraw the store: the executor clamps a
meal to the live balance and fails without mutation if the store is empty.

This is deterministic and works with the fake environment. Live Minecraft
foraging and long-run population effects still require separate validation.

/**
 * Goal selection and plan construction.
 *
 * The division of labour between model and code is the point of this file:
 *
 *  - **Choosing** a goal can use the model, because weighing hunger against a
 *    half-built shelter against a rumour of iron is judgement.
 *  - **Planning** a chosen goal is deterministic. There is no interesting
 *    freedom in "to gather wood, find wood then harvest it", and a model asked
 *    to emit those steps would only occasionally invent an invalid one.
 *
 * So `selectGoal` is model-gated with a rule fallback, and `buildPlan` is plain
 * code (requirement 4).
 */

import { z } from 'zod';
import type { Agent } from '../agents/agent.ts';
import {
  hasCriticalNeed,
  mostPressingNeed,
  needPressures,
  shelterDeadlineApproaching,
  NEED_CONCERN,
} from '../agents/needs.ts';
import type { AgentId, GoalId, IdFactory, PlanId } from '../core/ids.ts';
import {
  bundleGet,
  bundleShortfall,
  expandRegion,
  floorPosition,
  horizontalDistance,
  positionKey,
  region as makeRegion,
  RESOURCE_KINDS,
  type Position,
  type ResourceBundle,
  type ResourceKind,
  type WorldTime,
} from '../core/world.ts';
import { costOf, findBlueprint } from '../civilization/blueprints.ts';
import { asGoalChoice, type WorkRecommendation } from '../civilization/coordination.ts';
import { STRUCTURE_SEQUENCE } from '../civilization/settlement.ts';
import type { KnownResource } from '../memory/types.ts';
import { GOAL_KINDS, type Goal, type GoalParams } from './goal.ts';
import { makeStep, type ActionParams, type Plan, type PlanStep } from './plan.ts';

/** Everything goal selection is allowed to see. Assembled deliberately small —
 *  this is what gets rendered into a prompt (requirement 29). */
export interface PlanningContext {
  readonly agent: Agent;
  readonly time: WorldTime;
  /** The agent's own beliefs — never another agent's (ADR-0007). */
  readonly knownResources: readonly KnownResource[];
  readonly knownShelter: Position | null;
  readonly settlementCenter: Position | null;
  /** What the agent is carrying. */
  readonly carrying: ResourceBundle;
  /** Recent memories retrieved for this decision. */
  readonly memories: readonly string[];
  /** What other agents are already working on, by goal kind. Used for the
   *  division-of-labour check — not for reading their private state. */
  readonly claimedWork: readonly string[];
  /** Structures the settlement already has. */
  readonly existingStructures: readonly string[];
  /** The settlement's shared store, or null when nothing is founded yet. Public
   *  by definition, so reading it is not reaching into anyone's private state. */
  readonly sharedStore: ResourceBundle | null;
  /**
   * The settlement work this agent should take on, already weighed against the
   * public claims of everyone else (requirement 18). Null when there is no
   * settlement yet, in which case the agent falls back to its own judgement.
   */
  readonly work: WorkRecommendation | null;
  readonly sheltered: boolean;
  readonly hostilesNearby: number;
}

/** What a goal-selection decision looks like. Flat and closed, so the model has
 *  the smallest possible chance of producing something unusable. */
export const GoalChoiceSchema = z.object({
  goal: z.enum(GOAL_KINDS),
  reason: z.string().min(1).max(300),
  priority: z.number().min(0).max(1),
  /** For gather_resource / find_food. */
  resource: z.enum(RESOURCE_KINDS).nullable(),
  quantity: z.number().int().min(1).max(512).nullable(),
  /** For build_structure — a blueprint name. */
  blueprint: z.string().nullable(),
});

export type GoalChoice = z.infer<typeof GoalChoiceSchema>;

// ── Rule-based goal selection ───────────────────────────────────────────────

/**
 * The deterministic answer, used as the fallback for every goal-selection call
 * and as the whole implementation when running without a model.
 *
 * Ordering reflects requirement 7: a critical need beats anything, an
 * approaching night without shelter beats ordinary work, and only then does the
 * agent do something useful with its day.
 */
export function ruleGoalChoice(context: PlanningContext): GoalChoice {
  const { agent, time } = context;

  const pressing = mostPressingNeed(agent.needs);

  if (pressing !== null && pressing.critical) {
    switch (pressing.kind) {
      case 'food':
        return {
          goal: 'find_food',
          reason: 'I am starving and must eat before anything else',
          priority: 1,
          resource: 'food',
          quantity: 6,
          blueprint: null,
        };
      case 'energy':
        return {
          goal: 'rest',
          reason: 'I am exhausted and cannot work',
          priority: 0.9,
          resource: null,
          quantity: null,
          blueprint: null,
        };
      case 'safety':
      case 'shelter':
        return shelterGoal(context, 'I am in danger with nowhere safe to be');
      case 'social':
        break;
    }
  }

  // Night is coming and there is nowhere to sleep — the deadline case.
  if (shelterDeadlineApproaching(time.phase, agent.needs)) {
    return shelterGoal(context, 'night is closing in and I have no shelter');
  }

  if (agent.needs.food <= NEED_CONCERN) {
    return {
      goal: 'find_food',
      reason: 'I am getting hungry',
      priority: 0.6,
      resource: 'food',
      quantity: 6,
      blueprint: null,
    };
  }

  // Survival is handled, so what the settlement needs is the question now — and
  // coordination has already scored the unclaimed roles against this agent's
  // skills. This is what stops five settlers each building their own shelter.
  //
  // Only a *project* role is authoritative. Coordination's `solo` fallbacks mean
  // "there is no settlement work on offer", which is the absence of an answer
  // rather than an answer — deferring to it there would leave an agent
  // exploring forever while the settlement had no shelter, because exploring is
  // always available and never fails.
  if (context.work !== null && context.work.kind === 'project') {
    return asGoalChoice(context.work);
  }

  const shelterExists = context.existingStructures.includes('shelter');
  if (!shelterExists && !context.claimedWork.includes('build_structure')) {
    return shelterGoal(context, 'the settlement still has no permanent shelter');
  }

  // Build toward the next structure the settlement lacks, gathering first when
  // the materials are short.
  const wanted = nextStructure(context.existingStructures);
  if (wanted !== null) {
    // The personal answer to "the settlement needs X" is "I gather for it" only
    // when the shared store hasn't already covered it. All five settlers chasing
    // the same shortfall at once is how a thirty-day run ended with 148,000 wood
    // and one hut: the colony has a wood problem, not a shelter problem.
    const sharedMissing =
      context.sharedStore === null
        ? null
        : RESOURCE_KINDS.find((kind) => bundleShortfall(costOf(wanted), context.sharedStore!)[kind]! > 0);

    const shortfall = bundleShortfall(costOf(wanted), context.carrying);
    const missing = RESOURCE_KINDS.find((kind) => (shortfall[kind] ?? 0) > 0);
    if (missing !== undefined && sharedMissing !== null) {
      return {
        goal: 'gather_resource',
        reason: `the ${wanted} needs ${String(shortfall[missing])} more ${missing}`,
        priority: 0.55,
        resource: missing,
        quantity: Math.min(256, shortfall[missing] ?? 1),
        blueprint: null,
      };
    }
    if (!context.claimedWork.includes(`build:${wanted}`)) {
      return {
        goal: 'build_structure',
        reason: `we have the materials for a ${wanted}`,
        priority: 0.6,
        resource: null,
        quantity: null,
        blueprint: wanted,
      };
    }
  }

  // Nothing the settlement needs and nothing pressing: take coordination's solo
  // suggestion if it has one, since it weighed foraging and helping against
  // exploring, and fall back to exploring otherwise.
  if (context.work !== null) return asGoalChoice(context.work);

  // Exploring is how the settlement learns about its surroundings at all.
  // Curious agents prefer this more strongly.
  return {
    goal: 'explore_region',
    reason: 'there is more of this land to learn',
    priority: 0.25 + agent.personality.curiosity * 0.2,
    resource: null,
    quantity: null,
    blueprint: null,
  };
}

function shelterGoal(context: PlanningContext, reason: string): GoalChoice {
  // A shelter that already stands answers the need directly: go inside. The
  // need only fires at night or in danger (by day an unsheltered settler sits
  // at 0.5, above concern), and being inside eases it — so this sends settlers
  // home to sleep, not into a huddle. What it must never do is build a second
  // hut: every dusk used to re-site a fresh shelter near the centre and wipe
  // the standing walls with clear_site to make room for it — a nightly
  // demolition of the settlement's only shelter, recorded as construction.
  if (context.existingStructures.includes('shelter') || context.knownShelter !== null) {
    return {
      goal: 'seek_shelter',
      reason,
      priority: 0.85,
      resource: null,
      quantity: null,
      blueprint: null,
    };
  }

  // Someone else has already taken on building a roof. Supplying them beats
  // starting a rival hut on the same flat patch: five settlers who each answer
  // "I need shelter" with "so I shall build one" spend the run fighting over the
  // same ground, which is what a 400-round run did — 44 of its last 50 failures
  // were settlers colliding on one reservation.
  const someoneIsBuilding = context.claimedWork.some(
    (claim) => claim === 'build_structure' || claim.startsWith('build:'),
  );

  const cost = costOf('small_shelter');
  const shortfall = bundleShortfall(cost, context.carrying);
  const missing = RESOURCE_KINDS.find((kind) => (shortfall[kind] ?? 0) > 0);

  // Wanting shelter and being able to build it are different things; if the
  // materials aren't there, the honest goal is to go and get them.
  if (missing !== undefined) {
    return {
      goal: 'gather_resource',
      reason: `${reason}, and I need ${String(shortfall[missing])} more ${missing} to build one`,
      priority: 0.85,
      resource: missing,
      quantity: Math.min(256, shortfall[missing] ?? 1),
      blueprint: null,
    };
  }

  if (someoneIsBuilding) {
    // Gather toward the cost and put it in the shared store — help that is an
    // outcome, not a sentiment. A bare "deposit what you're carrying" goal was
    // tried here and does nothing: it fires only when the agent is already
    // carrying the cost (the gather case returns earlier), and the deposit
    // executor only hands materials to a project this agent has *claimed*, which
    // it hasn't. So the useful version of this choice is the gather version.
    if (context.settlementCenter !== null) {
      const gathering = RESOURCE_KINDS.find((kind) => bundleGet(context.carrying, kind) > 0);
      if (gathering !== undefined) {
        return {
          goal: 'gather_resource',
          reason: `${reason}, and someone is already building one — better to stock the shared store than to compete`,
          priority: 0.8,
          resource: gathering,
          quantity: Math.min(256, Math.max(24, bundleGet(context.carrying, gathering))),
          blueprint: null,
        };
      }
    }
    return {
      goal: 'assist_agent',
      reason: `${reason}, and someone is already building one — better to offer help than to compete`,
      priority: 0.8,
      resource: null,
      quantity: null,
      blueprint: null,
    };
  }

  return {
    goal: 'build_structure',
    reason,
    priority: 0.85,
    resource: null,
    quantity: null,
    blueprint: 'small_shelter',
  };
}

/**
 * The next thing a settlement of this maturity should have.
 *
 * The ordering lives in `civilization/settlement.ts` so projects and this
 * fallback cannot disagree about what the settlement needs next.
 */
function nextStructure(existing: readonly string[]): string | null {
  for (const step of STRUCTURE_SEQUENCE) {
    if (!existing.includes(step.type)) return step.blueprint;
  }
  return null;
}

// ── Turning a choice into a goal ────────────────────────────────────────────

/**
 * Normalise a choice into typed goal params, filling in anything the model left
 * out. A model that picks `gather_resource` without naming a resource gets a
 * sensible one rather than an invalid goal.
 */
export function goalFromChoice(
  choice: GoalChoice,
  context: PlanningContext,
  ids: IdFactory,
): Goal {
  const base = {
    id: ids.next('goal') as GoalId,
    agentId: context.agent.id,
    state: 'proposed' as const,
    priority: choice.priority,
    reason: choice.reason,
    parentGoalId: null,
    createdAtDay: context.time.day,
    createdAtTicks: context.time.totalTicks,
    resolvedAtTicks: null,
    outcome: null,
  };

  switch (choice.goal) {
    case 'gather_resource':
      return {
        ...base,
        kind: 'gather_resource',
        params: {
          resource: choice.resource ?? 'wood',
          quantity: choice.quantity ?? 16,
        },
      };
    case 'build_structure': {
      const blueprint =
        choice.blueprint !== null && findBlueprint(choice.blueprint) !== null
          ? choice.blueprint
          : 'small_shelter';
      return {
        ...base,
        kind: 'build_structure',
        params: {
          structureType: blueprint,
          blueprint,
          ...(context.settlementCenter !== null ? { site: context.settlementCenter } : {}),
        },
      };
    }
    case 'find_food':
      return { ...base, kind: 'find_food', params: { quantity: choice.quantity ?? 6 } };
    case 'seek_shelter':
      return { ...base, kind: 'seek_shelter', params: {} };
    case 'rest':
      return { ...base, kind: 'rest', params: { untilEnergy: 0.9 } };
    case 'explore_region': {
      const from = context.agent.position;
      // A ring outward from where the agent stands, so exploring genuinely
      // means going somewhere it hasn't been.
      const region = makeRegion(
        { x: from.x - 96, y: from.y - 32, z: from.z - 96 },
        { x: from.x + 96, y: from.y + 32, z: from.z + 96 },
      );
      return { ...base, kind: 'explore_region', params: { region } };
    }
    case 'deposit_resources':
      return { ...base, kind: 'deposit_resources', params: {} };
    case 'share_knowledge':
      return {
        ...base,
        kind: 'share_knowledge',
        params: { toAgentId: context.agent.id, subject: 'discoveries' },
      };
    case 'assist_agent':
      return {
        ...base,
        kind: 'assist_agent',
        params: {
          // Whoever actually asked for help, when coordination named someone.
          agentId: context.work?.targetAgentId ?? context.agent.id,
          with: context.work?.role === 'assist' ? 'what they asked for' : 'their current work',
        },
      };
  }
}

// ── Deterministic plan construction ─────────────────────────────────────────

/** How many plans a goal gets before it is not worth pursuing. */
export const MAX_PLAN_ATTEMPTS = 3;

/**
 * Build the plan for a goal. No model involved — the steps for a given goal kind
 * are not a judgement call.
 *
 * `attempt` is the number of plans this goal has already had. It matters: a
 * replan that reproduces the plan that just failed loops forever, so later
 * attempts prepend a leg that changes the agent's situation — going somewhere
 * else before looking again, which is what a person would do.
 */
export function buildPlan(
  goal: Goal,
  context: PlanningContext,
  ids: IdFactory,
  attempt = 0,
  excludedFoodBeliefs: ReadonlySet<string> = new Set(),
): Plan {
  const steps = stepsFor(goal, context, attempt, excludedFoodBeliefs);
  return {
    id: ids.next('plan') as PlanId,
    goalId: goal.id,
    agentId: goal.agentId,
    steps: steps.map((step, index) => ({ ...step, index })),
    currentStep: 0,
    state: 'active',
    createdAtTicks: context.time.totalTicks,
    revision: attempt,
  };
}

function stepsFor(
  goal: Goal,
  context: PlanningContext,
  attempt: number,
  excludedFoodBeliefs: ReadonlySet<string>,
): PlanStep[] {
  switch (goal.kind) {
    case 'gather_resource': {
      const params = goal.params as GoalParams['gather_resource'];
      const known = nearestKnown(context, params.resource);
      const steps: PlanStep[] = [];

      // Looking in the same place again cannot find what wasn't there. Each
      // further attempt walks to fresh ground first, in a different direction.
      if (known === null && attempt > 0) {
        steps.push(
          makeStep(0, 'travel_to', {
            target: { kind: 'position', position: explorationTarget(context, attempt) },
          }),
          makeStep(0, 'survey_area', { region: surroundings(context), resolution: 4 }),
        );
      }

      // Only look if the agent doesn't already know where to go — an agent that
      // remembers a forest shouldn't re-survey for one.
      if (known === null) {
        steps.push(makeStep(0, 'locate_resource', { resource: params.resource, searchRadius: 80 }));
      }
      steps.push(makeStep(0, 'travel_to', { target: { kind: 'resource', resource: params.resource } }));
      steps.push(
        makeStep(0, 'harvest_resource', { resource: params.resource, quantity: params.quantity }),
        // Hand it over. Skipped when the agent holds no claim, so a settler
        // gathering for itself keeps what it found — but a gatherer working a
        // project stops hoarding, which is what funds shared construction.
        makeStep(0, 'deposit_resources', { resource: params.resource }),
      );
      return steps;
    }

    case 'build_structure': {
      const params = goal.params as GoalParams['build_structure'];
      const site = params.site ?? context.settlementCenter ?? context.agent.position;
      // The centre of an established settlement is built on, so "find ground
      // near the camp" stops finding any. Widen the search with each attempt —
      // the storage the colony never finished was always siting onto the shelter
      // it already had, forty blocks at a time.
      return [
        makeStep(0, 'select_site', {
          blueprint: params.blueprint,
          near: site,
          searchRadius: 40 + attempt * 60,
        }),
        makeStep(0, 'travel_to', { target: { kind: 'location', location: 'build_site' } }),
        // Everything from here acts on the ground select_site actually claimed —
        // `site` is only the search anchor. Building on the anchor stacked every
        // structure onto the settlement centre and demolished the standing
        // shelter each time a new goal cleared the centre to rebuild on it.
        makeStep(0, 'reserve_region', { region: siteRegion(site), at: 'build_site' }),
        makeStep(0, 'clear_site', { region: siteRegion(site), at: 'build_site' }),
        makeStep(0, 'place_blueprint', { blueprint: params.blueprint, origin: site, at: 'build_site' }),
        makeStep(0, 'verify_structure', { blueprint: params.blueprint, origin: site, at: 'build_site' }),
        makeStep(0, 'release_region', { region: siteRegion(site) }),
      ];
    }

    case 'find_food': {
      const params = goal.params as GoalParams['find_food'];
      // Satisfy hunger from verified personal inventory before risking another search.
      // The executor checks/debits the live ledger, so a stale plan cannot create food.
      if (bundleGet(context.carrying, 'food') > 0) {
        return [makeStep(0, 'eat', { amount: Math.min(params.quantity, 4) })];
      }
      // The communal store is already verified inventory. Use it before sending
      // an empty-handed settler back into the world to find food again.
      if (context.sharedStore !== null && bundleGet(context.sharedStore, 'food') > 0) {
        return [
          makeStep(0, 'withdraw_food', { quantity: Math.min(params.quantity, 4) }),
          makeStep(1, 'eat', { amount: Math.min(params.quantity, 4) }),
        ];
      }
      // A remembered source may be beyond a local observation. Go there first,
      // as gather_resource does. Until the plan has had its fresh-ground
      // attempts, rank positive-confidence beliefs and aim at one specific
      // position, so a correction lands on the belief that failed.
      // Attempt 2 and later fall through to the existing fresh-ground search.
      const remembered = (attempt === 0 || attempt === 1)
        ? nearestPositiveFood(context, excludedFoodBeliefs)
        : null;
      if (remembered !== null) {
        const at = floorPosition(remembered.position);
        return [
          makeStep(0, 'travel_to', { target: { kind: 'position', position: at } }),
          makeStep(0, 'harvest_resource', {
            resource: 'food',
            quantity: params.quantity,
            from: regionAround(at),
            believedAt: at,
          }),
          makeStep(0, 'eat', { amount: Math.min(params.quantity, 4) }),
        ];
      }
      return [
        ...(attempt > 0
          ? [
              makeStep(0, 'travel_to', {
                target: { kind: 'position', position: explorationTarget(context, attempt) },
              }),
              makeStep(0, 'survey_area', { region: surroundings(context), resolution: 4 }),
            ]
          : []),
        makeStep(0, 'locate_resource', { resource: 'food', searchRadius: 80 }),
        makeStep(0, 'travel_to', { target: { kind: 'resource', resource: 'food' } }),
        makeStep(0, 'harvest_resource', { resource: 'food', quantity: params.quantity }),
        makeStep(0, 'eat', { amount: Math.min(params.quantity, 4) }),
      ];
    }

    case 'seek_shelter': {
      const known = context.knownShelter;
      if (known !== null) {
        return [makeStep(0, 'travel_to', { target: { kind: 'position', position: known } })];
      }
      // No shelter known and none to walk to — this goal cannot be satisfied by
      // travelling, so it fails and the planner picks up a build goal instead.
      return [makeStep(0, 'travel_to', { target: { kind: 'location', location: 'shelter' } })];
    }

    case 'rest': {
      const params = goal.params as GoalParams['rest'];
      return [makeStep(0, 'rest', { untilEnergy: params.untilEnergy })];
    }

    case 'explore_region': {
      const params = goal.params as GoalParams['explore_region'];
      return [
        makeStep(0, 'survey_area', { region: params.region, resolution: 4 }),
        // Walk out to the far edge, so exploring changes where the agent is and
        // therefore what it can see next.
        makeStep(0, 'travel_to', {
          target: { kind: 'position', position: explorationTarget(context, attempt) },
        }),
        makeStep(0, 'survey_area', { region: params.region, resolution: 4 }),
      ];
    }

    case 'deposit_resources':
      return [
        makeStep(0, 'travel_to', { target: { kind: 'location', location: 'storage' } }),
        makeStep(0, 'deposit_resources', {}),
      ];

    case 'share_knowledge': {
      const params = goal.params as GoalParams['share_knowledge'];
      return [
        makeStep(0, 'send_message', {
          toAgentId: params.toAgentId,
          content: `I have news about ${params.subject}.`,
        }),
      ];
    }

    case 'assist_agent': {
      const params = goal.params as GoalParams['assist_agent'];
      return [
        makeStep(0, 'send_message', {
          toAgentId: params.agentId,
          content: `Can I help with ${params.with}?`,
        }),
      ];
    }
  }
}

/** The footprint a structure needs, with a margin so agents don't build flush
 *  against each other's walls. */
function siteRegion(origin: Position): { min: Position; max: Position } {
  return expandRegion(
    makeRegion(origin, { x: origin.x + 8, y: origin.y + 5, z: origin.z + 8 }),
    1,
  );
}

/**
 * Somewhere the agent has not already been.
 *
 * Rotated by attempt so successive tries genuinely fan out rather than walking
 * the same line repeatedly — an agent that found no wood to the north should
 * look east next, not north again.
 */
function explorationTarget(context: PlanningContext, attempt = 0): Position {
  const from = context.agent.position;
  const anchor = context.settlementCenter ?? from;
  const outward = Math.atan2(from.z - anchor.z, from.x - anchor.x);
  // A quarter turn per attempt, offset by the agent's own curiosity so five
  // settlers don't all sweep in lockstep.
  const bearing = outward + attempt * (Math.PI / 2) + context.agent.personality.curiosity;
  const reach = 56 + attempt * 24;
  return {
    x: Math.round(from.x + Math.cos(bearing) * reach),
    y: from.y,
    z: Math.round(from.z + Math.sin(bearing) * reach),
  };
}

/** The area around the agent, for a local survey. */
function surroundings(context: PlanningContext): { min: Position; max: Position } {
  const from = context.agent.position;
  return makeRegion(
    { x: from.x - 64, y: from.y - 32, z: from.z - 64 },
    { x: from.x + 64, y: from.y + 32, z: from.z + 64 },
  );
}

function nearestKnown(context: PlanningContext, resource: ResourceKind): KnownResource | null {
  let best: KnownResource | null = null;
  let bestDistance = Infinity;
  for (const known of context.knownResources) {
    if (known.resource !== resource || known.confidence <= 0) continue;
    const distance = horizontalDistance(context.agent.position, known.position);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = known;
    }
  }
  return best;
}

/** The same modest search volume harvestResource builds, so a plan can stay
 *  pinned to one belief instead of letting resolution pick for it. */
function regionAround(p: Position): { min: Position; max: Position } {
  return makeRegion(
    { x: p.x - 12, y: p.y - 6, z: p.z - 12 },
    { x: p.x + 12, y: p.y + 8, z: p.z + 12 },
  );
}

/** Rank personal food beliefs by travel distance, then numerically, skipping
 *  ground the goal already proved barren or unreachable. */
function nearestPositiveFood(
  context: PlanningContext,
  excluded: ReadonlySet<string>,
): KnownResource | null {
  const origin = context.agent.position;
  let best: KnownResource | null = null;
  let bestAt: Position | null = null;
  let bestDistance = Infinity;
  for (const known of context.knownResources) {
    if (known.resource !== 'food' || known.confidence <= 0) continue;
    if (known.agentId !== context.agent.id) continue;
    const at = floorPosition(known.position);
    if (excluded.has(positionKey(at))) continue;
    const distance = horizontalDistance(origin, at);
    if (
      bestAt === null ||
      distance < bestDistance ||
      (distance === bestDistance && comparePosition(at, bestAt) < 0)
    ) {
      bestDistance = distance;
      best = { ...known, position: at };
      bestAt = at;
    }
  }
  return best;
}

function comparePosition(a: Position, b: Position): number {
  if (a.x !== b.x) return a.x - b.x;
  if (a.y !== b.y) return a.y - b.y;
  return a.z - b.z;
}

/** Extract the believed coordinate a harvest step was pinned to, if any. */
function foodBeliefKeyOf(step: PlanStep): string | null {
  if (step.action !== 'harvest_resource') return null;
  const params = step.params as ActionParams['harvest_resource'];
  if (params.resource !== 'food' || params.from === undefined) return null;
  const believedAt = params.believedAt;
  if (believedAt === undefined) return null;
  return positionKey(floorPosition(believedAt));
}

/** Two independent route failures suppress a remembered food site for one Minecraft day. */
export const FOOD_PATH_BLOCKED_GOAL_THRESHOLD = 2;
export const FOOD_PATH_BLOCKED_COOLDOWN_TICKS = 24_000;

function blockedFoodBeliefKeyOf(plan: Plan): string | null {
  const terminal = plan.steps[plan.currentStep];
  if (
    plan.state !== 'failed' ||
    terminal === undefined ||
    terminal.status !== 'failed' ||
    terminal.failure?.kind !== 'PATH_BLOCKED' ||
    terminal.action !== 'travel_to'
  ) return null;
  const params = terminal.params as ActionParams['travel_to'];
  if (params.target.kind !== 'position') return null;
  const next = plan.steps[plan.currentStep + 1];
  const key = next === undefined ? null : foodBeliefKeyOf(next);
  if (key === null || key !== positionKey(floorPosition(params.target.position))) return null;
  return key;
}

/**
 * Food sites another goal tried and could not reach recently. A route failure
 * is about accessibility, not whether the food belief is true; the short
 * cooldown lets another site or local search run before this site is retried.
 */
export function excludedFoodBeliefsFromRecentFailedGoals(
  agentId: AgentId,
  nowTicks: number,
  history: readonly Plan[],
): ReadonlySet<string> {
  const blockedByGoal = new Map<string, Set<GoalId>>();
  const sinceTicks = nowTicks - FOOD_PATH_BLOCKED_COOLDOWN_TICKS;
  for (const plan of history) {
    if (
      plan.agentId !== agentId ||
      plan.createdAtTicks < sinceTicks ||
      plan.createdAtTicks > nowTicks
    ) continue;
    const key = blockedFoodBeliefKeyOf(plan);
    if (key === null) continue;
    const goals = blockedByGoal.get(key) ?? new Set<GoalId>();
    goals.add(plan.goalId);
    blockedByGoal.set(key, goals);
  }
  return new Set(
    [...blockedByGoal.entries()]
      .filter(([, goals]) => goals.size >= FOOD_PATH_BLOCKED_GOAL_THRESHOLD)
      .map(([key]) => key),
  );
}

/** Food beliefs the failed plans for a goal discredited: a barren deposit it
 *  harvested, or a blocked destination it walked to. */
export function excludedFoodBeliefsFromFailedPlans(
  goalId: GoalId,
  history: readonly Plan[],
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const plan of history) {
    if (plan.goalId !== goalId || plan.state !== 'failed') continue;
    const terminal = plan.steps[plan.currentStep];
    if (terminal === undefined || terminal.status !== 'failed' || terminal.failure === null) continue;
    if (terminal.action === 'harvest_resource') {
      if (terminal.failure.kind !== 'RESOURCE_UNAVAILABLE') continue;
      const key = foodBeliefKeyOf(terminal);
      if (key !== null) keys.add(key);
    } else if (terminal.action === 'travel_to') {
      if (terminal.failure.kind !== 'PATH_BLOCKED') continue;
      const params = terminal.params as ActionParams['travel_to'];
      if (params.target.kind !== 'position') continue;
      const next = plan.steps[plan.currentStep + 1];
      if (next === undefined) continue;
      const key = foodBeliefKeyOf(next);
      if (key === null) continue;
      if (key !== positionKey(floorPosition(params.target.position))) continue;
      keys.add(key);
    }
  }
  return keys;
}

// ── Replanning ──────────────────────────────────────────────────────────────

export const RecoverySchema = z.object({
  /** `retry` keeps the plan, `replan` rebuilds it, `abandon` gives up the goal. */
  action: z.enum(['retry', 'replan', 'abandon']),
  reason: z.string().min(1).max(300),
});

export type Recovery = z.infer<typeof RecoverySchema>;

/**
 * The deterministic recovery rule, used as the fallback whenever a plan step
 * fails. Persistent agents try again; the kind of failure decides whether
 * trying again could possibly help.
 */
export function ruleRecovery(
  agent: Agent,
  failureKind: string,
  attempts: number,
  /** Plans this goal has already had. Past the ceiling, the goal is not
   *  achievable from where the agent is and should be given up. */
  planAttempts = 0,
): Recovery {
  if (planAttempts >= MAX_PLAN_ATTEMPTS) {
    return {
      action: 'abandon',
      reason: 'I have tried this several different ways and it is not working',
    };
  }

  // A missing resource or an unaffordable build won't fix itself by repetition —
  // the plan itself was based on a wrong belief.
  if (failureKind === 'RESOURCE_UNAVAILABLE' || failureKind === 'INSUFFICIENT_RESOURCES') {
    return { action: 'replan', reason: 'what I believed about the world was wrong' };
  }
  if (failureKind === 'REGION_RESERVED') {
    return { action: 'replan', reason: 'someone else is working there' };
  }
  if (failureKind === 'PATH_BLOCKED') {
    return { action: 'replan', reason: 'I cannot reach it from here' };
  }
  // Transport trouble is worth another go, if this agent is the persistent sort.
  const patience = 1 + Math.round(agent.personality.persistence * 2);
  if (attempts < patience) {
    return { action: 'retry', reason: 'that may have been bad luck' };
  }
  if (hasCriticalNeed(agent.needs)) {
    return { action: 'abandon', reason: 'I have more urgent problems than this' };
  }
  return { action: 'replan', reason: 'this approach is not working' };
}

/** A compact description of the situation, for a prompt. Kept short on purpose. */
export function describeSituation(context: PlanningContext): string {
  const { agent, time } = context;
  const lines: string[] = [
    `Day ${time.day}, ${time.phase}${time.weather === 'clear' ? '' : `, ${time.weather}`}.`,
    `You are ${agent.name}, ${agent.role}, at ${formatPos(agent.position)}.`,
    `Needs: ${needPressures(agent.needs)
      .map((pressure) => `${pressure.kind} ${Math.round(pressure.value * 100)}%`)
      .join(', ') || 'all comfortable'}.`,
    `Carrying: ${describeBundle(context.carrying)}.`,
  ];

  if (context.knownResources.length > 0) {
    const summary = context.knownResources
      .slice(0, 5)
      .map((known) => `${known.resource} at ${formatPos(known.position)}`)
      .join('; ');
    lines.push(`You know of: ${summary}.`);
  } else {
    lines.push('You know of no resource deposits yet.');
  }

  lines.push(
    context.existingStructures.length > 0
      ? `The settlement has: ${context.existingStructures.join(', ')}.`
      : 'The settlement has no structures yet.',
  );

  if (context.claimedWork.length > 0) {
    lines.push(`Others are already: ${context.claimedWork.join(', ')}.`);
  }
  if (context.hostilesNearby > 0) {
    lines.push(`${context.hostilesNearby} hostile creature(s) nearby.`);
  }
  if (context.memories.length > 0) {
    lines.push(`You remember: ${context.memories.slice(0, 5).join(' ')}`);
  }

  return lines.join('\n');
}

function formatPos(position: Position): string {
  return `(${Math.round(position.x)}, ${Math.round(position.y)}, ${Math.round(position.z)})`;
}

function describeBundle(bundle: ResourceBundle): string {
  const parts = RESOURCE_KINDS.filter((kind) => (bundle[kind] ?? 0) > 0).map(
    (kind) => `${String(bundle[kind])} ${kind}`,
  );
  return parts.length > 0 ? parts.join(', ') : 'nothing';
}

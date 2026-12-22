// BotArena bot strategies.
// Every bot is a pure, deterministic function (state) => integer bid | null.
// No bot reads Math.random or wall-clock time.

export const COST_PER_UNIT = 3;

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

/** Deterministic 32-bit mix for hashing strings/seeds into a PRNG state. */
export function hashSeedToUint32(value) {
  const text = String(value);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** Mulberry32 PRNG factory: returns a function producing floats in [0, 1). */
export function createMulberry32(seedUint32) {
  let state = seedUint32 >>> 0;
  return function nextRandom() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Stateless seeded random float in [0, 1) from duel seed + seat + order coordinates. */
function seededOrderRoll(seed, seat, playing, orderIndex, salt = 0) {
  const key = `${seed}|${seat}|${playing}|${orderIndex}|${salt}`;
  const prng = createMulberry32(hashSeedToUint32(key));
  return prng();
}

function canEnterOrder(state) {
  return state.myCapacity >= state.size && state.ceiling > 3 * state.size;
}

/**
 * Sprint: low-ball volume specialist. Bids near the bottom of the spread (~22%)
 * to win volume fast, firming up toward ~42% only when its capacity ratio runs low.
 */
export function botSprint(state) {
  if (!canEnterOrder(state)) return null;
  const cost = COST_PER_UNIT * state.size;
  const spread = state.ceiling - cost - 1;
  // Bids low for volume (~22% into the spread), only bidding firmer when capacity runs tight.
  const capacityRatio = state.myCapacity / (3 * state.ordersLeft);
  const fraction = capacityRatio < 0.7 ? 0.42 : 0.22;
  const bid = Math.round(cost + 1 + spread * fraction);
  return bid - cost >= 3 ? bid : null;
}

/**
 * Marge: margin-first strategist. Refuses thin margins early and holds out for a
 * large share of the spread between cost and ceiling, softening only when capacity
 * would otherwise go unused late in a playing.
 */
export function botMarge(state) {
  if (!canEnterOrder(state)) return null;
  const cost = COST_PER_UNIT * state.size;
  const spread = state.ceiling - cost - 1;
  const unusedPressure = state.myCapacity / (3.2 * state.ordersLeft);
  const lateSlack = unusedPressure > 0.85 ? 2 : 0;
  const minimumProfit = Math.max(2, 4 - lateSlack);
  if (state.ceiling - cost < minimumProfit) return null;
  const target = Math.round(cost + 1 + spread * (0.52 - lateSlack * 0.08));
  return clamp(target, cost + minimumProfit, state.ceiling);
}

/**
 * Factory for Taktik variants: adapts bid aggressiveness to remaining capacity vs.
 * remaining order demand, opponent capacity, and score position. Parameterised by
 * marginFraction (where in [minBid, ceiling] it aims) and minimumMargin (pass below it).
 */
export function createTaktikBot(params = {}) {
  const marginFraction = params.marginFraction ?? 0.3;
  const minimumMargin = params.minimumMargin ?? 3;
  const scarcityWeight = params.scarcityWeight ?? 0.24;
  const minUnitMargin = params.minUnitMargin ?? 0.8;
  const label = params.label ?? 'Taktik';

  const fn = function taktikStrategy(state) {
    if (!canEnterOrder(state)) return null;
    const cost = COST_PER_UNIT * state.size;
    const minBid = cost + 1;
    const spread = state.ceiling - minBid;
    const minAcceptableProfit = Math.max(1, minimumMargin);

    if (state.ceiling - cost < minAcceptableProfit) return null;

    // Expected capacity demand left, including the current order.
    const expectedDemand = 3.0 * state.ordersLeft;
    const capacityRatio = state.myCapacity / Math.max(1, expectedDemand);

    let fraction = marginFraction;
    // Scarce capacity -> bid higher for margin; surplus capacity -> bid lower for volume.
    fraction += (1 - capacityRatio) * scarcityWeight;
    // Opponent nearly out of capacity -> less competitive pressure, protect margin.
    if (state.opponentCapacity < state.size * 2) fraction += 0.1;
    // Chasing a score deficit late -> sharper bids; protecting a lead -> hold margin.
    const scoreGap = state.myScore - state.opponentScore;
    if (scoreGap < -8 && state.ordersLeft <= 10) fraction -= 0.1;
    if (scoreGap > 12 && state.ordersLeft <= 8) fraction += 0.07;
    if (state.size >= 4 && state.myCapacity <= 8) fraction += 0.08;

    const boundedFraction = clamp(fraction, 0.04, 0.9);
    let desired = Math.round(minBid + spread * boundedFraction);
    desired = clamp(desired, cost + minAcceptableProfit, state.ceiling);

    // Opportunity cost of capacity: when capacity is getting scarce, skip orders
    // whose profit per capacity unit falls below the reservation rate.
    const unitProfit = (desired - cost) / state.size;
    if (capacityRatio < 0.75 && unitProfit < minUnitMargin) return null;
    return desired;
  };
  Object.defineProperty(fn, 'strategyLabel', { value: label });
  return fn;
}

/** Taktik v1: balanced volume-leaning parameterisation (the baseline Taktik). */
export const botTaktik = createTaktikBot({
  label: 'Taktik v1',
  marginFraction: 0.22,
  minimumMargin: 3,
  scarcityWeight: 0.3,
});
export const botTaktikV1 = botTaktik;

/** Taktik v2: margin-heavy parameterisation of the same adaptive strategy. */
export const botTaktikV2 = createTaktikBot({
  label: 'Taktik v2',
  marginFraction: 0.5,
  minimumMargin: 4,
  scarcityWeight: 0.22,
});

/**
 * Zufall-fix: seeded pseudo-random bidder. Its PRNG is derived deterministically
 * from duel seed + seat (+ playing and order index so repeated calls are pure and
 * step-back safe), sometimes passing and otherwise bidding a random valid integer.
 */
export function botZufallFix(state) {
  const cost = COST_PER_UNIT * state.size;
  const minMargin = 4;
  if (state.myCapacity < state.size || state.ceiling < cost + minMargin) return null;
  const seed = state.seed ?? 0;
  const passRoll = seededOrderRoll(seed, state.seat, state.playing ?? 1, state.orderIndex, 'pass');
  if (passRoll < 0.08) return null;
  const minBid = cost + minMargin;
  const width = state.ceiling - minBid + 1;
  const valueRoll = seededOrderRoll(seed, state.seat, state.playing ?? 1, state.orderIndex, 'value');
  const slipRoll = seededOrderRoll(seed, state.seat, state.playing ?? 1, state.orderIndex, 'slip');
  // ~3% unforced slips (at cost or above ceiling) -> engine marks them invalid with reason.
  if (slipRoll < 0.015) return cost;
  if (slipRoll < 0.03) return state.ceiling + 1;
  return minBid + Math.floor(valueRoll * width);
}

botSprint.botId = 'sprint';
botSprint.displayName = 'Sprint';
botMarge.botId = 'marge';
botMarge.displayName = 'Marge';
botTaktik.botId = 'taktik-v1';
botTaktik.displayName = 'Taktik v1';
botTaktikV2.botId = 'taktik-v2';
botTaktikV2.displayName = 'Taktik v2';
botZufallFix.botId = 'zufall-fix';
botZufallFix.displayName = 'Zufall-fix';

export const BOT_REGISTRY = [
  {
    id: 'sprint',
    name: 'Sprint',
    color: '#38bdf8',
    tagline: 'Low-bid volume runner',
    description: 'Bids near the bottom of the spread (~22%) to win volume fast, firming up only when capacity gets tight.',
    strategy: 'Volume-first',
    fn: botSprint,
  },
  {
    id: 'marge',
    name: 'Marge',
    color: '#f59e0b',
    tagline: 'Margin-first holdout',
    description: 'Holds out for high profit per order, relaxing minimum margin only when capacity would go idle.',
    strategy: 'Margin-first',
    fn: botMarge,
  },
  {
    id: 'taktik-v1',
    name: 'Taktik v1',
    color: '#a78bfa',
    tagline: 'Adaptive · target 22% · min margin 3',
    description: 'Baseline Taktik: adapts bid position to remaining capacity vs. orders left, opponent capacity and score gap.',
    strategy: 'Adaptive v1',
    fn: botTaktik,
    params: { marginFraction: 0.22, minimumMargin: 3, scarcityWeight: 0.3 },
  },
  {
    id: 'taktik-v2',
    name: 'Taktik v2',
    color: '#f472b6',
    tagline: 'Adaptive · target 50% · min margin 4',
    description: 'Parameterised variant of Taktik: aims deeper into the price spread and demands margins of at least 4 points.',
    strategy: 'Adaptive v2',
    fn: botTaktikV2,
    params: { marginFraction: 0.5, minimumMargin: 4, scarcityWeight: 0.22 },
  },
  {
    id: 'zufall-fix',
    name: 'Zufall-fix',
    color: '#34d399',
    tagline: 'Seeded pseudo-random (fixed)',
    description: 'Seeded PRNG from duel seed + seat: random bids in [cost + 4, ceiling], 8% pass rate, and 3% invalid-bid slips.',
    strategy: 'Seeded random',
    fn: botZufallFix,
  },
];

export function getBotDefinition(botId) {
  return BOT_REGISTRY.find((entry) => entry.id === botId) ?? null;
}

export function getBotColor(botId) {
  const def = getBotDefinition(botId);
  if (def) return def.color;
  // Deterministic fallback colour for imported custom bot ids.
  const palette = ['#38bdf8', '#f59e0b', '#a78bfa', '#f472b6', '#34d399', '#fb7185'];
  return palette[hashSeedToUint32(botId) % palette.length];
}

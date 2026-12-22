// BotArena deterministic duel engine.
// Pure ES module: no Math.random, no Date, no I/O, no network.

import {
  COST_PER_UNIT,
  createMulberry32,
  getBotDefinition,
  hashSeedToUint32,
} from './bots.js';

export const ORDERS_PER_PLAYING = 30;
export const STARTING_CAPACITY = 24;
export { COST_PER_UNIT };
export const DUEL_SCHEMA = 'botarena.duel.v1';

/** Normalise any numeric seed input to an unsigned 32-bit integer. */
export function normalizeSeed(seed) {
  const n = Number(seed);
  if (!Number.isFinite(n)) return 0;
  return Math.floor(n) >>> 0;
}

/**
 * Generate the fixed 30-order sequence for a duel seed.
 * Each order needs size in 1..5 capacity units and has price ceiling 8..28 points.
 */
export function createOrderSequence(seed) {
  const normalized = normalizeSeed(seed);
  const prng = createMulberry32((normalized ^ 0x9e3779b9) >>> 0);
  const orders = [];
  for (let i = 0; i < ORDERS_PER_PLAYING; i += 1) {
    const size = 1 + Math.floor(prng() * 5);
    const ceiling = 8 + Math.floor(prng() * 21);
    orders.push({
      orderNumber: i + 1,
      orderIndex: i,
      size,
      ceiling,
      cost: size * COST_PER_UNIT,
    });
  }
  return orders;
}

/** Resolve a function, bot id string, or registry entry to { fn, id, name }. */
export function resolveBotSpec(botSpec) {
  if (typeof botSpec === 'function') {
    const id = botSpec.botId || botSpec.name || 'custom-bot';
    const known = getBotDefinition(id);
    return {
      fn: botSpec,
      id,
      name: botSpec.displayName || known?.name || (id === 'taktikStrategy' ? 'Taktik' : id),
    };
  }
  if (typeof botSpec === 'string') {
    const known = getBotDefinition(botSpec);
    if (!known) throw new Error(`Unknown bot id: ${botSpec}`);
    return { fn: known.fn, id: known.id, name: known.name };
  }
  if (botSpec && typeof botSpec === 'object') {
    if (typeof botSpec.fn === 'function') {
      return {
        fn: botSpec.fn,
        id: botSpec.id || 'custom-bot',
        name: botSpec.name || botSpec.id || 'Custom Bot',
      };
    }
    if (typeof botSpec.id === 'string') return resolveBotSpec(botSpec.id);
  }
  throw new Error('runDuel expects a bot function, bot id string, or BOT_REGISTRY entry');
}

/** Validate a single raw bid against cost, ceiling, and capacity rules. */
export function validateBid(rawBid, order, capacityLeft) {
  if (rawBid === null || rawBid === undefined) {
    return {
      rawBid: rawBid === undefined ? null : rawBid,
      bid: null,
      status: 'pass',
      passed: true,
      valid: false,
      invalidReason: null,
    };
  }
  const cost = order.size * COST_PER_UNIT;
  let invalidReason = null;
  if (typeof rawBid !== 'number' || !Number.isInteger(rawBid)) {
    invalidReason = `bid ${String(rawBid)} is not an integer`;
  } else if (rawBid <= cost) {
    invalidReason = `bid ${rawBid} is not above cost ${cost} (3 × ${order.size})`;
  } else if (rawBid > order.ceiling) {
    invalidReason = `bid ${rawBid} exceeds ceiling ${order.ceiling}`;
  } else if (order.size > capacityLeft) {
    invalidReason = `needs ${order.size} capacity, only ${capacityLeft} left`;
  }

  if (invalidReason !== null) {
    return {
      rawBid,
      bid: null,
      status: 'invalid',
      passed: true, // Invalid bids are treated as passes.
      valid: false,
      invalidReason,
    };
  }
  return {
    rawBid,
    bid: rawBid,
    status: 'valid',
    passed: false,
    valid: true,
    invalidReason: null,
  };
}

/** Plain-English explanation of an order outcome for Replay and Arena. */
export function buildOrderWhyLine(seatAName, seatBName, resultA, resultB, winnerSeat, tie, cost, ceiling) {
  const bidLabel = (side, name) => {
    if (side.status === 'pass') return `${name} passed`;
    if (side.status === 'invalid') return `${name} bid ${side.rawBid} (invalid: ${side.invalidReason})`;
    return `${name} bid ${side.bid}`;
  };

  if (winnerSeat === null) {
    if (resultA.status === 'pass' && resultB.status === 'pass' && ceiling <= cost) {
      return `both passed: ceiling ${ceiling} is not above cost ${cost}`;
    }
    if (resultA.status === 'pass' && resultB.status === 'pass') {
      return `both passed — no valid bid on this order (ceiling ${ceiling}, minimum bid ${cost + 1})`;
    }
    return `no valid bid: ${bidLabel(resultA, seatAName)}; ${bidLabel(resultB, seatBName)} — order goes to nobody`;
  }

  const winnerName = winnerSeat === 'A' ? seatAName : seatBName;
  if (tie) {
    return `tie at ${resultA.bid}, Seat A has priority (${winnerName} takes it)`;
  }
  if (resultA.valid && resultB.valid) {
    return `${seatAName} bid ${resultA.bid}, ${seatBName} bid ${resultB.bid} — lowest valid bid wins`;
  }
  const onlySide = resultA.valid ? resultA : resultB;
  const otherLabel = bidLabel(resultA.valid ? resultB : resultA, resultA.valid ? seatBName : seatAName);
  return `${winnerName} bid ${onlySide.bid} and wins; ${otherLabel}`;
}

/** Recursively sort object keys for canonical JSON serialisation. */
function toCanonicalValue(value) {
  if (Array.isArray(value)) return value.map(toCanonicalValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (key === 'hash') continue; // Hash field itself is not part of its own digest.
      out[key] = toCanonicalValue(value[key]);
    }
    return out;
  }
  return value;
}

export function canonicalizeDuelLog(log) {
  return JSON.stringify(toCanonicalValue(log));
}

/** Short 8-character FNV-1a hex digest of the canonical JSON duel log. */
export function hashDuelLog(log) {
  const text = canonicalizeDuelLog(log);
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function safeBotCall(fn, state) {
  try {
    return fn({ ...state, history: state.history.map((h) => ({ ...h })) });
  } catch (err) {
    // Turn an exception into a deterministic invalid bid object via a sentinel string.
    return `__bot_error__:${err instanceof Error ? err.message : String(err)}`;
  }
}

function runOnePlaying(playingNumber, seatABot, seatBBot, orders, seed) {
  let capacityA = STARTING_CAPACITY;
  let capacityB = STARTING_CAPACITY;
  let playingScoreA = 0;
  let playingScoreB = 0;
  const historyA = [];
  const historyB = [];
  const steps = [];

  for (let i = 0; i < orders.length; i += 1) {
    const order = orders[i];
    const ordersLeft = ORDERS_PER_PLAYING - i;
    const stateA = {
      orderIndex: i,
      ordersLeft,
      size: order.size,
      ceiling: order.ceiling,
      cost: order.cost,
      myCapacity: capacityA,
      myScore: playingScoreA,
      opponentCapacity: capacityB,
      opponentScore: playingScoreB,
      seat: 'A',
      seed,
      playing: playingNumber,
      history: historyA,
    };
    const stateB = {
      orderIndex: i,
      ordersLeft,
      size: order.size,
      ceiling: order.ceiling,
      cost: order.cost,
      myCapacity: capacityB,
      myScore: playingScoreB,
      opponentCapacity: capacityA,
      opponentScore: playingScoreA,
      seat: 'B',
      seed,
      playing: playingNumber,
      history: historyB,
    };

    const rawA = safeBotCall(seatABot.fn, stateA);
    const rawB = safeBotCall(seatBBot.fn, stateB);
    const resultA = validateBid(rawA, order, capacityA);
    const resultB = validateBid(rawB, order, capacityB);

    let winnerSeat = null;
    let tie = false;
    if (resultA.valid && resultB.valid) {
      if (resultA.bid < resultB.bid) winnerSeat = 'A';
      else if (resultB.bid < resultA.bid) winnerSeat = 'B';
      else {
        winnerSeat = 'A'; // Fixed seat priority: Seat A wins equal valid bids.
        tie = true;
      }
    } else if (resultA.valid) {
      winnerSeat = 'A';
    } else if (resultB.valid) {
      winnerSeat = 'B';
    }

    const winnerBid = winnerSeat === 'A' ? resultA.bid : winnerSeat === 'B' ? resultB.bid : null;
    const scoreDelta = winnerSeat === null ? 0 : winnerBid - order.cost;
    if (winnerSeat === 'A') {
      capacityA -= order.size;
      playingScoreA += scoreDelta;
    } else if (winnerSeat === 'B') {
      capacityB -= order.size;
      playingScoreB += scoreDelta;
    }

    const why = buildOrderWhyLine(
      seatABot.name,
      seatBBot.name,
      resultA,
      resultB,
      winnerSeat,
      tie,
      order.cost,
      order.ceiling,
    );

    steps.push({
      stepIndex: (playingNumber - 1) * ORDERS_PER_PLAYING + i,
      playing: playingNumber,
      orderIndex: i,
      orderNumber: order.orderNumber,
      ordersLeft,
      size: order.size,
      ceiling: order.ceiling,
      cost: order.cost,
      seatA: {
        botId: seatABot.id,
        botName: seatABot.name,
        ...resultA,
        capacityBefore: capacityA + (winnerSeat === 'A' ? order.size : 0),
        capacityAfter: capacityA,
        scoreDelta: winnerSeat === 'A' ? scoreDelta : 0,
        scoreAfter: playingScoreA,
      },
      seatB: {
        botId: seatBBot.id,
        botName: seatBBot.name,
        ...resultB,
        capacityBefore: capacityB + (winnerSeat === 'B' ? order.size : 0),
        capacityAfter: capacityB,
        scoreDelta: winnerSeat === 'B' ? scoreDelta : 0,
        scoreAfter: playingScoreB,
      },
      winnerSeat,
      winnerBotId: winnerSeat === 'A' ? seatABot.id : winnerSeat === 'B' ? seatBBot.id : null,
      winningBid: winnerBid,
      tie,
      outcome: winnerSeat === 'A' ? 'seatA' : winnerSeat === 'B' ? 'seatB' : 'nobody',
      why,
    });

    historyA.push({
      orderIndex: i,
      orderNumber: order.orderNumber,
      size: order.size,
      ceiling: order.ceiling,
      myBid: resultA.bid,
      opponentBid: resultB.bid,
      wonByMe: winnerSeat === 'A',
      scoreDelta: winnerSeat === 'A' ? scoreDelta : 0,
    });
    historyB.push({
      orderIndex: i,
      orderNumber: order.orderNumber,
      size: order.size,
      ceiling: order.ceiling,
      myBid: resultB.bid,
      opponentBid: resultA.bid,
      wonByMe: winnerSeat === 'B',
      scoreDelta: winnerSeat === 'B' ? scoreDelta : 0,
    });
  }

  return { steps, playingScoreA, playingScoreB };
}

/**
 * Run a complete duel: 30 orders played twice with seats swapped (60 order-steps).
 * botA and botB may be bot functions, bot id strings, or BOT_REGISTRY entries.
 */
export function runDuel(botA, botB, seed) {
  const specA = resolveBotSpec(botA);
  const specB = resolveBotSpec(botB);
  const normalizedSeed = normalizeSeed(seed);
  const orders = createOrderSequence(normalizedSeed);

  // Playing 1: botA in Seat A, botB in Seat B. Playing 2: seats swapped, capacity reset to 24.
  const playing1 = runOnePlaying(1, specA, specB, orders, normalizedSeed);
  const playing2 = runOnePlaying(2, specB, specA, orders, normalizedSeed);
  const steps = [...playing1.steps, ...playing2.steps];

  const botATotalScore = playing1.playingScoreA + playing2.playingScoreB;
  const botBTotalScore = playing1.playingScoreB + playing2.playingScoreA;
  const result = botATotalScore > botBTotalScore ? 'botA' : botBTotalScore > botATotalScore ? 'botB' : 'draw';
  const winnerBotId = result === 'botA' ? specA.id : result === 'botB' ? specB.id : null;

  const playings = [1, 2].map((n) => {
    const seatABot = n === 1 ? specA : specB;
    const seatBBot = n === 1 ? specB : specA;
    const seatAScore = n === 1 ? playing1.playingScoreA : playing2.playingScoreA;
    const seatBScore = n === 1 ? playing1.playingScoreB : playing2.playingScoreB;
    return {
      playing: n,
      seatA: { botId: seatABot.id, name: seatABot.name },
      seatB: { botId: seatBBot.id, name: seatBBot.name },
      seatAScore,
      seatBScore,
      winnerBotId: seatAScore > seatBScore ? seatABot.id : seatBScore > seatAScore ? seatBBot.id : null,
      capacityLeftA: steps[(n - 1) * 30 + 29].seatA.capacityAfter,
      capacityLeftB: steps[(n - 1) * 30 + 29].seatB.capacityAfter,
    };
  });

  const log = {
    schema: DUEL_SCHEMA,
    seed: normalizedSeed,
    botA: { id: specA.id, name: specA.name },
    botB: { id: specB.id, name: specB.name },
    config: {
      ordersPerPlaying: ORDERS_PER_PLAYING,
      playings: 2,
      startingCapacity: STARTING_CAPACITY,
      costPerUnit: COST_PER_UNIT,
      tiePriority: 'Seat A wins equal valid bids',
      scoring: 'Winner earns bid minus (3 × size); higher two-playing total wins the duel',
    },
    orders,
    steps,
    playings,
    totals: { botA: botATotalScore, botB: botBTotalScore },
    result,
    winnerBotId,
  };
  log.hash = hashDuelLog(log);
  return log;
}

/** Serialise a full duel log to pretty JSON. */
export function exportDuelLogJson(log, indent = 2) {
  if (!log || typeof log !== 'object') throw new Error('exportDuelLogJson requires a duel log object');
  return JSON.stringify(log, null, indent);
}

/** Parse and validate a JSON duel log (string or object) for loading into Replay. */
export function importDuelLogJson(input) {
  let parsed;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input);
    } catch (err) {
      throw new Error(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    parsed = input;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Duel log must be a JSON object');
  }
  if (!Array.isArray(parsed.orders) || parsed.orders.length !== ORDERS_PER_PLAYING) {
    throw new Error('Duel log must contain exactly 30 orders in "orders"');
  }
  if (!Array.isArray(parsed.steps) || parsed.steps.length !== ORDERS_PER_PLAYING * 2) {
    throw new Error('Duel log must contain exactly 60 steps in "steps" (2 playings × 30)');
  }
  if (!parsed.botA || !parsed.botB || !parsed.botA.name || !parsed.botB.name) {
    throw new Error('Duel log must name botA and botB');
  }
  if (parsed.steps[0].seatA === undefined || parsed.steps[0].seatB === undefined) {
    throw new Error('Duel log steps are missing seatA / seatB bid records');
  }
  const log = typeof structuredClone === 'function' ? structuredClone(parsed) : JSON.parse(JSON.stringify(parsed));
  log.hash = hashDuelLog(log);
  return log;
}

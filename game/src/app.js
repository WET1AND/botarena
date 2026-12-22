// BotArena browser UI: Arena, Replay, Leaderboard, Version Compare, and Developer.
// Runs entirely offline from plain ES modules and drives the real duel engine.

import {
  BOT_REGISTRY,
  COST_PER_UNIT,
  getBotColor,
  getBotDefinition,
} from './bots.js';
import {
  ORDERS_PER_PLAYING,
  STARTING_CAPACITY,
  normalizeSeed,
  runDuel,
  exportDuelLogJson,
  importDuelLogJson,
} from './duel-engine.js';

const rootEl = document.getElementById('screen-root');
const tabButtons = Array.from(document.querySelectorAll('.tab-btn'));
const params = new URLSearchParams(window.location.search);
const shotParam = params.get('shot');
const VALID_TABS = ['arena', 'replay', 'leaderboard', 'compare', 'developer'];

const state = {
  activeTab: 'arena',
  arena: { botAId: 'taktik-v2', botBId: 'zufall-fix', seed: 42, log: null, cursor: 0, playing: false },
  replay: {
    botAId: 'sprint',
    botBId: 'zufall-fix',
    seed: 42,
    log: null,
    cursor: 0,
    playing: false,
    imported: false,
    activeChip: '',
  },
  leaderboard: { rows: null, totalDuels: 0, seeds: [1, 2, 3, 4, 5] },
  compare: {
    xId: 'taktik-v1',
    yId: 'taktik-v2',
    opponentIds: ['sprint', 'marge', 'zufall-fix'],
    seeds: [1, 2, 3, 4, 5],
    result: null,
    filter: 'all',
  },
  dev: {
    sourceKey: 'arena',
    exportText: '',
    exportHash: '',
    status: null,
    statusType: 'ok',
  },
};

let playInterval = null;
let playingScreen = null;

// ---------- Utilities ----------

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function botMetaForLogSlot(slotInfo) {
  const def = getBotDefinition(slotInfo.id);
  if (def) return { ...def, id: slotInfo.id, name: slotInfo.name || def.name };
  return {
    id: slotInfo.id,
    name: slotInfo.name || String(slotInfo.id),
    color: getBotColor(slotInfo.id),
    tagline: 'Custom bot from imported duel log',
    strategy: 'Custom',
  };
}

function botOptionsHtml(selectedId) {
  return BOT_REGISTRY.map((b) => `<option value="${escapeHtml(b.id)}"${b.id === selectedId ? ' selected' : ''}>${escapeHtml(b.name)}</option>`).join('');
}

function randomSeedInt() {
  if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    window.crypto.getRandomValues(buf);
    return (buf[0] % 99999) + 1;
  }
  return (Math.floor(performance.now()) % 99999) + 1;
}

function ensureArenaLog() {
  if (!state.arena.log) {
    state.arena.log = runDuel(state.arena.botAId, state.arena.botBId, state.arena.seed);
    state.arena.seed = state.arena.log.seed;
  }
}

function ensureReplayLog() {
  if (!state.replay.log) {
    state.replay.log = runDuel(state.replay.botAId, state.replay.botBId, state.replay.seed);
    state.replay.seed = state.replay.log.seed;
  }
}

function computePerspectiveAtCursor(log, cursor) {
  const clamped = Math.max(0, Math.min(log.steps.length, cursor));
  const step = clamped > 0 ? log.steps[clamped - 1] : null;
  const playing = step ? step.playing : 1;
  const botAIsSeatA = playing === 1;
  let totalA = 0;
  let totalB = 0;
  for (let i = 0; i < clamped; i += 1) {
    const s = log.steps[i];
    if (s.winnerSeat === null) continue;
    const botASeat = s.playing === 1 ? 'A' : 'B';
    const pts = s.winningBid - s.cost;
    if (s.winnerSeat === botASeat) totalA += pts;
    else totalB += pts;
  }

  const buildSide = (slotKey, isSeatAInPlaying) => {
    const seat = isSeatAInPlaying ? 'A' : 'B';
    const seatRecord = step ? (seat === 'A' ? step.seatA : step.seatB) : null;
    return {
      slotKey,
      meta: botMetaForLogSlot(log[slotKey]),
      seat,
      seatRecord,
      capacity: seatRecord ? seatRecord.capacityAfter : STARTING_CAPACITY,
      playingScore: seatRecord ? seatRecord.scoreAfter : 0,
      duelTotal: slotKey === 'botA' ? totalA : totalB,
      wonCurrent: step ? step.winnerSeat === seat : false,
    };
  };

  return {
    step,
    playing,
    cursor: clamped,
    nextOrder: log.orders[step ? step.orderIndex + 1 : 0] || null,
    botA: buildSide('botA', botAIsSeatA),
    botB: buildSide('botB', !botAIsSeatA),
    seatAName: step ? step.seatA.botName : log.botA.name,
    seatBName: step ? step.seatB.botName : log.botB.name,
  };
}

function statusPillHtml(info, cursor) {
  if (cursor === 0 || !info.seatRecord) return '<span class="status-pill status-wait">Sealed</span>';
  const r = info.seatRecord;
  if (info.wonCurrent) {
    return `<span class="status-pill ${r.tie ? 'status-tie' : 'status-win'}">${r.tie ? 'Tie win' : 'Won order'}</span>`;
  }
  if (r.status === 'invalid') return '<span class="status-pill status-invalid">Invalid</span>';
  if (r.status === 'pass') return '<span class="status-pill status-pass">Pass</span>';
  return '<span class="status-pill status-pass">Outbid</span>';
}

function renderHeaderStrip(log, cursor, rightExtraHtml, badgeHtml = '') {
  const view = computePerspectiveAtCursor(log, cursor);
  const aName = escapeHtml(log.botA.name);
  const bName = escapeHtml(log.botB.name);
  let standingText;
  if (cursor === 0) standingText = 'Sealed duel ready — step to reveal bids';
  else if (cursor < log.steps.length) {
    const lead = view.botA.duelTotal > view.botB.duelTotal ? log.botA.name : view.botB.duelTotal > view.botA.duelTotal ? log.botB.name : null;
    standingText = lead ? `${lead} leads at step ${cursor}` : `Level at step ${cursor}`;
  } else {
    standingText = log.result === 'draw' ? 'Final: draw' : `Final winner: ${log.result === 'botA' ? log.botA.name : log.botB.name}`;
  }

  return `
    <section class="header-strip" aria-label="Duel seed and log hash">
      <div>
        <div class="big-metric-label">Duel seed</div>
        <div class="big-metric-value"><span class="big-metric-prefix">#</span>${escapeHtml(log.seed)}</div>
      </div>
      <div class="hash-block">
        <div class="big-metric-label">Log hash · FNV-1a 8 hex</div>
        <div class="big-metric-value hash-value">${escapeHtml(log.hash)}</div>
      </div>
      <div class="header-matchup">
        <div>
          <div class="matchup-names"><strong>${aName}</strong> vs <strong>${bName}</strong> ${badgeHtml}</div>
          <div class="matchup-scores">
            <span class="score-a">${view.botA.duelTotal}</span><span class="score-sep">:</span><span class="score-b">${view.botB.duelTotal}</span>
          </div>
        </div>
        <div class="matchup-right">
          <div class="text-muted" style="font-size:11.5px">${escapeHtml(standingText)}</div>
          ${rightExtraHtml}
        </div>
      </div>
    </section>
  `;
}

function renderBotPanel(info, cursor, playing, seatNameA, seatNameB) {
  const color = info.meta.color;
  const r = info.seatRecord;
  const isPass = r && r.status === 'pass';
  const isInvalid = r && r.status === 'invalid';
  const bidClass = !r || r.status === 'valid' ? '' : isPass ? 'pass-value' : 'invalid-value';
  let bidText = '—';
  if (r) bidText = isPass ? 'PASS' : String(r.rawBid);
  const valueClass = isPass ? 'pass-value' : isInvalid ? 'invalid-value' : '';

  let bidSubHtml = '';
  if (!r) {
    bidSubHtml = `<div>Waiting for sealed bid</div><div>Hidden until stepped</div>`;
  } else if (isInvalid) {
    bidSubHtml = `<div style="color:#fecdd3;font-weight:600">Bid rejected · treated as pass</div>`;
  } else if (isPass) {
    bidSubHtml = `<div>Passed — no bid submitted</div>`;
  } else {
    const margin = r.bid - (info.costHint ?? 0);
    bidSubHtml = info.wonCurrent
      ? `<div class="text-green">Earned margin <strong>+${margin}</strong> pts</div><div>Spent ${info.sizeSpent ?? ''} capacity</div>`
      : `<div>Valid bid ${r.bid} · outbid</div>`;
  }

  const pct = Math.max(0, Math.min(100, (info.capacity / STARTING_CAPACITY) * 100));
  return `
    <article class="bot-card" style="--bot-color:${color}">
      <div class="bot-head">
        <div class="bot-name-wrap">
          <span class="dot" style="background:${color};width:11px;height:11px"></span>
          <div>
            <div class="bot-name">${escapeHtml(info.meta.name)}</div>
            <div class="bot-tagline">${escapeHtml(info.meta.tagline || info.meta.strategy || '')}</div>
          </div>
        </div>
        <div class="badge-row">
          <span class="seat-badge ${info.seat === 'A' ? 'seat-a' : 'seat-b'}" title="Seat position in Playing ${playing}">Seat ${info.seat}</span>
          ${statusPillHtml(info, cursor)}
        </div>
      </div>

      <div class="bid-row" style="margin-top:10px">
        <div>
          <div class="bid-label">${cursor === 0 ? 'Sealed bid' : 'Submitted bid'}</div>
          <div class="bid-value ${valueClass}">${escapeHtml(bidText)}</div>
        </div>
        <div class="bid-sub">
          ${bidSubHtml}
        </div>
      </div>
      ${isInvalid ? `<div class="invalid-reason" style="margin:2px 0 6px">Why invalid: ${escapeHtml(r.invalidReason)} (treated as pass)</div>` : ''}

      <div class="meter-block">
        <div class="meter-head"><span>Capacity left · <strong>${info.capacity} / ${STARTING_CAPACITY}</strong></span><span>${STARTING_CAPACITY - info.capacity} units used</span></div>
        <div class="meter-track"><div class="meter-fill" style="width:${pct}%"></div></div>
      </div>

      <div class="mini-stats">
        <div class="mini-stat">
          <div class="mini-stat-label">Playing ${playing} score</div>
          <div class="mini-stat-value">${info.playingScore}</div>
        </div>
        <div class="mini-stat">
          <div class="mini-stat-label">Duel total (2 playings)</div>
          <div class="mini-stat-value">${info.duelTotal}</div>
        </div>
      </div>
      <div class="text-muted" style="font-size:10.5px;margin-top:6px">Seat ${info.seat} in Playing ${playing} · swaps seats in ${playing === 1 ? 'Playing 2' : 'Playing 1'}</div>
    </article>
  `;
}

function enrichBotInfo(view, log) {
  // Attach size/cost hints for bid subtitle context from the current/next order.
  const order = view.step ? view.step : log.orders[0];
  view.botA.costHint = order.cost;
  view.botB.costHint = order.cost;
  view.botA.sizeSpent = order.size;
  view.botB.sizeSpent = order.size;
  return view;
}

function renderTimelineHtml(log, cursor) {
  const metaA = botMetaForLogSlot(log.botA);
  const metaB = botMetaForLogSlot(log.botB);
  const sameBot = log.botA.id === log.botB.id;

  const pipColor = (s) => {
    if (s.winnerSeat === null) return null;
    if (sameBot) return s.winnerSeat === 'A' ? '#38bdf8' : '#f59e0b';
    return s.winnerSeat === 'A' ? (s.seatA.botId === log.botA.id ? metaA.color : metaB.color) : (s.seatB.botId === log.botB.id ? metaB.color : metaA.color);
  };

  const rows = [1, 2].map((p) => {
    const seatAName = p === 1 ? log.botA.name : log.botB.name;
    const seatBName = p === 1 ? log.botB.name : log.botA.name;
    const pips = [];
    for (let i = 0; i < ORDERS_PER_PLAYING; i += 1) {
      const globalIdx = (p - 1) * ORDERS_PER_PLAYING + i;
      const s = log.steps[globalIdx];
      const revealed = globalIdx < cursor;
      const current = globalIdx === cursor - 1;
      const classes = ['pip'];
      if (revealed) classes.push('revealed');
      if (revealed && s.winnerSeat === null) classes.push('nobody');
      if (revealed && s.tie) classes.push('tie-pip');
      if (current) classes.push('current');
      const style = revealed && s.winnerSeat !== null ? `background:${pipColor(s)}` : '';
      const title = revealed ? `P${p} Order ${s.orderNumber}: ${s.why}` : `P${p} Order ${s.orderNumber}: sealed (click to jump here)`;
      pips.push(`<button type="button" class="${classes.join(' ')}" data-jump-cursor="${globalIdx + 1}" style="${style}" title="${escapeHtml(title)}" aria-label="Jump to step ${globalIdx + 1}">${i + 1}</button>`);
    }
    return `
      <div class="pip-row">
        <div class="pip-row-label"><strong>Playing ${p}</strong> · A: ${escapeHtml(seatAName)}<br><span style="padding-left:0">B: ${escapeHtml(seatBName)}</span></div>
        <div class="pips">${pips.join('')}</div>
      </div>
    `;
  }).join('');

  return `
    <section class="card timeline-card">
      <div class="timeline-head">
        <div class="card-title">Order timeline · 2 playings × 30 orders · click a pip to jump</div>
        <div class="legend">
          <span class="legend-item"><span class="legend-swatch" style="background:${metaA.color}"></span>${escapeHtml(metaA.name)}</span>
          <span class="legend-item"><span class="legend-swatch" style="background:${metaB.color}"></span>${escapeHtml(metaB.name)}</span>
          ${sameBot ? '<span class="legend-item text-muted">(cyan Seat A / amber Seat B for mirror)</span>' : ''}
          <span class="legend-item"><span class="legend-swatch" style="background:rgba(71,85,105,0.7)"></span>Nobody</span>
          <span class="legend-item"><span class="legend-swatch" style="border:2px solid #f8fafc;background:transparent"></span>Current</span>
          <span class="legend-item"><span class="legend-swatch" style="border-radius:50%;background:#c4b5fd;width:7px;height:7px"></span>Tie (corner dot)</span>
        </div>
      </div>
      <div class="pip-rows">${rows}</div>
    </section>
  `;
}

function bindTimelineJumps(onJump) {
  rootEl.querySelectorAll('[data-jump-cursor]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = Number(btn.getAttribute('data-jump-cursor'));
      onJump(target);
    });
  });
}

function renderRulesStrip() {
  return `
    <div class="rules-strip" aria-label="Arena rules summary">
      <span class="rule-chip"><strong>30 orders × 2 playings</strong> · seats swap in Playing 2</span>
      <span class="rule-chip"><strong>24 capacity</strong> per bot each playing</span>
      <span class="rule-chip"><strong>Cost 3/unit</strong> (3 × size)</span>
      <span class="rule-chip">Valid bid: <strong>cost &lt; bid ≤ ceiling</strong> &amp; enough capacity</span>
      <span class="rule-chip"><strong>Lowest valid bid wins</strong> · earns bid − cost</span>
      <span class="rule-chip"><strong>Ties → Seat A wins</strong> (fixed seat priority)</span>
      <span class="rule-chip"><strong>Invalid bid = pass</strong> (reason logged)</span>
      <span class="rule-chip">Higher 2-playing total wins duel</span>
    </div>
  `;
}

// ---------- Transport / playback ----------

function stopPlayback() {
  if (playInterval !== null) {
    clearInterval(playInterval);
    playInterval = null;
  }
  state.arena.playing = false;
  state.replay.playing = false;
  playingScreen = null;
}

function setScreenCursor(screenKey, nextCursor, stopFirst = true) {
  if (stopFirst) stopPlayback();
  const s = state[screenKey];
  s.cursor = Math.max(0, Math.min(60, nextCursor));
  renderScreen();
}

function togglePlayback(screenKey) {
  if (playingScreen === screenKey && state[screenKey].playing) {
    stopPlayback();
    renderScreen();
    return;
  }
  stopPlayback();
  const s = state[screenKey];
  if (s.cursor >= 60) s.cursor = 0;
  s.playing = true;
  playingScreen = screenKey;
  playInterval = setInterval(() => {
    const target = state[screenKey];
    if (target.cursor >= 60) {
      stopPlayback();
    } else {
      target.cursor += 1;
      if (target.cursor >= 60) stopPlayback();
    }
    renderScreen();
  }, 700);
  renderScreen();
}

function transportButtonsHtml(screenKey, cursor, playing) {
  return `
    <div class="control-cluster">
      <button type="button" class="btn btn-small btn-ghost" data-transport="reset" data-screen="${screenKey}" ${cursor === 0 ? 'disabled' : ''}>Reset</button>
      <button type="button" class="btn btn-small" data-transport="back" data-screen="${screenKey}" ${cursor === 0 ? 'disabled' : ''}>Step back</button>
      <button type="button" class="btn btn-small btn-primary" data-transport="play" data-screen="${screenKey}">${playing ? 'Pause' : cursor >= 60 ? 'Replay play' : 'Play'}</button>
      <button type="button" class="btn btn-small" data-transport="forward" data-screen="${screenKey}" ${cursor >= 60 ? 'disabled' : ''}>Step forward</button>
      <span class="param-pill">Step ${cursor} / 60</span>
    </div>
  `;
}

function bindTransportEvents() {
  rootEl.querySelectorAll('[data-transport]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.getAttribute('data-transport');
      const key = btn.getAttribute('data-screen');
      const s = state[key];
      if (action === 'play') togglePlayback(key);
      else if (action === 'reset') setScreenCursor(key, 0);
      else if (action === 'back') setScreenCursor(key, s.cursor - 1);
      else if (action === 'forward') setScreenCursor(key, s.cursor + 1);
    });
  });
}

// ---------- Screen 1: Arena ----------

function renderArenaHtml() {
  ensureArenaLog();
  const a = state.arena;
  const view = enrichBotInfo(computePerspectiveAtCursor(a.log, a.cursor), a.log);
  const curOrder = view.step ? view.step : a.log.orders[0];
  const metaA = view.botA.meta;
  const metaB = view.botB.meta;

  let outcomeTitle = `Order ${curOrder.orderNumber} ready for sealed bids`;
  let whyText = `Both bots see size ${curOrder.size} and ceiling ${curOrder.ceiling}. Press Play or Step forward to reveal their hidden bids for this order.`;
  let tieBadge = '<span class="seat-badge">Ties → Seat A</span>';
  if (view.step) {
    const s = view.step;
    if (s.winnerSeat === null) outcomeTitle = `Nobody wins order ${s.orderNumber}`;
    else {
      const winnerName = s.winnerSeat === 'A' ? view.seatAName : view.seatBName;
      outcomeTitle = `${winnerName} wins order ${s.orderNumber} · +${s.winningBid - s.cost} pts`;
    }
    whyText = s.why;
    tieBadge = s.tie ? '<span class="status-pill status-tie">Tie · Seat A priority</span>' : `<span class="seat-badge">Winning bid ${s.winningBid ?? '—'}</span>`;
  }

  const impossible = curOrder.ceiling <= curOrder.cost;

  const html = `
    ${renderHeaderStrip(a.log, a.cursor, `<button type="button" class="btn btn-small btn-ghost" id="arena-open-replay">Open in Replay</button>`)}

    <section class="card toolbar" aria-label="Duel setup and transport">
      <div class="control-cluster">
        <label class="field-inline"><span class="dot" style="background:${metaA.color}"></span><strong>Bot A</strong><select id="arena-bot-a" class="select">${botOptionsHtml(a.botAId)}</select></label>
        <label class="field-inline"><span class="dot" style="background:${metaB.color}"></span><strong>Bot B</strong><select id="arena-bot-b" class="select">${botOptionsHtml(a.botBId)}</select></label>
        <label class="field-inline">Seed <input id="arena-seed" type="number" step="1" min="0" class="number-input" style="width:86px" value="${escapeHtml(a.seed)}"></label>
        <button type="button" class="btn btn-small btn-ghost" id="arena-random-seed">Random seed</button>
      </div>
      ${transportButtonsHtml('arena', a.cursor, a.playing)}
    </section>

    <section class="arena-grid">
      ${renderBotPanel(view.botA, a.cursor, view.playing, view.seatAName, view.seatBName)}

      <article class="card order-card">
        <div class="card-title">
          <span>Order ${curOrder.orderNumber} of ${ORDERS_PER_PLAYING} · Playing ${view.playing} / 2</span>
          <span class="seat-badge ${view.playing === 1 ? 'seat-a' : 'seat-b'}">${curOrder.ordersLeft ?? (ORDERS_PER_PLAYING - curOrder.orderIndex)} orders left</span>
        </div>
        <div class="order-facts">
          <div class="order-fact"><div class="order-fact-val">${curOrder.size}</div><div class="order-fact-key">Size (units)</div></div>
          <div class="order-fact"><div class="order-fact-val">${curOrder.cost}</div><div class="order-fact-key">Cost (3/unit)</div></div>
          <div class="order-fact"><div class="order-fact-val">${curOrder.ceiling}</div><div class="order-fact-key">Ceiling</div></div>
          <div class="order-fact"><div class="order-fact-val ${impossible ? 'text-red' : 'text-cyan'}">${curOrder.cost + 1}</div><div class="order-fact-key">Min bid</div></div>
        </div>
        <div class="outcome-banner">
          <div class="outcome-title"><span>${escapeHtml(outcomeTitle)}</span>${tieBadge}</div>
          <p class="why-line">${escapeHtml(whyText)}</p>
          <div class="tie-rule-line">
            <span>${impossible ? '<span class="text-red">Ceiling ≤ cost: no valid bid exists</span>' : `Valid range: ${curOrder.cost + 1}–${curOrder.ceiling}`}</span>
            <span>Seat A: <strong>${escapeHtml(view.seatAName)}</strong> · Seat B: <strong>${escapeHtml(view.seatBName)}</strong></span>
          </div>
        </div>
        <div class="text-muted" style="font-size:11px">Equal valid bids go to <strong>Seat A</strong>. Each bot resets to ${STARTING_CAPACITY} capacity when Playing 2 starts with seats swapped.</div>
      </article>

      ${renderBotPanel(view.botB, a.cursor, view.playing, view.seatAName, view.seatBName)}
    </section>

    ${renderTimelineHtml(a.log, a.cursor)}
    ${renderRulesStrip()}
  `;

  rootEl.innerHTML = html;

  const restartWith = (patch) => {
    stopPlayback();
    Object.assign(a, patch);
    a.log = runDuel(a.botAId, a.botBId, a.seed);
    a.seed = a.log.seed;
    a.cursor = 0;
    renderScreen();
  };

  rootEl.querySelector('#arena-bot-a').addEventListener('change', (e) => restartWith({ botAId: e.target.value }));
  rootEl.querySelector('#arena-bot-b').addEventListener('change', (e) => restartWith({ botBId: e.target.value }));
  rootEl.querySelector('#arena-seed').addEventListener('change', (e) => restartWith({ seed: normalizeSeed(e.target.value) }));
  rootEl.querySelector('#arena-seed').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') restartWith({ seed: normalizeSeed(e.target.value) });
  });
  rootEl.querySelector('#arena-random-seed').addEventListener('click', () => restartWith({ seed: randomSeedInt() }));
  rootEl.querySelector('#arena-open-replay').addEventListener('click', () => {
    stopPlayback();
    state.replay.log = a.log;
    state.replay.imported = false;
    state.replay.botAId = a.botAId;
    state.replay.botBId = a.botBId;
    state.replay.seed = a.seed;
    state.replay.cursor = Math.max(1, a.cursor);
    state.replay.activeChip = '';
    switchTab('replay');
  });

  bindTransportEvents();
  bindTimelineJumps((target) => setScreenCursor('arena', target));
}

// ---------- Screen 2: Replay ----------

function findInterestingCursor(log) {
  const tie = log.steps.find((s) => s.tie);
  if (tie) return tie.stepIndex + 1;
  const inv = log.steps.find((s) => s.seatA.status === 'invalid' || s.seatB.status === 'invalid');
  if (inv) return inv.stepIndex + 1;
  return 1;
}

function buildReplayHighlights(log) {
  const chips = [];
  const ties = log.steps.filter((s) => s.tie).slice(0, 2);
  for (const s of ties) chips.push({ key: `tie-${s.stepIndex}`, cursor: s.stepIndex + 1, label: `Tie at ${s.winningBid} · step ${s.stepIndex + 1}` });
  const invalids = log.steps.filter((s) => s.seatA.status === 'invalid' || s.seatB.status === 'invalid').slice(0, 2);
  for (const s of invalids) chips.push({ key: `inv-${s.stepIndex}`, cursor: s.stepIndex + 1, label: `Invalid bid · step ${s.stepIndex + 1}` });
  const floorFail = log.steps.find((s) => s.winnerSeat === null && s.ceiling <= s.cost);
  if (floorFail) chips.push({ key: `ceil-${floorFail.stepIndex}`, cursor: floorFail.stepIndex + 1, label: `Ceiling ≤ cost · #${floorFail.orderNumber}` });
  chips.push({ key: 'final', cursor: 60, label: 'Final step · 60' });
  return chips;
}

function renderReplayBidCard(sideRecord, seatLabel, duelTotalSoFar, cursor, wonSide, tie) {
  const meta = botMetaForLogSlot({ id: sideRecord.botId, name: sideRecord.botName });
  const color = meta.color;
  let amountText = '—';
  let amountClass = '';
  let badge = '<span class="status-pill status-wait">Sealed</span>';
  let detail = 'Bids are hidden until revealed';

  if (cursor > 0) {
    if (sideRecord.status === 'pass') {
      amountText = 'PASS';
      amountClass = 'style="font-size:24px;color:#94a3b8"';
      badge = '<span class="status-pill status-pass">Pass</span>';
      detail = 'Submitted null (pass)';
    } else if (sideRecord.status === 'invalid') {
      amountText = String(sideRecord.rawBid);
      amountClass = 'style="color:#fb7185"';
      badge = '<span class="status-pill status-invalid">Invalid</span>';
      detail = `<span class="invalid-reason">${escapeHtml(sideRecord.invalidReason)}<br>Treated as pass · no capacity spent</span>`;
    } else {
      amountText = String(sideRecord.bid);
      badge = wonSide ? (tie ? '<span class="status-pill status-tie">Tie win</span>' : '<span class="status-pill status-win">Won</span>') : '<span class="status-pill status-pass">Outbid</span>';
      detail = wonSide ? `Won at bid ${sideRecord.bid} · earns <strong class="text-green">+${sideRecord.scoreDelta}</strong> pts` : `Valid bid ${sideRecord.bid}, but opponent bid lower (or won tie)`;
    }
  }

  const pct = (sideRecord.capacityAfter / STARTING_CAPACITY) * 100;
  return `
    <div class="replay-bid-card" style="--bot-color:${color}">
      <div class="replay-bid-top">
        <div><span class="dot" style="background:${color};margin-right:5px"></span><span class="replay-bid-name">${escapeHtml(sideRecord.botName)}</span> <span class="seat-badge ${seatLabel === 'A' ? 'seat-a' : 'seat-b'}">Seat ${seatLabel}</span></div>
        ${badge}
      </div>
      <div class="replay-bid-amount" ${amountClass}>${escapeHtml(amountText)}</div>
      <div style="font-size:11.5px;margin-top:3px;color:#cbd5e1">${detail}</div>
      <div class="replay-meta">
        <div>Capacity left: <strong>${sideRecord.capacityAfter} / ${STARTING_CAPACITY}</strong> <span class="text-muted">(before: ${sideRecord.capacityBefore})</span></div>
        <div class="meter-track" style="height:6px;margin:2px 0"><div class="meter-fill" style="--bot-color:${color};width:${pct}%"></div></div>
        <div>Playing score: <strong>${sideRecord.scoreAfter}</strong> · Bot’s duel total: <strong>${duelTotalSoFar}</strong></div>
      </div>
    </div>
  `;
}

function shortBidCell(s, seat) {
  const side = seat === 'A' ? s.seatA : s.seatB;
  if (side.status === 'pass') return '<span class="text-muted">pass</span>';
  if (side.status === 'invalid') return `<span class="text-red mono" title="${escapeHtml(side.invalidReason)}">${side.rawBid} ✕</span>`;
  return `<span class="mono">${side.bid}</span>`;
}

function renderReplayHtml() {
  ensureReplayLog();
  const r = state.replay;
  const log = r.log;
  const view = enrichBotInfo(computePerspectiveAtCursor(log, r.cursor), log);
  const s = view.step;
  const curOrder = s || log.orders[0];
  const totalA = view.botA.duelTotal;
  const totalB = view.botB.duelTotal;
  const chips = buildReplayHighlights(log);

  const whyText = s
    ? s.why
    : 'No order revealed yet. Step forward (or click any order row) to open the sealed bids and read the engine’s plain-English explanation.';

  const tableRows = log.steps.map((st) => {
    const revealed = st.stepIndex < r.cursor;
    const active = st.stepIndex === r.cursor - 1;
    const winnerText = !revealed
      ? '<span class="text-muted">sealed</span>'
      : st.winnerSeat === null
        ? '<span class="text-muted">Nobody</span>'
        : `${escapeHtml(st.winnerSeat === 'A' ? st.seatA.botName : st.seatB.botName)}${st.tie ? ' <span class="text-cyan">(tie)</span>' : ''}`;
    return `
      <tr class="${active ? 'active-row' : ''}" data-replay-row="${st.stepIndex + 1}" style="cursor:pointer;${revealed ? '' : 'opacity:0.5'}" title="Jump to step ${st.stepIndex + 1}">
        <td class="mono">P${st.playing} · #${st.orderNumber}</td>
        <td class="mono">${st.size}</td>
        <td class="mono">${st.ceiling}</td>
        <td>${revealed ? shortBidCell(st, 'A') : '<span class="text-muted">·</span>'}</td>
        <td>${revealed ? shortBidCell(st, 'B') : '<span class="text-muted">·</span>'}</td>
        <td>${winnerText}</td>
      </tr>
    `;
  }).join('');

  const badgeHtml = r.imported ? '<span class="banner-import">Imported JSON log</span>' : '<span class="seat-badge">Seed replay</span>';

  const html = `
    ${renderHeaderStrip(log, r.cursor, `<button type="button" class="btn btn-small btn-ghost" id="replay-reset-cursor">Reset cursor</button>`, badgeHtml)}

    <section class="card toolbar" aria-label="Replay source and transport">
      <div class="control-cluster">
        <label class="field-inline"><strong>Bot A</strong><select id="replay-bot-a" class="select">${botOptionsHtml(r.botAId)}</select></label>
        <label class="field-inline"><strong>Bot B</strong><select id="replay-bot-b" class="select">${botOptionsHtml(r.botBId)}</select></label>
        <label class="field-inline">Seed <input id="replay-seed" type="number" step="1" min="0" class="number-input" style="width:82px" value="${escapeHtml(r.seed)}"></label>
        <button type="button" class="btn btn-small btn-primary" id="replay-open-seed">Open seed duel</button>
        <button type="button" class="btn btn-small btn-ghost" id="replay-random-seed">Random seed</button>
      </div>
      ${transportButtonsHtml('replay', r.cursor, r.playing)}
    </section>

    <section class="replay-layout">
      <div class="card">
        <div class="card-title">
          <span>${s ? `Playing ${s.playing} / 2 · Order ${s.orderNumber} of 30 · Step ${r.cursor} / 60` : 'Replay ready · Step 0 / 60'}</span>
          <span>Orders left: <strong class="text-cyan">${s ? s.ordersLeft : 30}</strong></span>
        </div>

        <div class="why-hero">
          <div class="why-hero-label">Why this order went this way</div>
          <div class="why-hero-text">${escapeHtml(whyText)}</div>
        </div>

        <div class="replay-bids">
          ${renderReplayBidCard(s ? s.seatA : { botId: log.botA.id, botName: log.botA.name, capacityBefore: 24, capacityAfter: 24, scoreAfter: 0 }, 'A', s ? (view.playing === 1 ? totalA : totalB) : 0, r.cursor, s ? s.winnerSeat === 'A' : false, s ? s.tie : false)}
          ${renderReplayBidCard(s ? s.seatB : { botId: log.botB.id, botName: log.botB.name, capacityBefore: 24, capacityAfter: 24, scoreAfter: 0 }, 'B', s ? (view.playing === 1 ? totalB : totalA) : 0, r.cursor, s ? s.winnerSeat === 'B' : false, s ? s.tie : false)}
        </div>

        <div class="slider-row">
          <span class="text-muted mono" style="font-size:11px">0</span>
          <input type="range" id="replay-slider" min="0" max="60" step="1" value="${r.cursor}" aria-label="Replay step slider">
          <span class="text-muted mono" style="font-size:11px">60</span>
        </div>

        <div class="highlight-chips">
          <span class="text-muted" style="font-size:11px;align-self:center">Jump to:</span>
          ${chips.map((c) => `<button type="button" class="chip-btn ${r.cursor === c.cursor ? 'active' : ''}" data-chip-key="${escapeHtml(c.key)}" data-chip-cursor="${c.cursor}">${escapeHtml(c.label)}</button>`).join('')}
        </div>

        <div style="margin-top:9px;font-size:11.5px;color:var(--muted)">
          Order facts: <strong class="mono">${curOrder.size}</strong> capacity units · cost <strong class="mono">${curOrder.cost}</strong> · ceiling <strong class="mono">${curOrder.ceiling}</strong> · min valid bid <strong class="mono">${curOrder.cost + 1}</strong>.
          Equal valid bids → <strong>Seat A (${escapeHtml(s ? s.seatA.botName : log.botA.name)})</strong> wins ties. Invalid bids are treated as passes.
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Full 60-step duel log (click any row to jump)</span>
          <span class="mono text-cyan">${log.hash}</span>
        </div>
        <div class="log-table-wrap" id="replay-log-wrap" style="max-height:368px">
          <table class="data-table">
            <thead><tr><th>Playing · Order</th><th>Size</th><th>Ceil</th><th>Seat A</th><th>Seat B</th><th>Winner</th></tr></thead>
            <tbody>${tableRows}</tbody>
          </table>
        </div>
        <div class="text-muted" style="font-size:11px;margin-top:7px">Table lists all 60 steps across both playings (30 per playing). In Playing 2 the bots swap seats and capacity resets to ${STARTING_CAPACITY} for both. Current view is Playing ${view.playing}: Seat A=${escapeHtml(s ? s.seatA.botName : log.botA.name)}, Seat B=${escapeHtml(s ? s.seatB.botName : log.botB.name)}. Total points so far (${escapeHtml(log.botA.name)} : ${escapeHtml(log.botB.name)}): <strong class="text-cyan">${totalA} : ${totalB}</strong>.</div>
      </div>
    </section>
  `;

  rootEl.innerHTML = html;

  const openSeedDuel = (patch) => {
    stopPlayback();
    Object.assign(r, patch, { imported: false, activeChip: '' });
    r.botAId = rootEl.querySelector('#replay-bot-a').value;
    r.botBId = rootEl.querySelector('#replay-bot-b').value;
    r.seed = normalizeSeed(patch.seed ?? rootEl.querySelector('#replay-seed').value);
    r.log = runDuel(r.botAId, r.botBId, r.seed);
    r.seed = r.log.seed;
    r.cursor = 1;
    renderScreen();
  };

  rootEl.querySelector('#replay-open-seed').addEventListener('click', () => openSeedDuel({}));
  rootEl.querySelector('#replay-bot-a').addEventListener('change', () => openSeedDuel({}));
  rootEl.querySelector('#replay-bot-b').addEventListener('change', () => openSeedDuel({}));
  rootEl.querySelector('#replay-seed').addEventListener('keydown', (e) => { if (e.key === 'Enter') openSeedDuel({}); });
  rootEl.querySelector('#replay-random-seed').addEventListener('click', () => openSeedDuel({ seed: randomSeedInt() }));
  rootEl.querySelector('#replay-reset-cursor').addEventListener('click', () => setScreenCursor('replay', 0));
  rootEl.querySelector('#replay-slider').addEventListener('input', (e) => setScreenCursor('replay', Number(e.target.value)));

  rootEl.querySelectorAll('[data-chip-cursor]').forEach((btn) => {
    btn.addEventListener('click', () => {
      r.activeChip = btn.getAttribute('data-chip-key');
      setScreenCursor('replay', Number(btn.getAttribute('data-chip-cursor')));
    });
  });
  rootEl.querySelectorAll('[data-replay-row]').forEach((row) => {
    row.addEventListener('click', () => setScreenCursor('replay', Number(row.getAttribute('data-replay-row'))));
  });

  bindTransportEvents();
  // Bind pip jumps if present, and centre active row inside its scroll container without scrolling the page.
  bindTimelineJumps((target) => setScreenCursor('replay', target));
  const activeRow = rootEl.querySelector('.active-row');
  const wrap = rootEl.querySelector('#replay-log-wrap');
  if (activeRow && wrap) {
    const rowRect = activeRow.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    const targetScroll = wrap.scrollTop + (rowRect.top - wrapRect.top) - wrap.clientHeight / 2 + rowRect.height / 2;
    wrap.scrollTop = Math.max(0, targetScroll);
  }
}

// ---------- Screen 3: Leaderboard ----------

function computeLeaderboard() {
  const seeds = [1, 2, 3, 4, 5];
  const stats = new Map();
  for (const b of BOT_REGISTRY) {
    stats.set(b.id, { id: b.id, name: b.name, color: b.color, strategy: b.strategy, w: 0, d: 0, l: 0, pts: 0, scoreSum: 0, games: 0 });
  }
  let totalDuels = 0;
  for (let i = 0; i < BOT_REGISTRY.length; i += 1) {
    for (let j = i + 1; j < BOT_REGISTRY.length; j += 1) {
      const bi = BOT_REGISTRY[i];
      const bj = BOT_REGISTRY[j];
      for (const seed of seeds) {
        // Both seat orders for every pairing.
        for (const [x, y] of [[bi, bj], [bj, bi]]) {
          const log = runDuel(x, y, seed);
          const tA = log.totals.botA;
          const tB = log.totals.botB;
          const sx = stats.get(x.id);
          const sy = stats.get(y.id);
          sx.scoreSum += tA;
          sy.scoreSum += tB;
          sx.games += 1;
          sy.games += 1;
          totalDuels += 1;
          if (tA > tB) { sx.w += 1; sx.pts += 3; sy.l += 1; }
          else if (tB > tA) { sy.w += 1; sy.pts += 3; sx.l += 1; }
          else { sx.d += 1; sy.d += 1; sx.pts += 1; sy.pts += 1; }
        }
      }
    }
  }
  const rows = Array.from(stats.values()).map((r) => ({ ...r, avgScore: r.scoreSum / Math.max(1, r.games) }));
  rows.sort((a, b) => b.pts - a.pts || b.avgScore - a.avgScore || b.w - a.w);
  state.leaderboard = { rows, totalDuels, seeds };
}

function renderLeaderboardHtml() {
  if (!state.leaderboard.rows) computeLeaderboard();
  const { rows, totalDuels, seeds } = state.leaderboard;
  const maxPts = Math.max(1, ...rows.map((r) => r.pts));

  const trs = rows.map((r, i) => `
    <tr>
      <td class="league-rank">#${i + 1}</td>
      <td>
        <div style="display:flex;align-items:center;gap:8px"><span class="dot" style="background:${r.color};width:11px;height:11px"></span><div><div style="font-weight:800;font-size:14px">${escapeHtml(r.name)}</div><div class="text-muted" style="font-size:11px">${escapeHtml(r.strategy)}</div></div></div>
      </td>
      <td class="mono text-green">${r.w}</td>
      <td class="mono">${r.d}</td>
      <td class="mono text-red">${r.l}</td>
      <td>
        <div class="points-bar-wrap">
          <strong class="mono" style="font-size:16px;width:26px;display:inline-block">${r.pts}</strong>
          <div class="points-bar"><div style="width:${(r.pts / maxPts) * 100}%;height:100%;background:${r.color}"></div></div>
        </div>
      </td>
      <td class="mono" style="font-weight:700">${r.avgScore.toFixed(1)} <span class="text-muted" style="font-weight:400;font-size:11px">(${Math.round(r.scoreSum)} total)</span></td>
    </tr>
  `).join('');

  return `
    <section class="stat-cards">
      <div class="card stat-card"><div class="card-title">Built-in bots</div><div class="stat-card-val">${BOT_REGISTRY.length}</div><div class="stat-card-sub">Full round-robin, all unordered pairs</div></div>
      <div class="card stat-card"><div class="card-title">Duels simulated</div><div class="stat-card-val">${totalDuels}</div><div class="stat-card-sub">10 pairs × both seat orders × 5 seeds</div></div>
      <div class="card stat-card"><div class="card-title">League scoring</div><div class="stat-card-val">3 · 1 · 0</div><div class="stat-card-sub">3 per win, 1 per draw, 0 per loss</div></div>
      <div class="card stat-card"><div class="card-title">Fixed seed set</div><div class="stat-card-val">${seeds[0]}–${seeds[seeds.length - 1]}</div><div class="stat-card-sub">Seeds ${seeds.join(', ')} for every pairing</div></div>
    </section>

    <section class="card">
      <div class="card-title" style="margin-bottom:8px">
        <span>League table · computed live from the real duel engine</span>
        <span class="text-muted" style="text-transform:none;letter-spacing:0;font-weight:500">Ranked by league points, tie-break by average score · W/D/L from each bot’s combined 2-playing duel totals</span>
      </div>
      <table class="data-table league-table">
        <thead><tr><th>Rank</th><th>Bot</th><th>Wins</th><th>Draws</th><th>Losses</th><th>League points</th><th>Average score / duel</th></tr></thead>
        <tbody>${trs}</tbody>
      </table>
    </section>

    <section class="card" style="padding:10px 12px">
      <div class="card-title">Built-in bot roster &amp; methods · <span style="text-transform:none;font-weight:500">how the standings are produced</span></div>
      <div class="roster-grid">
        ${BOT_REGISTRY.map((b) => `
          <div class="card roster-card" style="--bot-color:${b.color}">
            <div class="roster-name" style="color:${b.color}">${escapeHtml(b.name)}</div>
            <div class="roster-strategy">${escapeHtml(b.strategy)}</div>
            <div class="roster-desc">${escapeHtml(b.description)}</div>
          </div>
        `).join('')}
      </div>
      <div class="text-muted" style="font-size:11px;margin-top:8px">Method: each pair plays runDuel(A, B, seed) and runDuel(B, A, seed) for seeds 1–5. Each runDuel itself plays the identical 30-order sequence twice with seats swapped and 24 capacity per playing. Higher combined score across both playings wins the duel; equal combined totals are a draw.</div>
    </section>
  `;
}

// ---------- Screen 4: Version comparison ----------

function outcomeFromVersionPerspective(step) {
  const versionSeat = step.playing === 1 ? 'A' : 'B';
  if (step.winnerSeat === null) return { side: 'nobody', points: 0, opponentPoints: 0, bid: null };
  const versionWon = step.winnerSeat === versionSeat;
  return {
    side: versionWon ? 'version' : 'opponent',
    points: versionWon ? step.winningBid - step.cost : 0,
    opponentPoints: versionWon ? 0 : step.winningBid - step.cost,
    bid: step.winningBid,
  };
}

function describeWinnerForComparison(outcome, versionName, opponentName) {
  if (outcome.side === 'nobody') return 'nobody won';
  const who = outcome.side === 'version' ? versionName : opponentName;
  return `${who} won at ${outcome.bid} (+${outcome.points || outcome.opponentPoints})`;
}

function computeComparison() {
  const c = state.compare;
  const xDef = getBotDefinition(c.xId);
  const yDef = getBotDefinition(c.yId);
  const perOpponent = [];

  for (const oppId of c.opponentIds) {
    const oppDef = getBotDefinition(oppId);
    let xScoreSum = 0;
    let yScoreSum = 0;
    let xMatchWins = 0;
    let yMatchWins = 0;
    let draws = 0;
    const changes = [];

    for (const seed of c.seeds) {
      const logX = runDuel(c.xId, oppId, seed);
      const logY = runDuel(c.yId, oppId, seed);
      xScoreSum += logX.totals.botA;
      yScoreSum += logY.totals.botA;
      if (logX.totals.botA > logY.totals.botA) xMatchWins += 1;
      else if (logY.totals.botA > logX.totals.botA) yMatchWins += 1;
      else draws += 1;

      for (let i = 0; i < logX.steps.length; i += 1) {
        const sX = logX.steps[i];
        const sY = logY.steps[i];
        const oX = outcomeFromVersionPerspective(sX);
        const oY = outcomeFromVersionPerspective(sY);
        const winnerFlipped = oX.side !== oY.side;
        const outcomeChanged = winnerFlipped || sX.winningBid !== sY.winningBid || oX.points !== oY.points;
        if (!outcomeChanged) continue;
        changes.push({
          orderNumber: sX.orderNumber,
          playing: sX.playing,
          stepNumber: sX.stepIndex + 1,
          seed,
          opponentId: oppId,
          opponentName: oppDef.name,
          winnerFlipped,
          text: `${describeWinnerForComparison(oX, xDef.name, oppDef.name)} → ${describeWinnerForComparison(oY, yDef.name, oppDef.name)}`,
        });
      }
    }

    perOpponent.push({
      opponentId: oppId,
      opponentName: oppDef.name,
      color: oppDef.color,
      xScoreSum,
      yScoreSum,
      diff: yScoreSum - xScoreSum,
      xMatchWins,
      yMatchWins,
      draws,
      changes,
      winnerFlips: changes.filter((ch) => ch.winnerFlipped).length,
    });
  }

  state.compare.result = { xDef, yDef, perOpponent };
}

function renderCompareHtml() {
  const c = state.compare;
  computeComparison(); // Fast (<50 ms); always fresh for the chosen versions/opponents.
  const { xDef, yDef, perOpponent } = c.result;
  const totalDiff = perOpponent.reduce((acc, p) => acc + p.diff, 0);
  const totalX = perOpponent.reduce((acc, p) => acc + p.xScoreSum, 0);
  const totalY = perOpponent.reduce((acc, p) => acc + p.yScoreSum, 0);
  const allChanges = perOpponent.flatMap((p) => p.changes.map((ch) => ({ ...ch })));
  allChanges.sort((a, b) => a.seed - b.seed || a.stepNumber - b.stepNumber || a.opponentName.localeCompare(b.opponentName));
  const visibleChanges = c.filter === 'flips' ? allChanges.filter((ch) => ch.winnerFlipped) : allChanges;
  const totalFlips = allChanges.filter((ch) => ch.winnerFlipped).length;
  const totalMatches = c.seeds.length * c.opponentIds.length;

  const fmtSigned = (n) => (n > 0 ? `+${n}` : String(n));

  const paramSummary = (def) => {
    if (def.params) return `margin target ${Math.round(def.params.marginFraction * 100)}% · min margin ${def.params.minimumMargin} · scarcity weight ${def.params.scarcityWeight}`;
    return def.tagline;
  };

  return `
    <section class="card toolbar" aria-label="Version comparison setup">
      <div class="control-cluster">
        <label class="field-inline"><span class="dot" style="background:${xDef.color}"></span><strong>Version X</strong><select id="compare-x" class="select">${botOptionsHtml(c.xId)}</select></label>
        <label class="field-inline"><span class="dot" style="background:${yDef.color}"></span><strong>Version Y</strong><select id="compare-y" class="select">${botOptionsHtml(c.yId)}</select></label>
        ${c.opponentIds.map((oppId, idx) => `<label class="field-inline">Opponent ${idx + 1}<select class="select compare-opp" data-opp-index="${idx}">${botOptionsHtml(oppId)}</select></label>`).join('')}
      </div>
      <div class="control-cluster">
        <span class="text-muted" style="font-size:11.5px">Seeds (identical for X and Y):</span>
        ${c.seeds.map((s) => `<span class="param-pill">${s}</span>`).join('')}
      </div>
    </section>

    <div class="text-muted" style="font-size:11.5px;padding:0 2px">
      Strategy diff → <strong style="color:${xDef.color}">X: ${escapeHtml(xDef.name)}</strong> <span class="param-pill">${escapeHtml(paramSummary(xDef))}</span>
      vs <strong style="color:${yDef.color}">Y: ${escapeHtml(yDef.name)}</strong> <span class="param-pill">${escapeHtml(paramSummary(yDef))}</span>
      · Both run as Bot A against each opponent on identical order sequences, so seat schedule and orders match step-for-step.
    </div>

    <section class="opp-cards">
      ${perOpponent.map((p) => {
        const diffClass = p.diff >= 0 ? 'pos' : 'neg';
        const maxAbs = Math.max(20, ...perOpponent.map((q) => Math.abs(q.diff)));
        const barWidth = Math.min(50, (Math.abs(p.diff) / maxAbs) * 50);
        const barStyle = p.diff >= 0 ? `left:50%;width:${barWidth}%;background:#34d399` : `left:${50 - barWidth}%;width:${barWidth}%;background:#fb7185`;
        return `
          <div class="card" style="border-top:3px solid ${p.color}">
            <div class="card-title"><span>Opponent: ${escapeHtml(p.opponentName)}</span><span>Score diff (Y − X)</span></div>
            <div style="display:flex;align-items:baseline;justify-content:space-between;gap:10px">
              <div class="diff-big ${diffClass}">${fmtSigned(p.diff)}</div>
              <div class="mono text-muted" style="font-size:12px">X: ${p.xScoreSum} · Y: ${p.yScoreSum}</div>
            </div>
            <div class="diff-track"><div style="position:absolute;left:50%;top:-2px;bottom:-2px;width:1px;background:#64748b"></div><div class="diff-fill" style="${barStyle}"></div></div>
            <div style="display:flex;justify-content:space-between;font-size:11.5px;color:var(--muted)">
              <span>5-duel record vs X · Y: <strong class="text-green">${p.yMatchWins}Y</strong> / ${p.draws}D / <strong class="text-cyan">${p.xMatchWins}X</strong></span>
              <span><strong class="text-cyan">${p.changes.length}</strong> changed (${p.winnerFlips} flips)</span>
            </div>
          </div>
        `;
      }).join('')}
    </section>

    <section class="compare-bottom">
      <div class="card">
        <div class="card-title">Overall comparison across ${totalMatches} duels</div>
        <div style="display:flex;align-items:baseline;gap:12px;margin:6px 0 4px">
          <span class="diff-big ${totalDiff >= 0 ? 'pos' : 'neg'}" style="font-size:32px">${fmtSigned(totalDiff)}</span>
          <span class="text-muted" style="font-size:12px">combined score difference (Y − X)<br>X total ${totalX} vs Y total ${totalY} across ${c.seeds.length} seeds × 3 opponents</span>
        </div>
        <table class="data-table" style="margin-top:8px">
          <thead><tr><th>Opponent</th><th>X avg / duel</th><th>Y avg / duel</th><th>Y − X avg</th></tr></thead>
          <tbody>
            ${perOpponent.map((p) => `<tr><td>${escapeHtml(p.opponentName)}</td><td class="mono">${(p.xScoreSum / c.seeds.length).toFixed(1)}</td><td class="mono">${(p.yScoreSum / c.seeds.length).toFixed(1)}</td><td class="mono ${p.diff >= 0 ? 'text-green' : 'text-red'}">${fmtSigned((p.diff / c.seeds.length).toFixed(1))}</td></tr>`).join('')}
          </tbody>
        </table>
        <div style="margin-top:10px;font-size:11.5px;color:var(--muted);line-height:1.45">
          An order’s outcome is marked <strong>changed</strong> when, at the same playing and order index, either the winner side (version / opponent / nobody) differs or the winning bid (and thus points) differs. <strong>Winner flips</strong> are the stricter subset where the winner side itself changed.
        </div>
        <div class="control-cluster" style="margin-top:9px">
          <button type="button" class="btn btn-small ${c.filter === 'all' ? 'btn-primary' : ''}" data-cmp-filter="all">All changed orders (${allChanges.length})</button>
          <button type="button" class="btn btn-small ${c.filter === 'flips' ? 'btn-primary' : ''}" data-cmp-filter="flips">Winner flips only (${totalFlips})</button>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Orders where outcome changed · showing ${Math.min(visibleChanges.length, 200)} of ${visibleChanges.length}</span>
          <span class="text-muted" style="text-transform:none;letter-spacing:0">Scroll inside the table for all rows</span>
        </div>
        <div class="log-table-wrap" style="max-height:322px;margin-top:8px">
          <table class="data-table">
            <thead><tr><th>Order #</th><th>Seed</th><th>Opponent</th><th>What changed</th></tr></thead>
            <tbody>
              ${visibleChanges.slice(0, 200).map((ch) => `
                <tr>
                  <td class="mono">#${ch.orderNumber} <span class="text-muted">(P${ch.playing})</span></td>
                  <td class="mono">${ch.seed}</td>
                  <td>${escapeHtml(ch.opponentName)}</td>
                  <td>${escapeHtml(ch.text)} ${ch.winnerFlipped ? '<span class="status-pill status-tie" style="margin-left:4px;padding:1px 5px;font-size:9.5px">Flip</span>' : ''}</td>
                </tr>
              `).join('') || '<tr><td colspan="4" class="text-muted">No order outcomes differ between these two versions on these opponents and seeds.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  `;
}

function bindCompareEvents() {
  rootEl.querySelector('#compare-x').addEventListener('change', (e) => { state.compare.xId = e.target.value; renderScreen(); });
  rootEl.querySelector('#compare-y').addEventListener('change', (e) => { state.compare.yId = e.target.value; renderScreen(); });
  rootEl.querySelectorAll('.compare-opp').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const idx = Number(e.target.getAttribute('data-opp-index'));
      state.compare.opponentIds[idx] = e.target.value;
      renderScreen();
    });
  });
  rootEl.querySelectorAll('[data-cmp-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.compare.filter = btn.getAttribute('data-cmp-filter');
      renderScreen();
    });
  });
}

// ---------- Screen 5: Developer ----------

const SAMPLE_BOT_CODE = `// In game/src/bots.js — add your strategy and register it in BOT_REGISTRY.
import { BOT_REGISTRY, createMulberry32, hashSeedToUint32 } from './bots.js';

export function botNightOwl(state) {
  const cost = 3 * state.size;
  if (state.myCapacity < state.size) return null; // pass when out of capacity

  // Deterministic PRNG seeded from duel seed + seat + order (no Math.random).
  const rng = createMulberry32(
    hashSeedToUint32(state.seed + ':' + state.seat + ':' + state.orderIndex)
  );

  const minBid = cost + 3;                      // keep at least 3 pts margin
  if (state.ceiling < minBid) return null;      // no profitable bid exists

  // Bid firmer late in a playing or when capacity is scarce.
  const tightness = 1 - state.myCapacity / (3 * state.ordersLeft);
  const target = minBid + (state.ceiling - minBid) * (0.25 + 0.25 * tightness);
  const bid = Math.round(target) + (rng() < 0.25 ? 1 : 0);
  return Math.min(state.ceiling, Math.max(minBid, bid));
}

BOT_REGISTRY.push({
  id: 'night-owl', name: 'Night Owl', color: '#fb7185',
  strategy: 'Custom', tagline: 'Seeded adaptive custom bot',
  description: 'Cost + 3 floor with seeded variation.', fn: botNightOwl,
});`;

function getDevExportSourceLog() {
  const key = state.dev.sourceKey;
  if (key === 'replay') {
    ensureReplayLog();
    return state.replay.log;
  }
  if (key === 'sample-7') return runDuel('marge', 'taktik-v2', 7);
  if (key === 'sample-42') return runDuel('sprint', 'taktik-v1', 42);
  ensureArenaLog();
  return state.arena.log;
}

function refreshDevExportText() {
  const log = getDevExportSourceLog();
  state.dev.exportText = exportDuelLogJson(log);
  state.dev.exportHash = log.hash;
}

function renderDeveloperHtml() {
  if (!state.dev.exportText) refreshDevExportText();
  const sampleHtml = escapeHtml(SAMPLE_BOT_CODE);

  return `
    <section class="dev-grid">
      <div class="card">
        <div class="card-title">Bot interface · (state) → integer bid | null</div>
        <table class="data-table" style="margin-top:8px;font-size:11.5px">
          <thead><tr><th style="width:142px">State field</th><th>Type &amp; meaning</th></tr></thead>
          <tbody>
            <tr><td class="mono text-cyan">orderIndex</td><td>0-based order index in current playing (0..29)</td></tr>
            <tr><td class="mono text-cyan">ordersLeft</td><td>Orders still to bid in this playing, including current (30 down to 1)</td></tr>
            <tr><td class="mono text-cyan">size</td><td>Capacity units this order consumes when won (1–5)</td></tr>
            <tr><td class="mono text-cyan">ceiling</td><td>Price ceiling / maximum allowed bid (8–28 points)</td></tr>
            <tr><td class="mono text-cyan">myCapacity</td><td>Your remaining capacity units (starts at 24 each playing)</td></tr>
            <tr><td class="mono text-cyan">myScore</td><td>Your accumulated points in the current playing so far</td></tr>
            <tr><td class="mono text-cyan">opponentCapacity</td><td>Other seat’s remaining capacity units this playing</td></tr>
            <tr><td class="mono text-cyan">opponentScore</td><td>Other seat’s accumulated points this playing</td></tr>
            <tr><td class="mono text-cyan">seat</td><td><code>'A'</code> or <code>'B'</code> — fixed priority means Seat A wins ties</td></tr>
            <tr><td class="mono text-cyan">history</td><td>Your previous orders this playing: <code>{orderIndex, size, ceiling, myBid, opponentBid, wonByMe, scoreDelta}</code></td></tr>
            <tr><td class="mono text-cyan">seed · playing · cost</td><td>Extras also passed: duel <code>seed</code>, <code>playing</code> (1 or 2), <code>cost</code> (= 3 × size)</td></tr>
          </tbody>
        </table>
        <ul class="dev-list">
          <li><strong>Return:</strong> an integer bid or <code>null</code> to pass (<code>undefined</code> is also treated as pass).</li>
          <li><strong>Valid bid:</strong> integer AND <code>bid &gt; 3 * size</code> AND <code>bid &lt;= ceiling</code> AND <code>size &lt;= myCapacity</code>.</li>
          <li><strong>Invalid bid = treated as pass.</strong> The log records <code>status: "invalid"</code>, the raw <code>rawBid</code>, and the human-readable <code>invalidReason</code>.</li>
          <li><strong>Winning &amp; scoring:</strong> lowest valid bid wins; equal valid bids go to <strong>Seat A</strong>; no valid bid → nobody. Winner spends <code>size</code> capacity and earns <code>bid - 3*size</code> points.</li>
          <li><strong>Duel format &amp; determinism:</strong> 30 orders per playing, 2 playings with seats swapped and capacity reset to 24. Same bots + seed → identical log and FNV-1a hash.</li>
        </ul>
      </div>

      <div class="card">
        <div class="card-title">
          <span>Code sample · how to add a bot</span>
          <button type="button" class="btn btn-small btn-ghost" id="dev-copy-sample">Copy sample code</button>
        </div>
        <pre class="code-block"><code>${sampleHtml}</code></pre>
        <div class="text-muted" style="font-size:11.5px;margin-top:7px">Add the export to <code class="text-cyan">game/src/bots.js</code> and push an entry onto <code class="text-cyan">BOT_REGISTRY</code>. Every screen (Arena, Replay, Leaderboard, Version Compare) reads from that registry.</div>
      </div>
    </section>

    <section class="card">
      <div class="card-title" style="margin-bottom:8px">
        <span>Full duel log JSON · exportDuelLogJson / importDuelLogJson</span>
        <span class="text-muted" style="text-transform:none;letter-spacing:0">Complete 30-order sequence, 60 step records, capacity/score deltas, rules config, and 8-hex log hash</span>
      </div>
      <div class="json-grid">
        <div>
          <div class="control-cluster" style="margin-bottom:7px">
            <select id="dev-export-source" class="select" aria-label="Export duel source">
              <option value="arena"${state.dev.sourceKey === 'arena' ? ' selected' : ''}>Current Arena duel</option>
              <option value="replay"${state.dev.sourceKey === 'replay' ? ' selected' : ''}>Current Replay log</option>
              <option value="sample-7"${state.dev.sourceKey === 'sample-7' ? ' selected' : ''}>Sample: Marge vs Taktik v2 (seed 7)</option>
              <option value="sample-42"${state.dev.sourceKey === 'sample-42' ? ' selected' : ''}>Sample: Sprint vs Taktik v1 (seed 42)</option>
            </select>
            <button type="button" class="btn btn-small btn-primary" id="dev-download-json">Download .json</button>
            <button type="button" class="btn btn-small" id="dev-copy-json">Copy JSON</button>
          </div>
          <textarea id="dev-export-text" class="text-area" rows="7" readonly aria-label="Exported duel JSON">${escapeHtml(state.dev.exportText)}</textarea>
          <div class="text-muted mono" style="font-size:11px;margin-top:4px">Hash ${escapeHtml(state.dev.exportHash)} · ${state.dev.exportText.length.toLocaleString('en-US')} bytes of JSON</div>
        </div>

        <div>
          <div class="control-cluster" style="margin-bottom:7px;justify-content:space-between">
            <input type="file" id="dev-import-file" accept=".json,application/json" class="text-muted" style="font-size:11.5px">
            <button type="button" class="btn btn-small btn-primary" id="dev-import-json">Import into Replay</button>
          </div>
          <textarea id="dev-import-text" class="text-area" rows="7" placeholder="Paste a full BotArena duel log JSON here, or choose a .json file above, then click Import into Replay...">${escapeHtml(state.dev.importText || '')}</textarea>
          <div class="text-muted" style="font-size:11px;margin-top:4px">Validated by importDuelLogJson() — must contain 30 orders, 60 steps, and botA / botB records. Valid imports open immediately in Replay.</div>
          ${state.dev.status ? `<div class="notice ${state.dev.statusType === 'ok' ? 'notice-ok' : 'notice-err'}">${escapeHtml(state.dev.status)}</div>` : ''}
        </div>
      </div>
    </section>
  `;
}

async function copyTextToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to selection-based copy below.
    }
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  area.remove();
  return ok;
}

function bindDeveloperEvents() {
  const sourceSelect = rootEl.querySelector('#dev-export-source');
  sourceSelect.addEventListener('change', (e) => {
    state.dev.sourceKey = e.target.value;
    state.dev.status = null;
    refreshDevExportText();
    renderScreen();
  });

  rootEl.querySelector('#dev-download-json').addEventListener('click', () => {
    refreshDevExportText();
    const blob = new Blob([state.dev.exportText], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `botarena-duel-seed-${getDevExportSourceLog().seed}-${state.dev.exportHash}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    state.dev.status = `Downloaded duel log JSON (hash ${state.dev.exportHash}).`;
    state.dev.statusType = 'ok';
    renderScreen();
  });

  rootEl.querySelector('#dev-copy-json').addEventListener('click', async () => {
    refreshDevExportText();
    const ok = await copyTextToClipboard(state.dev.exportText);
    state.dev.status = ok ? 'Exported JSON copied to clipboard.' : 'Clipboard access blocked by browser — select the export textarea and press Ctrl+C.';
    state.dev.statusType = ok ? 'ok' : 'err';
    renderScreen();
  });

  rootEl.querySelector('#dev-copy-sample').addEventListener('click', async () => {
    const ok = await copyTextToClipboard(SAMPLE_BOT_CODE);
    state.dev.status = ok ? 'Bot code sample copied to clipboard.' : 'Copy blocked — select the code block manually.';
    state.dev.statusType = ok ? 'ok' : 'err';
    renderScreen();
  });

  const pasteBox = rootEl.querySelector('#dev-import-text');
  pasteBox.addEventListener('input', (e) => { state.dev.importText = e.target.value; });

  const runImport = (text) => {
    try {
      const imported = importDuelLogJson(text);
      state.replay.log = imported;
      state.replay.imported = true;
      state.replay.cursor = findInterestingCursor(imported);
      state.replay.activeChip = '';
      // Sync pickers when the imported bot ids exist in the registry.
      if (getBotDefinition(imported.botA.id)) state.replay.botAId = imported.botA.id;
      if (getBotDefinition(imported.botB.id)) state.replay.botBId = imported.botB.id;
      state.replay.seed = imported.seed;
      stopPlayback();
      state.dev.status = null;
      state.dev.importText = text;
      switchTab('replay');
    } catch (err) {
      state.dev.status = err instanceof Error ? err.message : String(err);
      state.dev.statusType = 'err';
      renderScreen();
    }
  };

  rootEl.querySelector('#dev-import-json').addEventListener('click', () => runImport(pasteBox.value));
  rootEl.querySelector('#dev-import-file').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const text = await file.text();
      state.dev.importText = text;
      runImport(text);
    } catch (err) {
      state.dev.status = `Could not read file: ${err instanceof Error ? err.message : String(err)}`;
      state.dev.statusType = 'err';
      renderScreen();
    }
  });
}

// ---------- Navigation and boot ----------

function renderScreen() {
  tabButtons.forEach((btn) => {
    const isActive = btn.getAttribute('data-tab') === state.activeTab;
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });

  if (state.activeTab === 'arena') renderArenaHtml();
  else if (state.activeTab === 'replay') renderReplayHtml();
  else if (state.activeTab === 'leaderboard') {
    rootEl.innerHTML = renderLeaderboardHtml();
  } else if (state.activeTab === 'compare') {
    rootEl.innerHTML = renderCompareHtml();
    bindCompareEvents();
  } else if (state.activeTab === 'developer') {
    rootEl.innerHTML = renderDeveloperHtml();
    bindDeveloperEvents();
  }
}

function switchTab(tabId) {
  if (!VALID_TABS.includes(tabId)) return;
  stopPlayback();
  state.activeTab = tabId;
  if (!shotParam) {
    try { window.history.replaceState(null, '', `#${tabId}`); } catch { /* ignore */ }
  }
  renderScreen();
}

for (const btn of tabButtons) {
  btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
}

function applyInitialShotOrRoute() {
  ensureArenaLog();
  ensureReplayLog();

  if (shotParam) {
    document.body.classList.add('shot-mode');
    if (shotParam === 'arena') {
      state.activeTab = 'arena';
      state.arena.botAId = 'taktik-v2';
      state.arena.botBId = 'zufall-fix';
      state.arena.seed = 42;
      state.arena.log = runDuel('taktik-v2', 'zufall-fix', 42);
      state.arena.cursor = 13; // Order 13 of Playing 1 (~order 14), rich contested step.
      state.arena.playing = false;
    } else if (shotParam === 'replay') {
      state.activeTab = 'replay';
      state.replay.botAId = 'sprint';
      state.replay.botBId = 'zufall-fix';
      state.replay.seed = 42;
      state.replay.log = runDuel('sprint', 'zufall-fix', 42);
      state.replay.imported = false;
      // Step 39 shows a clean winning bid alongside an invalid bid + logged reason.
      state.replay.cursor = 39;
      state.replay.playing = false;
    } else if (shotParam === 'leaderboard') {
      state.activeTab = 'leaderboard';
      computeLeaderboard();
    } else if (shotParam === 'compare') {
      state.activeTab = 'compare';
    } else if (shotParam === 'developer') {
      state.activeTab = 'developer';
    }
    return;
  }

  const hashTab = window.location.hash.replace('#', '');
  if (VALID_TABS.includes(hashTab)) state.activeTab = hashTab;
  // Start Replay on an interesting first tie by default.
  state.replay.cursor = findInterestingCursor(state.replay.log);
}

window.addEventListener('hashchange', () => {
  if (shotParam) return;
  const hashTab = window.location.hash.replace('#', '');
  if (VALID_TABS.includes(hashTab) && hashTab !== state.activeTab) switchTab(hashTab);
});

applyInitialShotOrRoute();
renderScreen();

// Expose engine + JSON helpers on window for console inspection / judging.
window.BotArena = {
  runDuel,
  exportDuelLogJson,
  importDuelLogJson,
  BOT_REGISTRY,
  COST_PER_UNIT,
  getOrderCount: () => ORDERS_PER_PLAYING,
};
